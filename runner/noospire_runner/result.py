"""``noospire.engine-result/v1`` construction: stable fingerprints, redacted capped evidence."""

from __future__ import annotations

import contextvars
import hashlib
import json
import re
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import parse_qsl, urlsplit

from ._backend import redact

SCHEMA = "noospire.engine-result/v1"
# Set per job from the lease: the platform administrator allowed this organization to see evidence unmasked.
UNMASKED: "contextvars.ContextVar[bool]" = contextvars.ContextVar("unmasked", default=False)
SEVERITIES = ("CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO")
CONFIDENCES = ("LOW", "MEDIUM", "HIGH", "CONFIRMED")
CATEGORIES = ("DISCOVERY", "NETWORK", "WEB", "API", "EMAIL", "CLOUD", "SUPPLY_CHAIN")
EVIDENCE_KINDS = ("HTTP_EXCHANGE", "DNS_RECORD", "TLS_CERT", "HEADER", "TEXT")
EVIDENCE_MAX_BYTES = 16 * 1024
MAX_FINDINGS = 1000
MAX_EVIDENCE_PER_FINDING = 5
REF_TYPES = ("CWE", "CVE", "OWASP", "URL")  # control-plane enum; anything else is dropped

# Bodies are never collected, whoever asks. NoosPire's own keys are never shown.
_BODY_KEY = re.compile(r"^(body|response_body|request_body|raw|request|response)$", re.I)
_OWN_TOKEN = re.compile(r"\b(?:nst|nrn)_[a-z0-9]+_[a-z0-9]+\b", re.I)

# Keys whose values are never forwarded, whatever they contain.
_DROP_KEY = re.compile(r"^(cookie|set-cookie|authorization|proxy-authorization|body|response_body|"
                       r"request_body|raw|request|response|password|token|secret|session|api[_-]?key)$", re.I)
_SEVERITY_ALIASES = {"CRITICAL": "CRITICAL", "HIGH": "HIGH", "MEDIUM": "MEDIUM", "MODERATE": "MEDIUM",
                     "LOW": "LOW", "INFO": "INFO", "INFORMATIONAL": "INFO", "UNKNOWN": "INFO", "NONE": "INFO"}


def map_severity(value: Any) -> str:
    return _SEVERITY_ALIASES.get(str(value or "").strip().upper(), "INFO")


def normalize_location(url: str) -> str:
    """Canonical location: lowercase scheme/host, default port dropped, no fragment, query
    reduced to sorted parameter *names* (values may hold personal data / vary per run)."""
    try:
        p = urlsplit(url.strip())
        host = (p.hostname or "").lower().rstrip(".")
        port = p.port
    except (ValueError, AttributeError):
        return redact(str(url), 512) or ""
    if not p.scheme or not host:
        return redact(str(url), 512) or ""
    scheme = p.scheme.lower()
    netloc = f"[{host}]" if ":" in host else host
    if port and not ((scheme == "https" and port == 443) or (scheme == "http" and port == 80)):
        netloc += f":{port}"
    path = re.sub(r"/{2,}", "/", p.path or "/")
    if len(path) > 1:
        path = path.rstrip("/")
    names = sorted({k for k, _ in parse_qsl(p.query, keep_blank_values=True)})
    q = ("?" + "&".join(f"{k}=" for k in names)) if names else ""
    return f"{scheme}://{netloc}{path}{q}"


def fingerprint(engine_id: str, rule_id: str, location: str = "", param: str = "") -> str:
    """Stable across runs: engine + rule + canonical location + parameter name."""
    basis = "\x1f".join([engine_id, str(rule_id).strip().lower(), normalize_location(location) if location else "",
                         (param or "").strip().lower()])
    return f"{engine_id}:{hashlib.sha256(basis.encode()).hexdigest()[:32]}"


def _clean(value: Any, depth: int = 0, keep_personal: bool = False, keep_secrets: bool = False) -> Any:
    if depth > 6:
        return "[truncated:depth]"
    if isinstance(value, dict):
        out = {}
        for k, v in list(value.items())[:50]:
            ks = str(k)[:64]
            if (_BODY_KEY if keep_secrets else _DROP_KEY).match(ks):
                out[ks] = "[REDACTED]"
            else:
                out[ks] = _clean(v, depth + 1, keep_personal, keep_secrets)
        return out
    if isinstance(value, (list, tuple)):
        return [_clean(v, depth + 1, keep_personal, keep_secrets) for v in list(value)[:50]]
    if isinstance(value, bool) or value is None or isinstance(value, (int, float)):
        return value
    if keep_secrets:
        return _OWN_TOKEN.sub("[REDACTED:token]", str(value))[:2000]
    return redact(str(value), 2000, keep_personal)


