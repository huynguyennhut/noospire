# Scanner → Dash bridge

Pushes one scan's findings from the Python scanner platform (`backend/`) into a Noospire
Dash source through the ingestion API (`POST /api/ingest/v1/findings`, document
`noospire.findings/v1`, see [API.md](API.md)).

| Piece | Path |
| --- | --- |
| Mapping + HTTP client | `backend/app/integrations/dash_push.py` |
| CLI | `scripts/push_to_dash.py` (repo root) |
| Tests | `tests_bridge/test_dash_push.py` (repo root) |

## 1. Setup in Dash

1. Sign in as OWNER/ADMIN of the organisation, open **Sources** and create a source of kind
   **JSON** bound to **one project** (e.g. "Scanner platform").
2. Create a token for that source, scoped to that same single project only. Copy it once
   (`nst_<8>_<40>`); Dash stores only its sha256.
3. Make sure the target asset exists in that project. Note its id (`ast_…`) or its exact
   identifier (e.g. `https://app.example.com`). The scanner's own asset UUID is meaningless
   to Dash, so the mapping is always given explicitly.
4. Optionally set the source's expected interval so Dash flags the bridge as LATE when the
   scanner stops reporting.

## 2. Usage

Run from the repository root with the project interpreter.

```bash
# Inspect what would be sent (no network, no token needed)
.venv/bin/python scripts/push_to_dash.py --scan-id <scan uuid> --dash-asset ast_123 --project prj_456 --dry-run

# Push
export NOOSPIRE_DASH_TOKEN='nst_…'      # env only; never pass it on the command line
.venv/bin/python scripts/push_to_dash.py --scan-id <scan uuid> \
    --dash-url https://noospire-dash-staging.<subdomain>.workers.dev \
    --dash-asset ast_123 --project prj_456
```

Options: `--include-closed` also sends FALSE_POSITIVE / ACCEPTED_RISK / RESOLVED findings;
`--timeout` (seconds, default 30). Exit codes: `0` accepted, replayed or dry run; `1` Dash
refused the push or was unreachable; `2` usage/input error (bad scan id, scan not found,
missing token or URL).

Database: `DATABASE_URL` if set, otherwise the app setting (`SENTINEL_DATABASE_URL`, default
`sqlite+aiosqlite:///./noospire.db`). SQLite is opened **read-only** (`mode=ro`); the CLI only
SELECTs the scan, its asset and that scan's findings.

From Python:

```python
from backend.app.integrations.dash_push import build_document, idempotency_key, push
doc = build_document(asset, findings, scan, "ast_123", "prj_456")
result = push("https://dash.example", token, doc, idempotency_key(scan))
result.outcome   # "accepted" (202) or "replayed" (200); result.counts → new/updated/unchanged/skipped
```

## 3. Idempotency

- `Idempotency-Key = noospire-scan-<scan.id>`: one scan maps to exactly one Dash import.
- The document is deterministic: `generated_at` comes from the scan (`completed_at`, else
  `started_at`/`created_at`), findings are de-duplicated by fingerprint and sorted, and JSON
  is serialised canonically. Re-running the push for the same scan is therefore a
  byte-identical body → **200 replay** of the original import, nothing re-processed.
- **409** means the same scan now produces a different document (findings were re-triaged
  or edited after the first push). Dash keeps the first import; findings already live in
  Dash are updated by the next scan's push. Do not invent new keys to force it through.
- Dash never closes a finding because it is absent from an import, so filtering closed
  findings out does not resolve anything in Dash; Dash-side status/assignee/due dates are
  never touched by a re-push.

## 4. Mapping (`NormalizedFinding` → `findings[]`)

| Dash field | Scanner source | Notes |
| --- | --- | --- |
| `id` | `fingerprint` | Dash uses it as the fingerprint → stable across scans |
| `rule_id` | `scanner_rule_id` | ≤256 chars |
| `title` | `title` | redacted, ≤500 |
| `severity` | `severity` | case-insensitive; aliases CRIT→CRITICAL, IMPORTANT→HIGH, MODERATE/MED/WARNING→MEDIUM, MINOR→LOW, INFORMATIONAL/NOTE/NONE/UNKNOWN/unrecognised→INFO |
| `location` | `target_location` | redacted (e.g. `?token=` values), ≤2000 |
| `cve` | `cve_id` | only when it matches `CVE-YYYY-NNNN+`, upper-cased |
| `cvss` | `cvss_score` | clamped to 0–10, 1 decimal |
| `kev` / `intel_source` | `is_kev` | `intel_source = "CISA KEV"` when KEV; `intel_updated_at` not sent (no source field) |
| `evidence` | allow-listed scalar keys of `evidence` + component/versions/CWE/CVSS vector/EPSS/engine | ≤1500 chars, redacted; see Safety |
| `recommendation` | `remediation` | redacted, ≤8000 |
| document `asset` / `project` | `--dash-asset` / `--project` | explicit; the scanner asset/project ids are not sent |
| document `tool` | `{"name": "noospire-scanner", "version": scan.engine}` | |

