"""Engine catalog (Phase 6): the single declarative source of every assessment engine
Noospire can offer a tenant, with provenance ("dẫn nguồn"), category, safety posture and
live availability.

Honesty contract (matches `api/engines.py`): this catalog describes what an engine IS and
whether its driver/binary is present — it never claims an engine executed. Two integration
states exist:
  - "fenced":  wired into the durable, cancellable defensive worker (engines/runner.py).
  - "adapter": a BaseScannerAdapter exists (scanners/*); execution wiring is staged.

Safety posture:
  - category PASSIVE/SCA/DISCOVERY: no active payloads sent to the target.
  - category ACTIVE: sends crafted requests (e.g. SQL injection probes). These require a
    VERIFIED-ownership asset and are opt-in per asset, run non-destructively (no data dump,
    no OS/shell, low risk/level, same-origin, rate-limited). `destructive` is always False:
    Noospire never offers a destructive engine.
"""

from __future__ import annotations

import shutil
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional


@dataclass(frozen=True)
class EngineSpec:
    id: str
    name: str
    vendor: str
    source_url: str                 # provenance: upstream project / rule source
    category: str                   # PASSIVE | ACTIVE | SCA | DISCOVERY
    integration: str                # fenced | adapter
    requires_ownership: bool        # active engines only run on VERIFIED-owned assets
    default_enabled: bool
    destructive: bool               # always False — kept explicit for auditability
    description: str
    safety_notes: str
    capabilities: List[str] = field(default_factory=list)
    _probe: Optional[Callable[[], Optional[str]]] = None

    def availability(self) -> Dict[str, Optional[str]]:
        """Report whether this engine's driver is usable now, honestly.

        fenced engines are always 'integrated'; adapter engines report whether their
        native binary is on PATH. Absence is a coverage gap, never a silent pass.
        """
        if self.integration == "fenced":
            return {"available": True, "mechanism": "fenced-defensive-worker", "path": None}
        probed = self._probe() if self._probe else None
        if not probed:
            return {"available": False, "mechanism": "unavailable", "path": None}
        # A filesystem path means a native binary; any other token names a built-in driver.
        if isinstance(probed, str) and probed.startswith("/"):
            return {"available": True, "mechanism": "native-cli", "path": probed}
        return {"available": True, "mechanism": "builtin-analyzer", "path": None}


def _which(*names: str) -> Optional[str]:
    for n in names:
        p = shutil.which(n)
        if p:
            return p
    return None


# Lazy imports avoid a hard dependency at module import time.
def _v_public_web() -> Optional[str]:
    from backend.app.engines import public_web
    return public_web.DRIVER_VERSION


