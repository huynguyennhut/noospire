"""Bridge: push scanner findings into a Noospire Dash source (``noospire.findings/v1``).

The module is duck-typed on purpose: ``asset``, ``scan`` and each finding only need the
attributes of the SQLAlchemy models (``Asset``, ``Scan``, ``NormalizedFinding``), so the
mapping can be exercised with in-memory objects and never touches a database itself.

Safety properties:
* evidence is a short, allow-listed, regex-redacted summary; ``raw_payload`` and any
  response body / header / cookie / token-like fields are never sent;
* the document is deterministic for a given scan (``generated_at`` comes from the scan,
  findings are sorted, JSON is serialised canonically) so a retry with the same
  ``Idempotency-Key`` is a byte-identical replay instead of a 409;
* ``push`` only talks HTTPS (plain HTTP is allowed for localhost only), never follows
  redirects (the bearer token must not leak to another origin), only sends tokens shaped
  like Dash source tokens, and never logs or echoes the token.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Iterable, Optional
from urllib.parse import urlsplit

import httpx

logger = logging.getLogger(__name__)

SCHEMA_ID = "noospire.findings/v1"
INGEST_PATH = "/api/ingest/v1/findings"
TOOL_NAME = "noospire-scanner"
MAX_FINDINGS = 5000
MAX_BODY_BYTES = 5 * 1024 * 1024
EVIDENCE_MAX = 1500
TOKEN_RE = re.compile(r"^nst_[a-z0-9]{8}_[a-z0-9]{32,}$")
CVE_RE = re.compile(r"^CVE-\d{4}-\d{4,}$", re.IGNORECASE)
LOCAL_HOSTS = {"localhost"}

# Statuses that mean "no longer needs work" in the scanner lifecycle (incl. legacy names).
CLOSED_STATUSES = frozenset(
    {"FALSE_POSITIVE", "ACCEPTED_RISK", "RESOLVED", "NOT_AFFECTED", "MUTED"}
)

_SEVERITY_ALIASES = {
    "CRITICAL": "CRITICAL", "CRIT": "CRITICAL",
    "HIGH": "HIGH", "IMPORTANT": "HIGH",
    "MEDIUM": "MEDIUM", "MED": "MEDIUM", "MODERATE": "MEDIUM", "WARNING": "MEDIUM",
    "LOW": "LOW", "MINOR": "LOW",
    "INFO": "INFO", "INFORMATIONAL": "INFO", "INFORMATION": "INFO", "NOTE": "INFO",
    "NONE": "INFO", "UNKNOWN": "INFO",
}

# Evidence keys that are never forwarded, whatever their value.
_UNSAFE_KEY_RE = re.compile(
    r"body|response|request|raw|payload|header|cookie|token|secret|pass|pwd|auth|session|"
    r"csrf|jwt|api[_-]?key|credential|html|content|dump|snippet|sample|data",
    re.IGNORECASE,
)

_REDACT_RULES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b"), "[REDACTED:jwt]"),
    (re.compile(r"\b(authorization|proxy-authorization)\s*[:=]\s*\"?(bearer|basic|token)?\s*[^\s\"',;]+", re.I),
     r"\1: [REDACTED]"),
    (re.compile(r"\bbearer\s+[A-Za-z0-9._~+/=-]{8,}", re.I), "Bearer [REDACTED]"),
    (re.compile(r"\b(set-cookie|cookie)\s*[:=]\s*[^\r\n]+", re.I), r"\1: [REDACTED]"),
    (re.compile(r"\b(?:nst|nrn)_[a-z0-9]+_[a-z0-9]+\b", re.I), "[REDACTED:token]"),
    (re.compile(r"\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9]{16,}\b"), "[REDACTED:key]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED:aws-key]"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"), "[REDACTED:github-token]"),
    (re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}\b"), "[REDACTED:slack-token]"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)"),
     "[REDACTED:private-key]"),
    (re.compile(
        r"\b(pass(word)?|passwd|pwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret|"
        r"token|private[_-]?key|session(id)?|sid|csrf[_-]?token|auth)\b(\s*[\"']?\s*[:=]\s*[\"']?)"
        r"([^\s\"'&,;}{]{3,})", re.I),
     r"\1\4[REDACTED]"),
    # credentials embedded in URLs: scheme://user:pass@host
    (re.compile(r"(\b[a-z][a-z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@", re.I), r"\1[REDACTED]@"),
    (re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"), "[REDACTED:email]"),
    (re.compile(r"(?<![\d.])(\+?84|0)(3|5|7|8|9)\d{8}(?!\d)"), "[REDACTED:phone]"),
    (re.compile(r"\b(?:\d[ -]?){13,19}\b"), "[REDACTED:number]"),
    # long opaque high-entropy strings (session ids, signatures)
    (re.compile(r"\b[A-Za-z0-9+_-]{48,}={0,2}"), "[REDACTED:opaque]"),
]


_PERSONAL = {"[REDACTED:email]", "[REDACTED:phone]", "[REDACTED:number]"}
_URL_PATH_RE = re.compile(r"https?://[^\s\"'<>?#@]*$", re.I)
_SLUG_RE = re.compile(r"[a-z0-9]{1,16}(?:[-_][a-z0-9]{1,16}){4,}")


def _mask(repl: str):
    """Replacement that leaves readable parts of a public URL path alone (article slugs, numeric ids)."""
    def sub(m: "re.Match[str]") -> str:
        if _URL_PATH_RE.search(m.string, max(0, m.start() - 600), m.start()):
            if repl != "[REDACTED:opaque]" or _SLUG_RE.fullmatch(m.group(0)):
                return m.group(0)
        return repl
    return sub


def redact(text: Optional[str], max_len: int = 2000, keep_personal: bool = False) -> Optional[str]:
    """Conservative secret/PII redactor. Truncates to ``max_len`` characters.

    ``keep_personal`` leaves e-mail addresses, phone numbers and long numbers; secrets are masked either way.
    """
    if text is None:
        return None
    s = str(text)
    for pattern, repl in _REDACT_RULES:
        if keep_personal and repl in _PERSONAL:
            continue
        s = pattern.sub(_mask(repl) if repl in ("[REDACTED:phone]", "[REDACTED:number]", "[REDACTED:opaque]") else repl, s)
    s = s.replace("\x00", "")
    if len(s) > max_len:
        s = s[: max(0, max_len - 14)] + " …[truncated]"
    return s


def map_severity(value: Any) -> str:
    """Scanner severity (any case/alias) → CRITICAL|HIGH|MEDIUM|LOW|INFO. Unknown → INFO."""
    if value is None:
        return "INFO"
    raw = getattr(value, "value", value)
    return _SEVERITY_ALIASES.get(str(raw).strip().upper(), "INFO")


def idempotency_key(scan: Any) -> str:
    """Deterministic per scan, so re-pushing the same scan is a replay, never a duplicate."""
    return f"noospire-scan-{scan.id}"


def _status(finding: Any) -> str:
    raw = getattr(finding, "status", None)
    return str(getattr(raw, "value", raw) or "").strip().upper()


def _iso(dt: Any) -> Optional[str]:
    if not isinstance(dt, datetime):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _scalar(v: Any) -> Optional[str]:
    if isinstance(v, bool) or isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, str):
        return v
    if isinstance(v, (list, tuple)) and all(isinstance(x, (str, int, float)) for x in v) and len(v) <= 10:
        return ", ".join(str(x) for x in v)
    return None  # nested structures are not summarised


def summarize_evidence(finding: Any) -> Optional[str]:
    """Short redacted summary from allow-listed scalar evidence fields.

    Never includes ``raw_payload`` or any key that looks like a body, header, cookie or
    credential; nested objects are skipped; each value is capped at 200 characters.
    """
    lines: list[str] = []
    evidence = getattr(finding, "evidence", None)
    if isinstance(evidence, dict):
        for key in sorted(evidence, key=str):
            if _UNSAFE_KEY_RE.search(str(key)):
                continue
            val = _scalar(evidence[key])
            if val is None or not val.strip():
                continue
            val = val.replace("\r", " ").replace("\n", " ").strip()
            if len(val) > 200:
                val = val[:197] + "…"
            lines.append(f"{key}: {val}")
    for label, attr in (("component", "target_component"), ("affected_version", "affected_version"),
                        ("fixed_version", "fixed_version"), ("cwe", "cwe_id"),
                        ("cvss_vector", "cvss_vector"), ("epss", "epss_score")):
        val = getattr(finding, attr, None)
        if val not in (None, ""):
            lines.append(f"{label}: {val}")
    engine = getattr(finding, "scanner_engine", None)
    if engine:
        lines.append(f"engine: {engine}")
    if not lines:
        return None
    return redact("\n".join(lines), EVIDENCE_MAX)


def map_finding(finding: Any) -> dict:
    cve = (getattr(finding, "cve_id", None) or "").strip()
    cvss = getattr(finding, "cvss_score", None)
    try:
        cvss = None if cvss is None else round(min(10.0, max(0.0, float(cvss))), 1)
    except (TypeError, ValueError):
        cvss = None
    kev = bool(getattr(finding, "is_kev", False))
    rule_id = getattr(finding, "scanner_rule_id", None)
    title = (getattr(finding, "title", None) or rule_id or "Untitled finding").strip()
    item = {
        "id": str(finding.fingerprint)[:256],
        "rule_id": (str(rule_id)[:256] if rule_id else None),
        "title": redact(title, 500),
        "severity": map_severity(getattr(finding, "severity", None)),
        "location": redact(getattr(finding, "target_location", None), 2000),
        "cve": cve.upper() if CVE_RE.match(cve) else None,
        "cvss": cvss,
        "kev": kev,
        "intel_source": "CISA KEV" if kev else None,
        "evidence": summarize_evidence(finding),
        "recommendation": redact(getattr(finding, "remediation", None), 8000),
    }
    return {k: v for k, v in item.items() if v is not None}


def build_document(asset: Any, findings: Iterable[Any], scan: Any, dash_asset_ref: str,
                   project_ref: Optional[str] = None, include_closed: bool = False) -> dict:
    """Map scanner findings for one scan/asset into a ``noospire.findings/v1`` document.

    ``dash_asset_ref`` is the Dash asset id (``ast_…``) or identifier — the scanner's own
    asset UUID means nothing to Dash. Findings for other assets/scans are ignored.
    Duplicate fingerprints keep the most severe occurrence.
    """
    if not dash_asset_ref or not str(dash_asset_ref).strip():
        raise ValueError("dash_asset_ref is required (Dash asset id ast_… or identifier)")
    order = {"CRITICAL": 4, "HIGH": 3, "MEDIUM": 2, "LOW": 1, "INFO": 0}
    asset_id = getattr(asset, "id", None)
    scan_id = getattr(scan, "id", None)
    by_id: dict[str, dict] = {}
    for f in findings:
        if asset_id is not None and getattr(f, "asset_id", asset_id) != asset_id:
            continue
        if scan_id is not None and getattr(f, "scan_id", scan_id) != scan_id:
            continue
        if not include_closed and _status(f) in CLOSED_STATUSES:
            continue
        item = map_finding(f)
        prev = by_id.get(item["id"])
        if prev is None or order[item["severity"]] > order[prev["severity"]]:
            by_id[item["id"]] = item
    items = [by_id[k] for k in sorted(by_id)]
    if len(items) > MAX_FINDINGS:
        raise ValueError(f"{len(items)} findings exceed the Dash limit of {MAX_FINDINGS} per import")
    doc: dict[str, Any] = {
        "schema": SCHEMA_ID,
        "asset": str(dash_asset_ref).strip()[:500],
        "tool": {"name": TOOL_NAME, "version": None},
        "findings": items,
    }
    engine = getattr(scan, "engine", None)
    if engine:
        doc["tool"]["version"] = str(engine)[:50]
    if project_ref:
        doc["project"] = str(project_ref).strip()[:100]
    generated = (_iso(getattr(scan, "completed_at", None)) or _iso(getattr(scan, "started_at", None))
                 or _iso(getattr(scan, "created_at", None)))
    if generated:
        doc["generated_at"] = generated
    return doc


def serialize(document: dict) -> bytes:
    """Canonical JSON so identical documents hash identically on the server."""
    return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


class DashPushError(Exception):
    def __init__(self, message: str, status: Optional[int] = None, code: Optional[str] = None,
                 details: Any = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.details = details


@dataclass
class PushResult:
    status_code: int
    replayed: bool
    import_id: Optional[str]
    import_status: Optional[str]
    counts: dict = field(default_factory=dict)

    @property
    def outcome(self) -> str:
        return "replayed" if self.replayed else "accepted"


def _is_local(host: str) -> bool:
    if host in LOCAL_HOSTS or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_base_url(base_url: str) -> str:
    parts = urlsplit((base_url or "").strip())
    host = (parts.hostname or "").lower()
    if parts.scheme not in ("https", "http") or not host:
        raise DashPushError("Dash URL must be an absolute https:// URL")
    if parts.username or parts.password:
        raise DashPushError("Dash URL must not embed credentials")
    if parts.scheme == "http" and not _is_local(host):
        raise DashPushError("Refusing plain http:// for a non-local Dash URL; use https://")
    if parts.query or parts.fragment:
        raise DashPushError("Dash URL must not carry a query string or fragment")
    return f"{parts.scheme}://{parts.netloc}{parts.path.rstrip('/')}"


def _error_parts(resp: httpx.Response) -> tuple[Optional[str], str, Any]:
    try:
        err = resp.json().get("error") or {}
        return err.get("code"), redact(str(err.get("message") or ""), 500) or "", err.get("details")
    except Exception:  # noqa: BLE001 - body is not JSON
        return None, redact(resp.text[:300], 300) or "", None


def push(base_url: str, token: str, document: dict, key: str, timeout: float = 30,
         transport: Optional[httpx.BaseTransport] = None) -> PushResult:
    """POST the document to ``<base_url>/api/ingest/v1/findings``.

    202 → accepted (new import); 200 → replay of an earlier import with the same key.
    Raises ``DashPushError`` for everything else, with a message that never contains
    the token.
    """
    url = validate_base_url(base_url) + INGEST_PATH
    if not token or not TOKEN_RE.match(token):
        raise DashPushError("Token is not a Dash source token (expected nst_<8 chars>_<32+ chars>)")
    if not key or len(key) > 200 or not re.fullmatch(r"[\x21-\x7e]+", key):
        raise DashPushError("Idempotency-Key must be 1-200 printable ASCII characters")
    body = serialize(document)
    if len(body) > MAX_BODY_BYTES:
        raise DashPushError(f"Document is {len(body)} bytes; Dash accepts at most {MAX_BODY_BYTES}", status=413)
    headers = {
        "Authorization": f"Bearer {token}",
        "Idempotency-Key": key,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": f"{TOOL_NAME}-dash-bridge/1",
    }
    logger.info("Pushing %d findings to %s (Idempotency-Key=%s)",
                len(document.get("findings", [])), url, key)
    try:
        with httpx.Client(timeout=timeout, follow_redirects=False, transport=transport) as client:
            resp = client.post(url, content=body, headers=headers)
    except httpx.HTTPError as exc:
        raise DashPushError(f"Could not reach Dash: {type(exc).__name__}") from None

    if resp.status_code in (200, 202):
        data = resp.json()
        return PushResult(status_code=resp.status_code,
                          replayed=resp.status_code == 200 or bool(data.get("replayed")),
                          import_id=data.get("import_id"), import_status=data.get("status"),
                          counts=data.get("counts") or {})

    code, message, details = _error_parts(resp)
    status = resp.status_code
    hints = {
        400: "Bad request",
        401: "Token rejected (invalid, revoked, or its source is archived)",
        403: "Forbidden (organization not active or token not allowed)",
        404: "Asset/project not found within the token's projects",
        409: "Idempotency-Key was already used with a different document; "
             "the scan data changed since the first push",
        413: "Document too large for Dash (max 5 MB / 5000 findings)",
        422: "Dash rejected the document as invalid (import recorded as FAILED)",
        429: "Rate limited by Dash; retry later",
    }
    if 300 <= status < 400:
        hint = "Dash answered with a redirect; refusing to follow it with the token"
    else:
        hint = hints.get(status, "Dash server error" if status >= 500 else "Unexpected response")
    raise DashPushError(f"{hint} (HTTP {status}{', ' + code if code else ''}){': ' + message if message else ''}",
                        status=status, code=code, details=details)
