"""SQLmap adapter (Phase 6) — ACTIVE SQL-injection *detection* only, non-destructive.

Source: sqlmap project (https://github.com/sqlmapproject/sqlmap).

Safety is enforced in depth, independent of any UI gating:
- Refuses to run unless the caller asserts VERIFIED ownership of the asset
  (`request.custom_config["ownership_verified"] is True`).
- Builds a fixed, non-destructive command: --batch --risk=1 --level=1 --technique=BEU,
  bounded to the asset's own origin. Data exfiltration (--dump*), OS/shell takeover
  (--os-*), file read/write (--file-*), SQL shell and --tamper are NEVER emitted, and
  any such option arriving via custom config is rejected.
- When the native binary is absent the result is an explicit coverage gap (success=False),
  never a fabricated pass and never a lab stand-in that implies a real probe ran.
"""

from __future__ import annotations

import asyncio
import shutil
import time
from typing import Awaitable, Callable, List, Tuple
from urllib.parse import urlparse

from backend.app.scanners.base import (
    BaseScannerAdapter,
    CancellationToken,
    ScanExecutionRequest,
    ScannerExecutionResult,
)
from backend.app.schemas.common import AssetType, FindingSeverity
from backend.app.schemas.finding import NormalizedFindingCreate

SOURCE_URL = "https://github.com/sqlmapproject/sqlmap"

# Non-destructive base flags. BEU = Boolean, Error, Union (detection techniques only).
SAFE_FLAGS: List[str] = [
    "--batch", "--risk=1", "--level=1", "--technique=BEU",
    "--smart", "--disable-coloring", "--flush-session",
]

# Option prefixes that would make the run destructive / out of scope. Always refused.
FORBIDDEN_PREFIXES: Tuple[str, ...] = (
    "--dump", "--os-", "--file-", "--sql-shell", "--sql-query", "--priv-esc",
    "--reg-", "--udf-", "--tamper", "--eval", "--crawl", "--second-url", "--proxy",
)


class SqlmapRefusal(Exception):
    """Raised when a requested SQLmap invocation violates the safety contract."""