ENGINE_CATALOG: List[EngineSpec] = [
    EngineSpec(
        id="public_web", name="Public web response baseline", vendor="Noospire",
        source_url="https://github.com/noospire/noospire",
        category="PASSIVE", integration="fenced", requires_ownership=False,
        default_enabled=True, destructive=False,
        description="Bounded HEAD / same-origin GET: TLS, headers, cookies, HTML policy.",
        safety_notes="Single bounded request; no crawling, no auth, SSRF-guarded.",
        capabilities=["tls-verification", "response-header-policy", "cookie-secure", "html-policy"],
    ),
    EngineSpec(
        id="tls_health", name="TLS / health measurement", vendor="Noospire",
        source_url="https://github.com/noospire/noospire",
        category="PASSIVE", integration="fenced", requires_ownership=False,
        default_enabled=True, destructive=False,
        description="Read-only TLS certificate, expiry, HTTP status and latency.",
        safety_notes="Read-only handshake; metadata/private egress denied.",
        capabilities=["tls-expiry", "http-status", "latency"],
    ),
    EngineSpec(
        id="sbom", name="SBOM vs advisories", vendor="Noospire",
        source_url="https://osv.dev",
        category="SCA", integration="fenced", requires_ownership=False,
        default_enabled=True, destructive=False,
        description="Matches a supplied CycloneDX/SPDX SBOM against versioned advisories.",
        safety_notes="Offline analysis of a supplied SBOM; no target traffic.",
        capabilities=["cyclonedx", "spdx", "semver"],
    ),
    EngineSpec(
        id="nuclei", name="Nuclei template scanner", vendor="ProjectDiscovery",
        source_url="https://github.com/projectdiscovery/nuclei",
        category="PASSIVE", integration="adapter", requires_ownership=False,
        default_enabled=False, destructive=False,
        description="Community/custom templates for exposures, misconfig and CVEs.",
        safety_notes="Default template set is non-intrusive; intrusive templates excluded.",
        capabilities=["templates", "cve", "misconfiguration", "exposed-panels"],
        _probe=lambda: _which("nuclei", "nuclei.exe"),
    ),
    EngineSpec(
        id="zap", name="OWASP ZAP baseline", vendor="OWASP",
        source_url="https://www.zaproxy.org",
        category="PASSIVE", integration="adapter", requires_ownership=False,
        default_enabled=False, destructive=False,
        description="Passive baseline scan of HTTP responses for common web weaknesses.",
        safety_notes="Baseline (passive) mode only; active attack rules are not enabled here.",
        capabilities=["passive-rules", "headers", "cookies", "spider-passive"],
        _probe=lambda: _which("zap.sh", "zaproxy", "owasp-zap", "zap-baseline.py"),
    ),
    EngineSpec(
        id="trivy", name="Trivy SCA / container", vendor="Aqua Security",
        source_url="https://github.com/aquasecurity/trivy",
        category="SCA", integration="adapter", requires_ownership=False,
        default_enabled=False, destructive=False,
        description="Dependency and container image vulnerability/misconfig scanning.",
        safety_notes="Reads artifacts/images; no traffic to the live target.",
        capabilities=["dependencies", "container-image", "iac-misconfig", "secrets"],
        _probe=lambda: _which("trivy", "trivy.exe"),
    ),
    EngineSpec(
        id="leaked_infra", name="Leaked-infrastructure exposure", vendor="Noospire",
        source_url="https://owasp.org/www-project-web-security-testing-guide/",
        category="DISCOVERY", integration="adapter", requires_ownership=False,
        default_enabled=True, destructive=False,
        description="Flags exposed sensitive files (.env/.git/backups), leaked secrets and verbose version disclosure.",
        safety_notes=("Bounded same-origin GETs of well-known sensitive paths; read-only; "
                      "secrets are redacted and never stored. SSRF-guarded fetch is staged in the worker."),
        capabilities=["exposed-dotfiles", "git-svn-metadata", "backup-archives", "secret-leak", "version-disclosure"],
        _probe=lambda: "analyzer",  # pure analyzer is always present; fetch wiring is staged
    ),
    EngineSpec(
        id="sqlmap", name="SQLmap injection probe", vendor="sqlmap project",
        source_url="https://github.com/sqlmapproject/sqlmap",
        category="ACTIVE", integration="adapter", requires_ownership=True,
        default_enabled=False, destructive=False,
        description="Detects SQL injection on owned endpoints, non-destructively.",
        safety_notes=("ACTIVE: VERIFIED ownership required, opt-in per asset. Runs with "
                      "--batch --risk=1 --level=1 --technique=BEU, same-origin only; data "
                      "dump (--dump), OS/shell (--os-*), file and tamper options are refused."),
        capabilities=["sqli-detection", "boolean-blind", "error-based", "union"],
        _probe=lambda: _which("sqlmap", "sqlmap.py"),
    ),
]

ENGINES_BY_ID: Dict[str, EngineSpec] = {e.id: e for e in ENGINE_CATALOG}


def get_engine(engine_id: str) -> Optional[EngineSpec]:
    return ENGINES_BY_ID.get(engine_id)


def spec_public_view(e: EngineSpec) -> dict:
    """Serialize a catalog entry (+ live availability) for API responses."""
    return {
        "id": e.id, "name": e.name, "vendor": e.vendor, "source_url": e.source_url,
        "category": e.category, "integration": e.integration,
        "requires_ownership": e.requires_ownership, "default_enabled": e.default_enabled,
        "destructive": e.destructive, "description": e.description,
        "safety_notes": e.safety_notes, "capabilities": list(e.capabilities),
        "availability": e.availability(),
    }


__all__ = ["EngineSpec", "ENGINE_CATALOG", "ENGINES_BY_ID", "get_engine", "spec_public_view"]
