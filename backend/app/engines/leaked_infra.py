"""Leaked-infrastructure exposure analysis (Phase 6).

Detects infrastructure that is unintentionally exposed on an owned web surface:
sensitive files/paths served publicly (.env, .git, backups, status pages), secrets
leaked in response bodies or headers, and verbose version disclosure.

This module is a PURE, deterministic analyzer: it is given already-fetched
(path, status, headers, body) observations and returns normalized finding dicts. It
performs no network I/O itself — the bounded, SSRF-guarded same-origin fetch that
feeds it is wired through the defensive worker (staged), so this stays honest about
what ran. Secrets are NEVER stored: evidence records only a redacted marker and the
detector name.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

SOURCE_URL = "https://github.com/noospire/noospire"
OWASP_REF = "https://owasp.org/www-project-web-security-testing-guide/"


@dataclass(frozen=True)
class SensitivePath:
    path: str
    rule_id: str
    title: str
    severity: str  # CRITICAL | HIGH | MEDIUM | LOW


# Paths that should never be publicly reachable. Matched case-insensitively against the
# request path; a 2xx (or a 200-like body) is treated as exposure.
SENSITIVE_PATHS: Tuple[SensitivePath, ...] = (
    SensitivePath("/.env", "leak.env", "Environment file exposed (.env)", "CRITICAL"),
    SensitivePath("/.git/config", "leak.git-config", "Git repository config exposed", "HIGH"),
    SensitivePath("/.git/HEAD", "leak.git-head", "Git repository metadata exposed", "HIGH"),
    SensitivePath("/.svn/entries", "leak.svn", "Subversion metadata exposed", "MEDIUM"),
    SensitivePath("/.aws/credentials", "leak.aws", "AWS credentials file exposed", "CRITICAL"),
    SensitivePath("/.ssh/id_rsa", "leak.ssh-key", "Private SSH key exposed", "CRITICAL"),
    SensitivePath("/config.php.bak", "leak.config-bak", "Backup config file exposed", "HIGH"),
    SensitivePath("/backup.zip", "leak.backup-archive", "Backup archive exposed", "HIGH"),
    SensitivePath("/.DS_Store", "leak.ds-store", "macOS directory index exposed (.DS_Store)", "LOW"),
    SensitivePath("/server-status", "leak.server-status", "Apache server-status exposed", "MEDIUM"),
    SensitivePath("/phpinfo.php", "leak.phpinfo", "phpinfo() exposed", "MEDIUM"),
    SensitivePath("/.docker/config.json", "leak.docker", "Docker registry credentials exposed", "CRITICAL"),
    SensitivePath("/wp-config.php.bak", "leak.wp-config", "WordPress config backup exposed", "HIGH"),
)

_PATH_INDEX: Dict[str, SensitivePath] = {sp.path.lower(): sp for sp in SENSITIVE_PATHS}

# Secret patterns (detector name -> regex). Values are never stored; only the marker.
SECRET_PATTERNS: Tuple[Tuple[str, re.Pattern], ...] = (
    ("aws_access_key_id", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("google_api_key", re.compile(r"AIza[0-9A-Za-z_\-]{35}")),
    ("slack_token", re.compile(r"xox[baprs]-[0-9A-Za-z-]{10,}")),
    ("private_key_block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----")),
    ("jwt", re.compile(r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}")),
    ("generic_api_secret", re.compile(r"(?i)(?:api[_-]?key|secret|password|passwd)\s*[=:]\s*['\"][^'\"]{8,}['\"]")),
)

# Response headers that disclose exact software versions (verbose = information leak).
_VERSION_IN_HEADER = re.compile(r"\d+\.\d+")


def _finding(rule_id: str, title: str, severity: str, location: str,
             description: str, remediation: str, evidence: dict) -> dict:
    return {
        "scanner_engine": "leaked_infra",
        "scanner_rule_id": rule_id,
        "title": title,
        "severity": severity,
        "original_severity": severity.lower(),
        "target_location": location,
        "description": description,
        "remediation": remediation,
        "references": [SOURCE_URL, OWASP_REF],
        "evidence": {**evidence, "engine": "leaked_infra", "source": SOURCE_URL},
    }


def _is_exposed(status: int, body: Optional[str]) -> bool:
    """A path counts as exposed on a 2xx with a non-empty, non-error body."""
    if not (200 <= status < 300):
        return False
    text = (body or "").strip().lower()
    if not text:
        return True  # 200 with empty body still indicates the resource is served
    # Guard against soft-404 pages that return 200 with a "not found" message.
    return not any(m in text[:400] for m in ("not found", "404", "error 404"))


def detect_secret_markers(text: Optional[str]) -> List[str]:
    """Return the names of secret detectors that matched, without the secret values."""
    hits: List[str] = []
    s = text or ""
    for name, pat in SECRET_PATTERNS:
        if pat.search(s):
            hits.append(name)
    return hits


def analyze_response(path: str, status: int,
                     headers: Optional[List[Tuple[str, str]]] = None,
                     body: Optional[str] = None) -> List[dict]:
    """Analyze one fetched observation and return zero or more finding dicts."""
    findings: List[dict] = []
    norm_path = (path or "").split("?", 1)[0].rstrip("/") or "/"
    headers = headers or []

    # 1. Sensitive path exposed.
    sp = _PATH_INDEX.get(norm_path.lower())
    if sp is not None and _is_exposed(status, body):
        findings.append(_finding(
            sp.rule_id, sp.title, sp.severity, norm_path,
            f"A request to {norm_path} returned HTTP {status}, indicating a sensitive "
            f"resource is publicly reachable.",
            f"Block public access to {norm_path} at the web server / reverse proxy and "
            f"remove it from the document root. Rotate any secrets it may have exposed.",
            {"http_status": status, "path": norm_path},
        ))

    # 2. Secrets leaked in the response body (store only redacted markers).
    markers = detect_secret_markers(body)
    if markers:
        findings.append(_finding(
            "leak.secret-in-body", "Secret material leaked in response", "HIGH", norm_path,
            "The response body contains strings matching known secret formats.",
            "Remove secrets from client-reachable responses; rotate exposed credentials; "
            "serve secrets only from server-side configuration.",
            {"http_status": status, "detectors": markers, "value": "[REDACTED]"},
        ))

    # 3. Verbose version disclosure in headers.
    for name, value in headers:
        lname = (name or "").lower()
        if lname in ("server", "x-powered-by", "x-aspnet-version", "x-generator") \
                and _VERSION_IN_HEADER.search(value or ""):
            findings.append(_finding(
                "leak.version-disclosure",
                f"Verbose version disclosure in '{name}' header", "LOW", norm_path,
                f"The '{name}' response header discloses an exact software version "
                f"({value}), aiding targeted attacks.",
                f"Suppress or genericize the '{name}' header at the web server.",
                {"header": lname, "value": (value or "")[:120]},
            ))
    return findings


def analyze_pages(pages: List[dict]) -> List[dict]:
    """Analyze a list of {path,status,headers,body} observations."""
    out: List[dict] = []
    for p in pages or []:
        out.extend(analyze_response(
            p.get("path") or p.get("url") or "/",
            int(p.get("status") or p.get("http_status") or 0),
            p.get("headers"), p.get("body"),
        ))
    return out


__all__ = ["SensitivePath", "SENSITIVE_PATHS", "SECRET_PATTERNS", "SOURCE_URL",
           "detect_secret_markers", "analyze_response", "analyze_pages"]
