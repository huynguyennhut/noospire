"""Engine adapter base: job parsing, limits, request budget and the per-job context."""

from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional

from ..egress import EgressDenied, EgressPolicy
from ..manifest import validate_manifest

JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
ProgressFn = Callable[[int, str], Awaitable[None]]


class JobRejected(ValueError):
    """The job input is unusable/unsafe; reported as FAILED without running anything."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code


class BudgetExceeded(RuntimeError):
    pass


@dataclass(frozen=True)
class Limits:
    max_requests: int
    max_minutes: float
    rps: float


@dataclass
class Job:
    id: str
    engine_id: str
    target_url: str
    allow_hosts: List[str]
    limits: Dict[str, Any]
    config: Dict[str, Any]
    timeout_s: Optional[int] = None
    unmasked: bool = False


def parse_job(raw: Dict[str, Any]) -> Job:
    if not isinstance(raw, dict):
        raise JobRejected("invalid_job", "job must be an object")
    jid = raw.get("id")
    if not isinstance(jid, str) or not JOB_ID_RE.match(jid):
        raise JobRejected("invalid_job", "job id missing or malformed")
    inp = raw.get("input") if isinstance(raw.get("input"), dict) else {}
    engine_id = raw.get("engine_id") or raw.get("engine")
    target = inp.get("target_url")
    hosts = inp.get("allow_hosts")
    if not isinstance(engine_id, str) or not isinstance(target, str):
        raise JobRejected("invalid_job", "engine_id/target_url missing")
    if not isinstance(hosts, list) or not hosts or not all(isinstance(h, str) for h in hosts):
        raise JobRejected("invalid_job", "allow_hosts missing")
    limits = inp.get("limits") if isinstance(inp.get("limits"), dict) else {}
    config = inp.get("config") if isinstance(inp.get("config"), dict) else {}
    t = raw.get("timeout_s")
    return Job(id=jid, engine_id=engine_id, target_url=target, allow_hosts=hosts, limits=limits,
               config=config, timeout_s=t if isinstance(t, int) and t > 0 else None,
               unmasked=raw.get("unmasked") is True)


def _num(v: Any, default: float) -> float:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else default


@dataclass
class JobContext:
    job: Job
    policy: EgressPolicy
    limits: Limits
    workdir: str
    progress: ProgressFn
    lab_mode: bool = False
    nuclei_templates: str = "/opt/nuclei-curated"
    requests: int = 0
    notes: List[str] = field(default_factory=list)
    _last: float = 0.0

    async def spend(self, n: int = 1) -> None:
        """Account for ``n`` outbound requests; enforces max_requests and rps (native probes)."""
        if self.requests + n > self.limits.max_requests:
            raise BudgetExceeded("request budget exhausted")
        gap = 1.0 / self.limits.rps
        wait = self._last + gap - time.monotonic()
        if wait > 0:
            await asyncio.sleep(wait)
        self._last = time.monotonic()
        self.requests += n


class Engine:
    manifest: Dict[str, Any] = {}

    def __init__(self, cfg=None) -> None:
        self.cfg = cfg

    @property
    def id(self) -> str:
        return self.manifest["id"]

    def available(self) -> bool:
        return True

    def validated_manifest(self) -> Dict[str, Any]:
        return validate_manifest(self.manifest)

    def limits_for(self, job: Job) -> Limits:
        m = self.manifest
        cap_min = m["timeout_s"] / 60.0
        rl = m["rate_limit"]
        return Limits(
            max_requests=int(min(_num(job.limits.get("max_requests"), rl["max_requests"]), rl["max_requests"])),
            max_minutes=min(_num(job.limits.get("max_minutes"), cap_min), cap_min),
            rps=min(_num(job.limits.get("rps"), rl["rps"]), rl["rps"]),
        )

    async def run(self, ctx: JobContext) -> Dict[str, Any]:  # pragma: no cover - interface
        raise NotImplementedError


def base_manifest(**kw) -> Dict[str, Any]:
    from ..manifest import INPUT_SCHEMA
    m = {
        "execution": "RUNNER",
        "requires": {"ownership": True, "scope": True, "consent": True, "credentials": False},
        "risk": "LOW",
        "destructive": False,
        "input_schema": INPUT_SCHEMA,
        "output_schema": "noospire.engine-result/v1",
        "concurrency": {"per_org": 1, "global": 4},
        "health": {"probe": "binary_version"},
    }
    m.update(kw)
    return m


__all__ = ["Engine", "Job", "JobContext", "JobRejected", "Limits", "BudgetExceeded", "parse_job",
           "base_manifest", "EgressDenied", "EgressPolicy"]