def make_evidence(kind: str, data: Dict[str, Any]) -> Dict[str, Any]:
    if kind not in EVIDENCE_KINDS:
        kind = "TEXT"
    cleaned = _clean(data)
    blob = json.dumps(cleaned, sort_keys=True, ensure_ascii=False)
    if len(blob.encode()) > EVIDENCE_MAX_BYTES:
        cleaned = {"truncated": True, "preview": redact(blob, 4000)}
    out = {"kind": kind, "data": cleaned}
    # What the owner may choose to see in a report: personal data readable, and secrets too when the
    # platform administrator allowed it. The control plane encrypts it. Only sent when it differs.
    full = _clean(data, 0, True, UNMASKED.get())
    if full != cleaned and not cleaned.get("truncated") and len(json.dumps(full, ensure_ascii=False).encode()) <= EVIDENCE_MAX_BYTES:
        out["full"] = full
    return out


def make_finding(engine_id: str, *, rule_id: str, title: str, severity: Any, category: str,
                 location: str, description: str = "", confidence: str = "MEDIUM", param: str = "",
                 refs: Optional[List[Dict[str, str]]] = None, recommendation: str = "",
                 evidence: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    refs_out = []
    for r in refs or []:
        t, v = str(r.get("type", "")).upper(), str(r.get("value", "")).strip()
        if t in REF_TYPES and v and len(refs_out) < 20:
            refs_out.append({"type": t, "value": v[:300]})
    return {
        "fingerprint": fingerprint(engine_id, rule_id, location, param),
        "rule_id": str(rule_id)[:200],
        "title": redact(title, 300) or rule_id,
        "description": redact(description, 4000) or "",
        "category": category if category in CATEGORIES else "WEB",
        "severity": map_severity(severity),
        "confidence": confidence if confidence in CONFIDENCES else "MEDIUM",
        "location": normalize_location(location) if location else "",
        "refs": refs_out,
        "recommendation": redact(recommendation, 2000) or "",
        "evidence": list(evidence or [])[:MAX_EVIDENCE_PER_FINDING],
    }


def dedupe(findings: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    seen: Dict[str, Dict[str, Any]] = {}
    for f in findings:
        fp = f["fingerprint"]
        if fp in seen:
            ev = seen[fp]["evidence"]
            ev.extend(f.get("evidence", [])[: max(0, MAX_EVIDENCE_PER_FINDING - len(ev))])
        else:
            seen[fp] = f
    out = sorted(seen.values(), key=lambda f: (SEVERITIES.index(f["severity"]), f["fingerprint"]))
    return out[:MAX_FINDINGS]


def build_result(status: str, findings: Iterable[Dict[str, Any]], summary: Dict[str, Any]) -> Dict[str, Any]:
    res = {"schema": SCHEMA, "status": status, "summary": _clean(summary), "findings": dedupe(findings)}
    validate_result(res)
    return res


def validate_result(res: Dict[str, Any]) -> None:
    if res.get("status") not in ("SUCCEEDED", "FAILED"):
        raise ValueError("result.status must be SUCCEEDED or FAILED")
    if not isinstance(res.get("summary"), dict):
        raise ValueError("result.summary must be an object")
    for f in res.get("findings", []):
        for key in ("fingerprint", "rule_id", "title", "severity", "category", "confidence", "location"):
            if key not in f:
                raise ValueError(f"finding missing {key}")
        if f["severity"] not in SEVERITIES or f["confidence"] not in CONFIDENCES or f["category"] not in CATEGORIES:
            raise ValueError("finding has an invalid enum value")
        for e in f.get("evidence", []):
            if e.get("kind") not in EVIDENCE_KINDS:
                raise ValueError("evidence kind invalid")
            if len(json.dumps(e.get("data"), ensure_ascii=False).encode()) > EVIDENCE_MAX_BYTES:
                raise ValueError("evidence item exceeds 16 KB")
