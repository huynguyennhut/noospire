"""Runner loop: heartbeat (manifests) -> lease -> run engine under the egress policy -> complete."""

from __future__ import annotations

import asyncio
import logging
import os
import random
import shutil
import tempfile
import time
from typing import Any, Dict, Optional, Set

from . import __version__
from .client import ControlClient, ControlError, JobBindingError, LeaseLost
from .config import RunnerConfig
from .egress import EgressDenied, EgressPolicy
from .engines import available, build_registry
from .engines.base import BudgetExceeded, Engine, JobContext, JobRejected, parse_job
from .result import UNMASKED, build_result

log = logging.getLogger("noospire.runner")


class Runner:
    def __init__(self, cfg: RunnerConfig, client: Optional[ControlClient] = None,
                 registry: Optional[Dict[str, Engine]] = None, resolver=None) -> None:
        self.cfg = cfg
        self.client = client or ControlClient(cfg)
        self.registry = registry if registry is not None else build_registry(cfg, cfg.engines)
        self.resolver = resolver
        self.running: Set[asyncio.Task] = set()
        self._stop = asyncio.Event()
        self._last_hb = 0.0

    def engines(self) -> Dict[str, Engine]:
        return available(self.registry)

    async def heartbeat(self) -> None:
        eng = self.engines()
        await self.client.heartbeat(__version__, [e.validated_manifest() for e in eng.values()],
                                    lab_mode=self.cfg.lab_mode, max_jobs=self.cfg.max_jobs)
        self._last_hb = time.monotonic()

    async def execute(self, raw: Dict[str, Any]) -> Dict[str, Any]:
        """Run one leased job end to end and report it. Never raises for job-level failures."""
        job_id = raw.get("id") if isinstance(raw, dict) else None
        if job_id not in self.client.leased:
            log.error("refusing to run a job this runner did not lease")
            return {"status": "NOT_LEASED"}
        result: Dict[str, Any]
        workdir = None
        try:
            job = parse_job(raw)
            engine = self.engines().get(job.engine_id)
            if engine is None:
                raise JobRejected("engine_not_available", job.engine_id)
            policy = EgressPolicy(job.allow_hosts, lab_cidrs=self.cfg.lab_cidrs, resolver=self.resolver)
            policy.pin(job.target_url)  # scope + public-IP policy before anything runs
            os.makedirs(self.cfg.workdir, exist_ok=True)
            workdir = tempfile.mkdtemp(prefix=f"job-{job.id}-", dir=self.cfg.workdir)
            limits = engine.limits_for(job)

            async def progress(pct: int, msg: str) -> None:
                try:
                    await self.client.progress(job.id, pct, msg)
                except LeaseLost:
                    raise
                except ControlError as exc:
                    log.warning("progress for job %s not delivered (%s)", job.id, exc.code)

            ctx = JobContext(job=job, policy=policy, limits=limits, workdir=workdir, progress=progress,
                             lab_mode=self.cfg.lab_mode, nuclei_templates=self.cfg.nuclei_templates)
            deadline = min(engine.manifest["timeout_s"], job.timeout_s or 10 ** 6) + 60
            UNMASKED.set(job.unmasked)
            result = await asyncio.wait_for(engine.run(ctx), timeout=deadline)
            result["summary"].setdefault("requests", ctx.requests)
            result["summary"]["engine_version"] = engine.manifest["version"]
            result["summary"]["runner_version"] = __version__
            if policy.denials:
                result["summary"]["egress_denials"] = sorted(set(policy.denials))
        except LeaseLost:
            log.warning("lease lost for job %s; not completing", job_id)
            self.client.leased.pop(job_id, None)
            return {"status": "LEASE_LOST"}
        except EgressDenied as exc:
            log.warning("job %s refused by egress policy: %s", job_id, exc.code)
            # dns_failed may be transient; scope/policy refusals will never succeed on retry.
            result = build_result("FAILED", [], {"error": f"egress_denied:{exc.code}",
                                                 "retryable": exc.code == "dns_failed"})
        except JobRejected as exc:
            result = build_result("FAILED", [], {"error": f"rejected:{exc.code}", "retryable": False})
        except BudgetExceeded:
            result = build_result("FAILED", [], {"error": "request_budget_exhausted", "retryable": False})
        except asyncio.TimeoutError:
            result = build_result("FAILED", [], {"error": "engine_timeout", "retryable": True})
        except Exception as exc:  # never leak stack traces/secrets to the control plane
            log.exception("engine crashed on job %s", job_id)
            result = build_result("FAILED", [], {"error": f"engine_error:{type(exc).__name__}", "retryable": True})
        finally:
            if workdir:
                shutil.rmtree(workdir, ignore_errors=True)
        if not isinstance(job_id, str):
            return result
        try:
            await self.client.complete(job_id, result)
        except JobBindingError:
            log.error("refusing to complete job %s: not leased by this runner", job_id)
        except ControlError as exc:
            log.warning("completion for job %s failed (%s); lease will expire and requeue", job_id, exc.code)
        return result

    async def tick(self) -> int:
        """One poll: heartbeat if due, lease up to free slots, start jobs. Returns jobs started."""
        if time.monotonic() - self._last_hb >= self.cfg.heartbeat_s or not self._last_hb:
            await self.heartbeat()
        free = self.cfg.max_jobs - len(self.running)
        ids = sorted(self.engines())
        if free <= 0 or not ids:
            return 0
        jobs = await self.client.lease(ids, free)
        for raw in jobs:
            t = asyncio.create_task(self.execute(raw))
            self.running.add(t)
            t.add_done_callback(self.running.discard)
        return len(jobs)

    def stop(self) -> None:
        self._stop.set()

    async def run_forever(self, once: bool = False) -> None:
        log.info("runner %s starting; engines=%s lab_mode=%s", __version__, sorted(self.engines()), self.cfg.lab_mode)
        try:
            while not self._stop.is_set():
                try:
                    await self.tick()
                except ControlError as exc:
                    log.warning("control plane unavailable (%s)", exc.code)
                if once:
                    break
                delay = self.cfg.poll_s * (0.8 + 0.4 * random.random())
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=delay)
                except asyncio.TimeoutError:
                    pass
            if self.running:
                await asyncio.gather(*self.running, return_exceptions=True)
        finally:
            await self.client.aclose()
