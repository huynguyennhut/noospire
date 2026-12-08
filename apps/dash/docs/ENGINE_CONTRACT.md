# NoosPire engine adapter contract v1

Every engine, whether it runs in the Worker or the runner, publishes a manifest. Admin and the
orchestrator trust only manifest fields that are re-validated server-side.

```jsonc
{
  "id": "zap_baseline",                 // [a-z0-9_]{3,40}, stable
  "name": "OWASP ZAP baseline (passive)",
  "version": "2.16.0+np1",
  "category": "WEB",                    // DISCOVERY | NETWORK | WEB | API | EMAIL | CLOUD | SUPPLY_CHAIN
  "tier": "L1",                         // L0 passive/config · L1 safe active (scope + consent) · L2 authenticated/intrusive (separate authorization)
  "execution": "RUNNER",                // WORKER | RUNNER
  "capabilities": ["passive_scan", "spider_limited"],
  "asset_types": ["WEB", "API"],
  "requires": { "ownership": true, "scope": true, "consent": true, "credentials": false },
  "risk": "LOW",                        // LOW | MEDIUM | HIGH (HIGH never default-enabled)
  "destructive": false,                 // must be false; the registry rejects true
  "config_schema": { /* JSON Schema */ },
  "input_schema":  { /* JSON Schema: {target_url, allow_hosts[], limits{max_requests, max_minutes, rps}} */ },
  "output_schema": "noospire.engine-result/v1",
  "timeout_s": 900,
  "rate_limit": { "rps": 5, "max_requests": 2000 },
  "concurrency": { "per_org": 1, "global": 4 },
  "health": { "probe": "binary_version" },
  "docs": { "vi": "…", "en": "…", "upstream": "https://www.zaproxy.org/docs/docker/baseline-scan/" },
  "normalization": { "severity_map": { "High": "HIGH", "Medium": "MEDIUM", "Low": "LOW", "Informational": "INFO" },
                     "fingerprint": "pluginId + normalized url path + param", "confidence_map": { "High": "HIGH", "Medium": "MEDIUM", "Low": "LOW" } }
}
```

`noospire.engine-result/v1` (Worker engines return it; runners POST it to `/jobs/:id/complete`):
```jsonc
{ "status": "SUCCEEDED|FAILED", "summary": { "requests": 120, "duration_ms": 53000 },
  "findings": [ { "fingerprint": "…", "rule_id": "…", "title": "…", "description": "…", "category": "WEB",
                  "severity": "MEDIUM", "confidence": "HIGH", "location": "https://host/path",
                  "refs": [{"type":"CWE","value":"CWE-693"},{"type":"OWASP","value":"A02:2025"}],
                  "recommendation": "…",
                  "evidence": [{ "kind": "HEADER", "data": { "header": "content-security-policy", "observed": null } }] } ] }
```
Rules:
- Evidence is redacted (lib/redact.ts or the Python equivalent) and capped at 16 KB per item.
  Never store raw bodies, cookies or auth headers.
- Fingerprints are stable across runs; rescan verification depends on them.
- Engines never choose their target: input comes from the job, and every request is checked
  against `allow_hosts` + public IP policy (Worker: `safeFetch`; runner: `core/ssrf.py` + pinned resolution).
- No DoS, brute force, credential stuffing or destructive payloads. Rate limits are enforced by the engine host.
- Tiers: L0 runs on any VERIFIED + IN_SCOPE asset; L1 needs recorded consent per run (text version stored);
  L2 is not available (requires a future authorization workflow and test environments).
