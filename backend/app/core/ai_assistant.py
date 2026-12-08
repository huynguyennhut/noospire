"""AI assistant assessor (Phase 5).

A provider-agnostic client (default: Claude via the Anthropic Messages API over HTTP,
so no SDK dependency) that reviews an asset's verified findings and produces an
advisory risk assessment. Design rules:

- The platform-provided key is the default; an organization may bring its own key
  (stored encrypted at rest, decrypted only in memory here). Keys are NEVER logged.
- The assessor is advisory only: it reads findings, it does not create or mutate them.
- No key / provider unreachable = an explicit COVERAGE_GAP result, never a fake PASS.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any, Dict, List, Optional, Tuple

import httpx

from backend.app.core.config import settings
from backend.app.core.security import decrypt_secret

logger = logging.getLogger("sentinel.ai")

ORG_KEY_SETTING = "ai_api_key_enc"  # Organization.settings slot for the encrypted BYO key

_SYSTEM_PROMPT = (
    "You are a senior defensive security analyst assisting an authorized asset owner. "
    "You are given verified findings from automated, non-destructive assessment engines "
    "for infrastructure the requester owns and is authorized to assess. Produce a concise, "
    "actionable risk assessment for the owner's remediation team. Do NOT produce exploits, "
    "weaponized payloads, or step-by-step intrusion instructions; focus on risk prioritization "
    "and defensive remediation. Respond with ONLY a JSON object of the form: "
    '{"risk_rating": "CRITICAL|HIGH|MEDIUM|LOW|INFO", '
    '"summary": "<2-4 sentence executive summary>", '
    '"key_risks": ["<short risk statement>", ...], '
    '"recommendations": ["<prioritized defensive action>", ...]}'
)


def resolve_key(org_settings: Optional[dict]) -> Tuple[Optional[str], str]:
    """Return (api_key, source). Prefer a tenant bring-your-own key, else the platform key."""
    enc = (org_settings or {}).get(ORG_KEY_SETTING)
    if enc:
        key = decrypt_secret(enc)
        if key:
            return key, "org"
    if settings.ANTHROPIC_API_KEY:
        return settings.ANTHROPIC_API_KEY, "platform"
    return None, "none"


def build_findings_payload(findings: List[Any], asset_label: str) -> Dict[str, Any]:
    """Shape a compact, non-sensitive payload from NormalizedFinding rows."""
    items: List[Dict[str, Any]] = []
    for f in findings[: settings.AI_MAX_FINDINGS]:
        items.append({
            "title": getattr(f, "title", None),
            "severity": getattr(f, "severity", None),
            "status": getattr(f, "status", None),
            "engine": getattr(f, "scanner_engine", None),
            "cve": getattr(f, "cve_id", None),
            "cvss": getattr(f, "cvss_score", None),
            "location": getattr(f, "target_location", None),
            "component": getattr(f, "target_component", None),
            "description": (getattr(f, "description", "") or "")[:400],
        })
    return {"asset": asset_label, "finding_count": len(findings), "findings": items}


def _extract_json(text: str) -> Optional[dict]:
    """Best-effort: pull the first JSON object out of a model response."""
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        pass
    m = re.search(r"\{.*\}", text, re.DOTALL)
    if m:
        try:
            return json.loads(m.group(0))
        except Exception:
            return None
    return None


async def _call_anthropic(api_key: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Call the Anthropic Messages API. Returns {text, usage} or raises."""
    user_content = (
        "Assess the following verified findings and return the JSON described in the system "
        "instructions.\n\n" + json.dumps(payload, ensure_ascii=False)
    )
    body = {
        "model": settings.AI_MODEL,
        "max_tokens": settings.AI_MAX_TOKENS,
        "system": _SYSTEM_PROMPT,
        "messages": [{"role": "user", "content": user_content}],
    }
    headers = {
        "x-api-key": api_key,
        "anthropic-version": settings.AI_ANTHROPIC_VERSION,
        "content-type": "application/json",
    }
    async with httpx.AsyncClient(timeout=settings.AI_TIMEOUT) as client:
        r = await client.post(f"{settings.AI_API_BASE}/v1/messages", json=body, headers=headers)
    if r.status_code != 200:
        # Never include the key; surface only a safe, truncated provider message.
        raise RuntimeError(f"provider HTTP {r.status_code}: {r.text[:300]}")
    data = r.json()
    parts = data.get("content") or []
    text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and p.get("type") == "text")
    return {"text": text, "usage": data.get("usage") or {}}


async def assess(api_key: Optional[str], key_source: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Run the assessment. Returns a structured result dict (never raises).

    status: COMPLETED | COVERAGE_GAP | ERROR. COVERAGE_GAP when no key is configured —
    an honest coverage gap, explicitly not a passing verdict.
    """
    base = {"provider": settings.AI_PROVIDER, "model": settings.AI_MODEL,
            "key_source": key_source, "usage": {}, "risk_rating": None,
            "summary": "", "result": {}, "error": None}
    if not api_key:
        base.update({
            "status": "COVERAGE_GAP",
            "summary": ("AI assessment unavailable: no provider API key is configured for this "
                        "organization or platform. This is a coverage gap, not a passing result."),
            "result": {"coverage_gap": True},
        })
        return base
    try:
        out = await _call_anthropic(api_key, payload)
    except Exception as e:
        logger.warning("ai assessment failed: %s", str(e)[:300])
        base.update({"status": "ERROR", "error": str(e)[:500],
                     "summary": "AI assessment could not be completed due to a provider error."})
        return base

    parsed = _extract_json(out["text"]) or {}
    rating = str(parsed.get("risk_rating") or "").upper() or None
    summary = parsed.get("summary") or out["text"][:800]
    base.update({
        "status": "COMPLETED",
        "usage": out.get("usage") or {},
        "risk_rating": rating,
        "summary": summary,
        "result": {
            "risk_rating": rating,
            "key_risks": parsed.get("key_risks") or [],
            "recommendations": parsed.get("recommendations") or [],
            "raw_text": out["text"][:4000],
        },
    })
    return base


__all__ = ["resolve_key", "build_findings_payload", "assess", "ORG_KEY_SETTING"]