class SqlmapAdapter(BaseScannerAdapter):
    @property
    def engine_name(self) -> str:
        return "sqlmap"

    @property
    def supported_asset_types(self) -> List[AssetType]:
        return [AssetType.WEB_APP, AssetType.API_ENDPOINT, AssetType.DOMAIN]

    def is_available(self) -> Tuple[bool, str]:
        binary = shutil.which("sqlmap") or shutil.which("sqlmap.py")
        if binary:
            return True, f"Native sqlmap located at {binary}"
        return False, "sqlmap binary absent; active SQLi detection is a coverage gap until installed"

    # ----------------------------------------------------------------- safety
    @staticmethod
    def _same_origin(target: str, candidate: str) -> bool:
        t, c = urlparse(target), urlparse(candidate)
        return (t.scheme, t.hostname, t.port) == (c.scheme, c.hostname, c.port)

    def build_command(self, request: ScanExecutionRequest) -> List[str]:
        """Return a vetted, non-destructive argv. Raises SqlmapRefusal on any violation."""
        if not request.custom_config.get("ownership_verified") is True:
            raise SqlmapRefusal("sqlmap requires a VERIFIED-ownership asset")
        target = (request.target_locator or "").strip()
        parsed = urlparse(target)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise SqlmapRefusal("sqlmap target must be an absolute http(s) URL")
        extra = request.custom_config.get("extra_args") or []
        if not isinstance(extra, list):
            raise SqlmapRefusal("extra_args must be a list")
        for a in extra:
            s = str(a)
            if s.startswith(FORBIDDEN_PREFIXES):
                raise SqlmapRefusal(f"forbidden sqlmap option: {s}")
            # Scope guard: a -u/--url override must stay same-origin.
            if s.startswith(("-u", "--url")):
                val = s.split("=", 1)[1] if "=" in s else ""
                if val and not self._same_origin(target, val):
                    raise SqlmapRefusal("sqlmap -u override must stay same-origin")
        binary = shutil.which("sqlmap") or shutil.which("sqlmap.py") or "sqlmap"
        timeout = max(5, int(request.timeout_seconds or 300))
        return [binary, "-u", target, *SAFE_FLAGS,
                f"--timeout={min(30, timeout)}", f"--retries=1", *[str(a) for a in extra]]

    def parse_findings(self, raw_output: str, request: ScanExecutionRequest) -> List[NormalizedFindingCreate]:
        findings: List[NormalizedFindingCreate] = []
        out = raw_output or ""
        # sqlmap prints "Parameter: X (GET)" blocks and "is vulnerable" lines on a positive.
        if "is vulnerable" in out or "sqlmap identified the following injection point" in out:
            param = None
            for line in out.splitlines():
                ls = line.strip()
                if ls.startswith("Parameter:"):
                    param = ls.split("Parameter:", 1)[1].strip()
                    break
            findings.append(NormalizedFindingCreate(
                asset_id=request.asset_id, scan_id=request.scan_id,
                scanner_engine="sqlmap", scanner_rule_id="sqlmap.sqli",
                title="SQL injection detected",
                description=("sqlmap detected a SQL injection point via non-destructive "
                             "detection techniques (boolean/error/union)."),
                severity=FindingSeverity.CRITICAL, original_severity="high",
                cwe_id="CWE-89", target_location=request.target_locator,
                parameter=param,
                remediation=("Use parameterized queries / prepared statements and validate input. "
                             "Do not build SQL by string concatenation."),
                references=[SOURCE_URL, "https://owasp.org/www-community/attacks/SQL_Injection"],
                evidence={"parameter": param, "engine": "sqlmap", "source": SOURCE_URL},
            ))
        return findings

    async def execute(
        self,
        request: ScanExecutionRequest,
        cancel_token: CancellationToken,
        log_callback: Callable[[str, str], Awaitable[None]],
    ) -> ScannerExecutionResult:
        t0 = time.perf_counter()
        available, msg = self.is_available()
        if not available:
            await log_callback("INFO", f"sqlmap coverage gap: {msg}")
            return ScannerExecutionResult(
                engine_name="sqlmap", execution_mode="binary_cli", success=False, exit_code=127,
                raw_output="", error_message=msg, duration_seconds=time.perf_counter() - t0, findings=[])
        try:
            argv = self.build_command(request)
        except SqlmapRefusal as exc:
            await log_callback("WARNING", f"sqlmap refused: {exc}")
            return ScannerExecutionResult(
                engine_name="sqlmap", execution_mode="binary_cli", success=False, exit_code=126,
                raw_output="", error_message=str(exc), duration_seconds=time.perf_counter() - t0, findings=[])
        await log_callback("INFO", "sqlmap starting (non-destructive detection)")
        proc = await asyncio.create_subprocess_exec(
            *argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=request.timeout_seconds or 300)
        except asyncio.TimeoutError:
            proc.kill()
            return ScannerExecutionResult(
                engine_name="sqlmap", execution_mode="binary_cli", success=False, exit_code=124,
                raw_output="", error_message="sqlmap timed out",
                duration_seconds=time.perf_counter() - t0, findings=[])
        text = (out or b"").decode("utf-8", "replace")
        findings = self.parse_findings(text, request)
        return ScannerExecutionResult(
            engine_name="sqlmap", execution_mode="binary_cli", success=proc.returncode == 0,
            exit_code=proc.returncode or 0, raw_output=text[:20000], error_message=None,
            duration_seconds=time.perf_counter() - t0, findings=findings)


__all__ = ["SqlmapAdapter", "SqlmapRefusal", "SOURCE_URL", "SAFE_FLAGS", "FORBIDDEN_PREFIXES"]
