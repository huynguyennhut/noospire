"""Engine manifest validation (docs: apps/dash/docs/ENGINE_CONTRACT.md).

The control plane re-validates manifests server-side; the runner validates its own before
advertising them so a malformed or unsafe manifest never leaves the host."""

from __future__ import annotations

import re
from typing import Any, Dict, List

ID_RE = re.compile(r"^[a-z0-9_]{3,40}$")
CATEGORIES = {"DISCOVERY", "NETWORK", "WEB", "API", "EMAIL", "CLOUD", "SUPPLY_CHAIN"}
TIERS = {"L0", "L1", "L2"}
RISKS = {"LOW", "MEDIUM", "HIGH"}
ASSET_TYPES = {"DOMAIN", "SUBDOMAIN", "WEB", "API", "IP_ADDRESS", "CERTIFICATE", "SERVER"}  # control-plane enum
OUTPUT_SCHEMA = "noospire.engine-result/v1"


class ManifestError(ValueError):
    pass


def validate_manifest(m: Dict[str, Any]) -> Dict[str, Any]:
    errs: List[str] = []

    def need(key: str, typ) -> Any:
        v = m.get(key)
        if not isinstance(v, typ):
            errs.append(f"{key} missing or wrong type")
        return v

    if not isinstance(m, dict):
        raise ManifestError("manifest must be an object")
    mid = need("id", str)
    if isinstance(mid, str) and not ID_RE.match(mid):
        errs.append("id must match [a-z0-9_]{3,40}")
    need("name", str)
    need("version", str)
    if m.get("category") not in CATEGORIES:
        errs.append("category invalid")
    if m.get("tier") not in TIERS:
        errs.append("tier invalid")
    if m.get("tier") == "L2":
        errs.append("L2 engines are not available (needs a separate authorization workflow)")
    if m.get("execution") != "RUNNER":
        errs.append("runner manifests must have execution RUNNER")
    caps = need("capabilities", list)
    if isinstance(caps, list) and not all(isinstance(c, str) for c in caps):
        errs.append("capabilities must be strings")
    at = need("asset_types", list)
    if isinstance(at, list) and (not at or not set(at) <= ASSET_TYPES):
        errs.append("asset_types empty or unknown")
    req = need("requires", dict)
    if isinstance(req, dict):
        for k in ("ownership", "scope", "consent", "credentials"):
            if not isinstance(req.get(k), bool):
                errs.append(f"requires.{k} must be boolean")
        if not req.get("ownership") or not req.get("scope"):
            errs.append("runner engines must require ownership and scope")
        if m.get("tier") == "L1" and not req.get("consent"):
            errs.append("L1 engines must require consent")
    if m.get("risk") not in RISKS:
        errs.append("risk invalid")
    if m.get("risk") == "HIGH":
        errs.append("HIGH risk engines are never advertised by this runner")
    if m.get("destructive") is not False:
        errs.append("destructive must be false")
    need("config_schema", dict)
    need("input_schema", dict)
    if m.get("output_schema") != OUTPUT_SCHEMA:
        errs.append(f"output_schema must be {OUTPUT_SCHEMA}")
    t = m.get("timeout_s")
    if not isinstance(t, int) or isinstance(t, bool) or not 10 <= t <= 3600:
        errs.append("timeout_s must be an int in 10..3600")
    rl = need("rate_limit", dict)
    if isinstance(rl, dict):
        rps, mr = rl.get("rps"), rl.get("max_requests")
        if not isinstance(rps, (int, float)) or not 0 < rps <= 50:
            errs.append("rate_limit.rps must be in (0, 50]")
        if not isinstance(mr, int) or not 1 <= mr <= 100000:
            errs.append("rate_limit.max_requests must be in 1..100000")
    cc = need("concurrency", dict)
    if isinstance(cc, dict):
        for k in ("per_org", "global"):
            if not isinstance(cc.get(k), int) or cc.get(k) < 1:
                errs.append(f"concurrency.{k} must be a positive int")
    need("health", dict)
    docs = need("docs", dict)
    if isinstance(docs, dict) and not (docs.get("vi") and docs.get("en")):
        errs.append("docs.vi and docs.en are required")
    norm = need("normalization", dict)
    if isinstance(norm, dict) and not norm.get("fingerprint"):
        errs.append("normalization.fingerprint is required")
    if errs:
        raise ManifestError("; ".join(errs))
    return m


INPUT_SCHEMA = {
    "type": "object",
    "required": ["target_url", "allow_hosts"],
    "properties": {
        "target_url": {"type": "string", "format": "uri"},
        "allow_hosts": {"type": "array", "items": {"type": "string"}, "minItems": 1},
        "limits": {"type": "object", "properties": {
            "max_requests": {"type": "integer", "minimum": 1},
            "max_minutes": {"type": "number", "minimum": 1},
            "rps": {"type": "number", "exclusiveMinimum": 0}}},
    },
}