Statuses sent by default: everything except FALSE_POSITIVE, ACCEPTED_RISK, RESOLVED (and
legacy NOT_AFFECTED, MUTED). FIXED_PENDING_RETEST is still sent (not yet verified). Only
findings whose `scan_id`/`asset_id` match the scan are included. More than 5000 findings
or a body over 5 MB is refused locally before sending.

## 5. Safety

- **Evidence**: `raw_payload` is never sent. From the `evidence` JSON only scalar values are
  summarised; nested objects are skipped and any key matching body/response/request/raw/
  payload/header/cookie/token/secret/password/auth/session/csrf/jwt/api-key/credential/html/
  content/dump/snippet/sample/data is dropped. Values are capped at 200 chars, then a
  conservative regex redactor (mirrors `worker/lib/redact.ts`, plus URL credentials,
  session ids and long opaque strings) strips JWTs, bearer/basic auth, cookies, `nst_`
  tokens, vendor keys, private keys, `key=value` secrets, emails, phone and card numbers.
  Dash redacts again server-side.
- **Transport**: HTTPS only; `http://` is allowed only for localhost/loopback (local dev).
  URLs with embedded credentials, query strings or fragments are refused. Redirects are
  never followed (the bearer token must not reach another origin).
- **Token**: read from `NOOSPIRE_DASH_TOKEN` only, must look like a Dash source token
  (`nst_<8>_<32+>`) so NOOSPIRE platform credentials can never be forwarded by mistake,
  and is never logged, printed or included in error messages (server error text is
  redacted too).
- **Scope**: the token can only write to its own project; asset lookup outside it → 404.
  The bridge makes no request other than the single POST to the configured Dash URL.
- Results pushed from local synthetic tests are synthetic; label them separately from real
  Empire assessment evidence.

## 6. Error handling

| HTTP | Meaning | CLI exit |
| --- | --- | --- |
| 202 | New import accepted (`counts`) | 0 |
| 200 | Replay of the import created earlier with this key | 0 |
| 401 | Token invalid/revoked or source archived | 1 |
| 403 | Org pending/suspended (`org_inactive`) or not allowed | 1 |
| 404 | Asset/project not within the token's projects | 1 |
| 409 | Same key, different body (scan changed since first push) | 1 |
| 413 | Document too large (5 MB / 5000 findings) | 1 |
| 422 | Document invalid; Dash records the import FAILED and sets source health ERROR | 1 |
| 3xx / 5xx / network | Not followed / server error / unreachable | 1 |

## 7. Tests

```bash
TMPDIR=~/.cache/noos-agents/tmp .venv/bin/python -m pytest tests_bridge -q
```

Unit tests use in-memory synthetic objects, an `httpx.MockTransport` (no network) and a
throw-away SQLite file for the CLI dry run. The optional end-to-end test runs only when
`DASH_E2E_URL` (must be `http://127.0.0.1|localhost`), `DASH_E2E_TOKEN`, `DASH_E2E_ASSET`
(and optionally `DASH_E2E_PROJECT`) are set. To run it against an isolated local Dash:

```bash
cd apps/dash
P=~/.cache/noos-agents/bridge; export TMPDIR=~/.cache/noos-agents/tmp
npx wrangler d1 migrations apply DB --local --env demo --persist-to $P
# seed a synthetic org/project/asset/JSON source and a source_tokens row whose
# secret_hash = sha256(nst_<8>_<40>) with `npx wrangler d1 execute DB --local --env demo --persist-to $P --command "…"`
npx wrangler dev --env demo --local --port 8798 --persist-to $P
```

It pushes three synthetic findings (expects 202, `new = 3`), re-pushes the same scan
(expects 200 replay with the same `import_id`) and then a changed body with the same key
(expects 409).
