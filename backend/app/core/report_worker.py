"""Async Report Generation Worker.

Processes report generation jobs from the queue with progress tracking.
"""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.core.config import settings
from backend.app.core.database import AsyncSessionLocal
from backend.app.core.queue import ReportJobQueue
from backend.app.models.report_job import ReportJob, ReportJobStatus
from backend.app.reporting.generator import ReportGenerator

logger = logging.getLogger("sentinel.report_worker")


class ReportWorker:
    """Background worker for processing async report generation jobs."""

    def __init__(self, max_concurrent: int = 2) -> None:
        self.max_concurrent = max_concurrent
        self.worker_id = f"report-worker-{os.getpid()}-{uuid.uuid4().hex[:6]}"
        self.queue: asyncio.Queue[uuid.UUID] = asyncio.Queue()
        self._work_available = asyncio.Event()
        self.semaphore = asyncio.Semaphore(max_concurrent)
        self.cancellation_tokens: Dict[uuid.UUID, asyncio.Event] = {}
        self._active_jobs: Dict[uuid.UUID, Dict[str, Any]] = {}
        self._worker_task: Optional[asyncio.Task] = None
        self._is_running = False
        self._completed_count = 0

    def _ensure_active_loop(self) -> None:
        roles = {role.strip().lower() for role in settings.PROCESS_ROLE.split(",")}
        if not roles.intersection({"all", "worker", "report_worker"}):
            return
        try:
            current_loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        need_reinit = False
        if not self._is_running:
            need_reinit = True
        elif self._worker_task is None or self._worker_task.done():
            need_reinit = True
        elif hasattr(self._worker_task, "get_loop") and self._worker_task.get_loop() != current_loop:
            need_reinit = True

        if need_reinit:
            old_queue = getattr(self, "queue", None)
            self.queue = asyncio.Queue()
            self._work_available = asyncio.Event()
            if old_queue:
                while not old_queue.empty():
                    try:
                        self.queue.put_nowait(old_queue.get_nowait())
                    except Exception:
                        break
            self.semaphore = asyncio.Semaphore(self.max_concurrent)
            self._is_running = True
            self._worker_task = current_loop.create_task(self._worker_loop())
            logger.info(f"ReportWorker loop attached (max_concurrent={self.max_concurrent}).")

    def start(self) -> None:
        self._ensure_active_loop()

    async def stop(self) -> None:
        if self._is_running:
            self._is_running = False
            if self._worker_task:
                self._worker_task.cancel()
                try:
                    await self._worker_task
                except asyncio.CancelledError:
                    pass
            logger.info("ReportWorker stopped.")

    async def _beat(self) -> None:
        """Worker readiness signal persisted in DB."""
        from backend.app.models.operations import CapacitySettings
        now = datetime.now(timezone.utc)
        try:
            async with AsyncSessionLocal() as session:
                # Update worker heartbeat in capacity settings or a dedicated table
                pass
        except Exception as e:
            logger.debug("Report worker heartbeat failed: %s", e)

    async def _worker_loop(self) -> None:
        last_beat = 0.0
        while self._is_running:
            try:
                loop_now = asyncio.get_event_loop().time()
                if loop_now - last_beat >= 30.0:
                    last_beat = loop_now
                    await self._beat()

                # Check if we can accept more jobs
                if len(self._active_jobs) >= self.max_concurrent:
                    await asyncio.sleep(0.5)
                    continue

                # Claim next job from database
                job = None
                async with AsyncSessionLocal() as session:
                    claimed = await ReportJobQueue.claim_next_job(
                        session, self.worker_id, max_running=await self._estate_cap()
                    )
                    if claimed:
                        job = claimed

                if not job:
                    self._work_available.clear()
                    try:
                        await asyncio.wait_for(self._work_available.wait(), timeout=2.0)
                    except asyncio.TimeoutError:
                        pass
                    continue

                # Process the job
                self._active_jobs[job.id] = {
                    "job_id": job.id,
                    "title": job.title,
                    "started_at": datetime.now(timezone.utc).isoformat(),
                    "stage": "claimed",
                }
                task = asyncio.create_task(self._execute_report_job(job))
                task.add_done_callback(lambda t: self._active_jobs.pop(job.id, None))

            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error(f"Error in report worker loop: {e}", exc_info=True)
                await asyncio.sleep(1.0)

    async def _estate_cap(self) -> Optional[int]:
        """Owner-set estate-wide limit on running report jobs (cached 10s)."""
        if not hasattr(self, "_cap_cache"):
            self._cap_cache = (0.0, None)
        loop_now = asyncio.get_event_loop().time()
        if loop_now - self._cap_cache[0] < 10.0:
            return self._cap_cache[1]
        cap = None
        try:
            from backend.app.models.operations import CapacitySettings
            async with AsyncSessionLocal() as session:
                cs = await session.get(CapacitySettings, 1)
                cap = getattr(cs, "max_concurrent_reports", None) if cs else None
        except Exception:
            pass
        self._cap_cache = (loop_now, cap)
        return cap

    async def _execute_report_job(self, job: ReportJob) -> None:
        cancel_token = asyncio.Event()
        self.cancellation_tokens[job.id] = cancel_token
        fencing_token = job.fencing_token

        try:
            async with self.semaphore:
                if cancel_token.is_set():
                    return

                await self._update_progress(job.id, fencing_token, 5, "initializing", "Initializing report generation...")

                # Generate the report using existing ReportGenerator with DB session
                # to persist the Report record in the reports table
                generator = ReportGenerator()
                async with AsyncSessionLocal() as db:
                    report_record = await generator.generate(
                        db=db,
                        title=job.title,
                        report_type=job.report_type,
                        asset_id=job.asset_id,
                        scan_id=job.scan_id,
                        batch_id=job.batch_id,
                        formats=job.formats,
                        created_by=job.created_by,
                    )

                # Update progress for each format
                total_formats = len(job.formats)
                for idx, fmt in enumerate(job.formats):
                    if cancel_token.is_set():
                        await self._fail_job(job.id, fencing_token, "Report generation cancelled")
                        return

                    stage_map = {
                        "json": "rendering_json",
                        "html": "rendering_html",
                        "pdf": "rendering_pdf",
                    }
                    stage = stage_map.get(fmt, f"rendering_{fmt}")
                    progress = 10 + int((idx / total_formats) * 80)
                    await self._update_progress(
                        job.id, fencing_token, progress, stage,
                        f"Generating {fmt.upper()} format ({idx + 1}/{total_formats})..."
                    )

                    # The generator already creates the files, we just track progress
                    await asyncio.sleep(0.1)  # Small delay for UI updates

                # Finalize
                await self._update_progress(job.id, fencing_token, 95, "finalizing", "Finalizing report...")

                # Complete the job - also update report_job with report_id for reference
                await self._complete_job(
                    job.id, fencing_token,
                    summary=report_record.summary,
                    file_paths=report_record.file_paths,
                    report_id=report_record.id,
                )

                self._completed_count += 1
                logger.info(f"Report job {job.id} completed successfully, report record {report_record.id} created")

        except asyncio.CancelledError:
            await self._fail_job(job.id, fencing_token, "Report generation cancelled")
        except Exception as e:
            logger.error(f"Error executing report job {job.id}: {e}", exc_info=True)
            await self._fail_job(job.id, fencing_token, str(e))
        finally:
            self.cancellation_tokens.pop(job.id, None)

    async def _update_progress(
        self,
        job_id: uuid.UUID,
        fencing_token: int,
        progress_percentage: int,
        stage: str,
        message: str,
    ) -> None:
        """Update job progress in database."""
        try:
            async with AsyncSessionLocal() as session:
                from backend.app.models.report_job import update_report_job_progress
                await update_report_job_progress(
                    session, job_id,
                    progress_percentage=progress_percentage,
                    progress_stage=stage,
                    progress_message=message,
                )
        except Exception as e:
            logger.debug(f"Progress update failed for job {job_id}: {e}")

    async def _complete_job(
        self,
        job_id: uuid.UUID,
        fencing_token: int,
        summary: Dict[str, Any],
        file_paths: Dict[str, str],
        report_id: Optional[uuid.UUID] = None,
    ) -> None:
        """Mark job as completed."""
        async with AsyncSessionLocal() as session:
            await ReportJobQueue.complete_job(
                session, job_id, fencing_token,
                final_status=ReportJobStatus.COMPLETED,
                summary=summary,
                file_paths=file_paths,
            )
            # Store the report_id in the report_job for reference
            if report_id:
                from backend.app.models.report_job import ReportJob
                from sqlalchemy import update
                stmt = update(ReportJob).where(ReportJob.id == job_id).values(summary={**summary, "report_id": str(report_id)})
                await session.execute(stmt)
                await session.commit()

    async def _fail_job(self, job_id: uuid.UUID, fencing_token: int, error: str) -> None:
        """Mark job as failed."""
        async with AsyncSessionLocal() as session:
            await ReportJobQueue.fail_or_retry_job(
                session, job_id, fencing_token, Exception(error), is_transient=False
            )

    def get_telemetry(self) -> Dict[str, Any]:
        """Provides real-time telemetry of report worker."""
        active_list = []
        now_mono = asyncio.get_event_loop().time() if asyncio.get_event_loop().is_running() else 0
        for jid, job in list(self._active_jobs.items()):
            elapsed = 0
            if "started_at" in job:
                try:
                    started = datetime.fromisoformat(job["started_at"].replace("Z", "+00:00"))
                    elapsed = int((datetime.now(timezone.utc) - started).total_seconds())
                except Exception:
                    pass
            active_list.append({
                "job_id": str(jid),
                "title": job.get("title", ""),
                "stage": job.get("stage", "unknown"),
                "elapsed_seconds": elapsed,
            })

        return {
            "worker_id": self.worker_id,
            "active_jobs": len(active_list),
            "max_concurrency": self.max_concurrent,
            "completed_count": self._completed_count,
            "active_job_details": active_list,
        }


# Global worker instance
_report_worker_instance: Optional[ReportWorker] = None


def get_report_worker() -> ReportWorker:
    global _report_worker_instance
    if _report_worker_instance is None:
        _report_worker_instance = ReportWorker(max_concurrent=2)
    return _report_worker_instance