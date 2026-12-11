"""Report Job Model for Async Report Generation.

Tracks asynchronous report generation jobs with progress, status, and results.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from sqlalchemy import JSON, String, Text, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.models.base import Base, GUID, TimestampMixin


class ReportJobStatus:
    """Report job status constants."""
    PENDING = "pending"
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class ReportJob(Base, TimestampMixin):
    """Async report generation job."""

    __tablename__ = "report_jobs"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    report_type: Mapped[str] = mapped_column(String(32), default="technical", nullable=False)  # technical | executive
    asset_id: Mapped[Optional[uuid.UUID]] = mapped_column(GUID(), nullable=True, index=True)
    scan_id: Mapped[Optional[uuid.UUID]] = mapped_column(GUID(), nullable=True, index=True)
    batch_id: Mapped[Optional[uuid.UUID]] = mapped_column(GUID(), nullable=True, index=True)
    formats: Mapped[List[str]] = mapped_column(JSON, default=list, nullable=False)  # ["pdf", "html", "json"]
    status: Mapped[str] = mapped_column(String(32), default=ReportJobStatus.PENDING, nullable=False, index=True)
    progress_percentage: Mapped[int] = mapped_column(default=0, nullable=False)
    progress_stage: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)  # querying, rendering_json, rendering_html, rendering_pdf, finalizing
    progress_message: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    summary: Mapped[Dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    file_paths: Mapped[Dict[str, str]] = mapped_column(JSON, default=dict, nullable=False)
    error_message: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_by: Mapped[str] = mapped_column(String(128), default="admin@sentinel.local", nullable=False)
    started_at: Mapped[Optional[datetime]] = mapped_column(nullable=True)
    completed_at: Mapped[Optional[datetime]] = mapped_column(nullable=True)
    cancelled_at: Mapped[Optional[datetime]] = mapped_column(nullable=True)

    # Queue/lease fields for async processing
    available_at: Mapped[Optional[datetime]] = mapped_column(nullable=True)
    leased_by: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    leased_at: Mapped[Optional[datetime]] = mapped_column(nullable=True)
    lease_expires_at: Mapped[Optional[datetime]] = mapped_column(nullable=True)
    heartbeat_at: Mapped[Optional[datetime]] = mapped_column(nullable=True)
    fencing_token: Mapped[int] = mapped_column(default=0, nullable=False)
    attempts: Mapped[int] = mapped_column(default=0, nullable=False)
    max_retries: Mapped[int] = mapped_column(default=2, nullable=False)
    cancellation_reason: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    def to_dict(self) -> Dict[str, Any]:
        # Compute target_scope for API response compatibility
        if self.asset_id:
            target_scope = f"asset:{self.asset_id}"
        elif self.scan_id:
            target_scope = f"scan:{self.scan_id}"
        elif self.batch_id:
            target_scope = f"batch:{self.batch_id}"
        else:
            target_scope = "estate-wide"

        return {
            "id": str(self.id),
            "title": self.title,
            "report_type": self.report_type,
            "asset_id": str(self.asset_id) if self.asset_id else None,
            "scan_id": str(self.scan_id) if self.scan_id else None,
            "batch_id": str(self.batch_id) if self.batch_id else None,
            "target_scope": target_scope,
            "formats": self.formats,
            "status": self.status,
            "progress_percentage": self.progress_percentage,
            "progress_stage": self.progress_stage,
            "progress_message": self.progress_message,
            "summary": self.summary,
            "file_paths": self.file_paths,
            "error_message": self.error_message,
            "created_by": self.created_by,
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "started_at": self.started_at.isoformat() if self.started_at else None,
            "completed_at": self.completed_at.isoformat() if self.completed_at else None,
            "cancelled_at": self.cancelled_at.isoformat() if self.cancelled_at else None,
            "updated_at": self.updated_at.isoformat() if self.updated_at else None,
        }


async def create_report_job(
    db: AsyncSession,
    title: str,
    report_type: str,
    asset_id: Optional[uuid.UUID],
    scan_id: Optional[uuid.UUID],
    batch_id: Optional[uuid.UUID],
    formats: List[str],
    created_by: str,
) -> ReportJob:
    """Create a new report job in PENDING state."""
    job = ReportJob(
        title=title,
        report_type=report_type,
        asset_id=asset_id,
        scan_id=scan_id,
        batch_id=batch_id,
        formats=[f.lower() for f in formats],
        status=ReportJobStatus.PENDING,
        progress_percentage=0,
        progress_stage="initialized",
        progress_message="Report job created, awaiting processing",
        created_by=created_by,
    )
    db.add(job)
    await db.commit()
    await db.refresh(job)
    return job


async def get_report_job(db: AsyncSession, job_id: uuid.UUID) -> Optional[ReportJob]:
    """Get a report job by ID."""
    result = await db.execute(select(ReportJob).where(ReportJob.id == job_id))
    return result.scalars().first()


async def update_report_job_progress(
    db: AsyncSession,
    job_id: uuid.UUID,
    status: Optional[str] = None,
    progress_percentage: Optional[int] = None,
    progress_stage: Optional[str] = None,
    progress_message: Optional[str] = None,
    summary: Optional[Dict[str, Any]] = None,
    file_paths: Optional[Dict[str, str]] = None,
    error_message: Optional[str] = None,
) -> Optional[ReportJob]:
    """Update report job progress."""
    result = await db.execute(select(ReportJob).where(ReportJob.id == job_id))
    job = result.scalars().first()
    if not job:
        return None

    if status is not None:
        job.status = status
    if progress_percentage is not None:
        job.progress_percentage = progress_percentage
    if progress_stage is not None:
        job.progress_stage = progress_stage
    if progress_message is not None:
        job.progress_message = progress_message
    if summary is not None:
        job.summary = summary
    if file_paths is not None:
        job.file_paths = file_paths
    if error_message is not None:
        job.error_message = error_message

    now = datetime.now(timezone.utc)
    if status == ReportJobStatus.RUNNING and job.started_at is None:
        job.started_at = now
    if status in (ReportJobStatus.COMPLETED, ReportJobStatus.FAILED, ReportJobStatus.CANCELLED):
        job.completed_at = now

    await db.commit()
    await db.refresh(job)
    return job


async def list_report_jobs(
    db: AsyncSession,
    status: Optional[str] = None,
    asset_id: Optional[uuid.UUID] = None,
    created_by: Optional[str] = None,
    limit: int = 50,
    offset: int = 0,
) -> List[ReportJob]:
    """List report jobs with optional filters."""
    stmt = select(ReportJob).order_by(ReportJob.created_at.desc()).limit(limit).offset(offset)
    if status:
        stmt = stmt.where(ReportJob.status == status)
    if asset_id:
        stmt = stmt.where(ReportJob.asset_id == asset_id)
    if created_by:
        stmt = stmt.where(ReportJob.created_by == created_by)
    result = await db.execute(stmt)
    return list(result.scalars().all())