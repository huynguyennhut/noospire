"""Control-plane client for ``/api/runner/v1/*`` (apps/dash/docs/PLATFORM_API.md, S3).

- Bearer ``nrn_…`` token on every call; the token is never logged, never sent on a redirect
  (redirects are refused outright) and never forwarded to engines.
- Retries with exponential backoff and full jitter on transport errors, 429 and 5xx; honours
  ``Retry-After`` (capped). 4xx other than 429 are not retried.
- Job binding: ``progress``/``complete`` are only sent for job ids this client leased, and a
  job can be completed once. 404/409/410 on a job call means the lease is gone.
"""

from __future__ import annotations

import asyncio
import logging
import random
from typing import Any, Awaitable, Callable, Dict, List, Optional

import httpx

from . import USER_AGENT
from .config import RunnerConfig

log = logging.getLogger("noospire.runner.client")
API = "/api/runner/v1"
RETRY_STATUS = {429, 500, 502, 503, 504}


class ControlError(RuntimeError):
    def __init__(self, status: int, code: str) -> None:
        super().__init__(f"control plane error {status}: {code}")
        self.status = status
        self.code = code


class LeaseLost(ControlError):
    pass


class JobBindingError(RuntimeError):
    """Refused locally: the runner does not hold a lease for this job."""


class ControlClient:
    def __init__(self, cfg: RunnerConfig, *, transport: Optional[httpx.AsyncBaseTransport] = None,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                 rng: Callable[[], float] = random.random, retries: int = 4,
                 backoff_base: float = 1.0, backoff_cap: float = 30.0) -> None:
        self._token = cfg.token
        self._sleep, self._rng = sleep, rng
        self.retries, self.base, self.cap = retries, backoff_base, backoff_cap
        self._http = httpx.AsyncClient(
            base_url=cfg.control_url, transport=transport, follow_redirects=False, trust_env=False,
            verify=cfg.control_ca_file or True, timeout=httpx.Timeout(20.0, connect=10.0),
            headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        self.leased: Dict[str, str] = {}  # job id -> engine id

    async def aclose(self) -> None:
        await self._http.aclose()

    def backoff(self, attempt: int) -> float:
        return min(self.cap, self.base * (2 ** attempt)) * self._rng()

    async def _call(self, method: str, path: str, body: Optional[Dict[str, Any]] = None,
                    idempotency_key: Optional[str] = None, job_call: bool = False) -> Dict[str, Any]:
        headers = {"Authorization": f"Bearer {self._token.reveal()}"}
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        last = "unreachable"
        for attempt in range(self.retries + 1):
            try:
                r = await self._http.request(method, API + path, json=body, headers=headers)
            except httpx.TransportError as exc:
                last = type(exc).__name__
                log.warning("control plane %s %s transport error (%s), attempt %d", method, path, last, attempt + 1)
                if attempt < self.retries:
                    await self._sleep(self.backoff(attempt))
                    continue
                raise ControlError(0, f"transport:{last}") from None
            if r.status_code in RETRY_STATUS and attempt < self.retries:
                delay = self.backoff(attempt)
                ra = r.headers.get("Retry-After")
                if ra and ra.isdigit():
                    delay = max(delay, min(float(ra), 120.0))
                log.warning("control plane %s %s -> %d, retrying in %.1fs", method, path, r.status_code, delay)
                await self._sleep(delay)
                continue
            if 300 <= r.status_code < 400:
                raise ControlError(r.status_code, "redirect_refused")
            if r.status_code >= 400:
                code = "error"
                try:
                    j = r.json()
                    err = j.get("error") if isinstance(j, dict) else None
                    if isinstance(err, dict):  # control plane shape: {"error": {"code", "message"}}
                        err = err.get("code")
                    code = str(err or code)[:80]
                except ValueError:
                    pass
                if job_call and r.status_code in (404, 409, 410):
                    raise LeaseLost(r.status_code, code)
                raise ControlError(r.status_code, code)
            if not r.content:
                return {}
            try:
                data = r.json()
            except ValueError:
                raise ControlError(r.status_code, "invalid_json") from None
            return data if isinstance(data, dict) else {"items": data}
        raise ControlError(0, last)

    async def heartbeat(self, version: str, manifests: List[Dict[str, Any]], **extra: Any) -> Dict[str, Any]:
        return await self._call("POST", "/heartbeat", {"version": version, "engines": manifests, **extra})

    async def lease(self, engines: List[str], max_jobs: int) -> List[Dict[str, Any]]:
        if not engines:
            return []
        data = await self._call("POST", "/lease", {"engines": list(engines), "max": max(1, min(4, max_jobs))})
        jobs = data.get("jobs", data.get("items", []))
        if isinstance(data.get("job"), dict):
            jobs = [data["job"]]
        out = []
        for j in jobs if isinstance(jobs, list) else []:
            if isinstance(j, dict) and isinstance(j.get("id"), str):
                self.leased[j["id"]] = str(j.get("engine_id") or j.get("engine") or "")
                out.append(j)
        return out

    def _require(self, job_id: str) -> None:
        if job_id not in self.leased:
            raise JobBindingError("runner does not hold a lease for this job")

    async def progress(self, job_id: str, percent: int, message: str = "") -> Dict[str, Any]:
        self._require(job_id)
        return await self._call("POST", f"/jobs/{job_id}/progress",
                                {"percent": max(0, min(100, int(percent))), "message": message[:200]},
                                job_call=True)

    async def complete(self, job_id: str, result: Dict[str, Any]) -> Dict[str, Any]:
        self._require(job_id)
        body = {"status": result["status"], "findings": result.get("findings", []),
                "evidence": result.get("evidence", []), "summary": result.get("summary", {}),
                "schema": result.get("schema", "noospire.engine-result/v1")}
        try:
            return await self._call("POST", f"/jobs/{job_id}/complete", body,
                                    idempotency_key=f"complete-{job_id}", job_call=True)
        finally:
            self.leased.pop(job_id, None)
