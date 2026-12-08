# Noospire Dash API contract (v1)

Base: same origin, JSON. Errors: `{ "error": { "code", "message", "details?" } }` with
401 unauthenticated · 403 forbidden/csrf · 404 not_found (also for other tenants' objects) ·
409 conflict · 413 too_large · 422 validation (zod issues in `details`).

Session auth: cookie `nd_session` (HttpOnly). Unsafe methods need header `x-csrf-token` =
cookie `nd_csrf`. Tenant = `:orgId` in the path, checked against membership on every request.
List endpoints: `?page=1&size=25` → `{ items, page, size, total }` (size ≤ 100).
Times: ISO-8601 UTC strings. Ids: prefixed strings (`org_`, `prj_`, `ast_`, `fnd_`, …).

## Auth — owner: core
- `POST /api/auth/login` `{email,password}` → `{ user, csrf }` (sets cookies). Rate-limit: 10 failures / 15 min per email → 429.
- `POST /api/auth/logout` → 204
- `GET /api/auth/me` → `{ user:{id,email,name,locale}, orgs:[{id,name,slug,role,is_demo}] }`
- `POST /api/auth/invites/accept` `{token, name, password}` → `{ user, csrf, org_id }` (new user) — or with a session, joins existing user.

## Organizations — owner: core
- `GET /api/orgs` → `[{id,name,slug,role,industry,is_demo}]`
- `POST /api/orgs` `{name, industry?}` → org (creator = OWNER, default project "Chung"/key `default`)
- `GET /api/orgs/:orgId/me` → `{ org:{id,name,slug,industry,retention_days,data_steward:{id,name}|null,settings}, role, project_ids|null, permissions:[Action] }`
- `PATCH /api/orgs/:orgId/me/settings` (org.manage) `{name?, industry?, retention_days? (30..3650), data_steward_user_id?, settings?}`

## Members & invites — owner: core
- `GET /members` (member.read) → `[{user_id,name,email,role,project_ids,created_at}]`
- `POST /members/invites` (member.manage) `{email, role, project_ids|null}` → `{ invite:{id,email,role,expires_at}, accept_url }` (token only in accept_url, shown once)
- `GET /members/invites` → pending invites (no tokens)
- `PATCH /members/:userId` (member.manage) `{role?, project_ids?}` — cannot demote/remove the last OWNER; ADMIN cannot grant OWNER.
- `DELETE /members/:userId` (member.manage)

## Projects & asset groups — owner: core
- `GET /projects` → projects visible to member · `POST /projects` (project.manage) `{name,key,description?}` · `PATCH /projects/:id`
- `GET /projects/groups` · `POST /projects/groups` (asset.write) `{name}` — org-defined asset group names

## Assets — owner: core
- `GET /assets?q&project_id&type&environment&criticality&exposure&tag&group_id&page&size` → items with `open_counts:{CRITICAL..INFO}`
- `POST /assets` (asset.write) `{project_id,name,type,identifier,environment,owner?,criticality,exposure,tags[],group_id?}`
- `GET /assets/:id` → asset + `open_findings[]` (top 50) + `imports[]` (last 20 touching it) + `exceptions[]` (ACTIVE)
- `PATCH /assets/:id` (asset.write) · `POST /assets/:id/archive`
- `POST /assets/import` (asset.write) `text/csv` body ≤ 1 MB, header row:
  `project_key,name,type,identifier,environment,owner,criticality,exposure,tags` (tags `;`-separated)
  → `{ created, updated, errors:[{row, message}] }` (upsert by project+identifier; all-or-nothing per row)

## Findings — owner: core (manual create lives in imports, owner: ingest)
- `GET /findings?status=open|closed|<STATUS>&severity&project_id&asset_id&assignee=me|<userId>|none&overdue=1&needs_review=1&q&sort=priority|due|severity|last_seen&page&size`
  Engineers only see findings in their projects. Items include `priority:{score, reasons:[string]}`.
- `GET /findings/:id` → finding + `asset{id,name,type,criticality,exposure}` + `source{id,name,kind}` + `events[]` + `priority` + `exception|null`
- `PATCH /findings/:id` `{status?, assignee_user_id?|null, due_at?|null, note?}`
  Transition rules:
  - ANALYST/ADMIN/OWNER (finding.write): any status; FALSE_POSITIVE/RISK_ACCEPTED need `note` ≥ 8 chars; RESOLVED only from PENDING_VERIFICATION (finding.verify).
  - ENGINEER (finding.work): only on findings in their projects; may set IN_PROGRESS or PENDING_VERIFICATION, and assign to self; cannot set due/RESOLVED/FALSE_POSITIVE/RISK_ACCEPTED.
  Every change writes a finding_event and an audit entry.
- Priority score (lib/priority.ts): severity weight × asset criticality weight × exposure factor + KEV bonus + overdue bonus; `reasons` explain each term in Vietnamese-ready keys, e.g. `["sev:CRITICAL","kev","exposure:INTERNET","criticality:HIGH","overdue:3d"]`.

## Exceptions — owner: core
- `GET /exceptions?status&asset_id` · `GET /exceptions/review-queue` → findings with `needs_review=1`
- `POST /exceptions` (exception.manage) `{asset_id, scope_type:FINDING|RULE|PATH_PREFIX, scope_value, reason(≥10), approver_user_id, expires_at(future, ≤ 1 year)}`
  Covered OPEN findings on that asset only → status RISK_ACCEPTED (event EXCEPTION). Other assets untouched.
- `PATCH /exceptions/:id` `{reason?, expires_at?}` · `POST /exceptions/:id/revoke` → covered findings back to CONFIRMED + needs_review=1
- Expiry (cron): status EXPIRED, covered findings → needs_review=1, review_reason="exception_expired", status CONFIRMED.

## Sources, tokens, imports — owner: ingest
- `GET /sources` → `[{id,name,kind,project_id,expected_interval_hours,health:NEVER|OK|LATE|ERROR,last_success_at,last_error_at,last_error,tokens:[{id,prefix,project_ids,created_at,last_used_at,revoked_at}]}]`
- `POST /sources` (source.manage) `{name, kind, project_id?, expected_interval_hours?}` · `PATCH /sources/:id`
- `POST /sources/:id/tokens` (source.manage) `{project_ids:[…]}` → `{ token, prefix }` (token shown once)
- `POST /sources/:id/tokens/:tokenId/rotate` → new `{token,prefix}`; old revoked, `replaced_by` set
- `POST /sources/:id/tokens/:tokenId/revoke`
- `GET /imports?source_id&status&page` → import history · `GET /imports/:id`
- `POST /imports/sarif?source_id&asset_id` (ingest.write, session) body SARIF 2.1.0 ≤ 5 MB, header `Idempotency-Key` required
- `POST /imports/json?source_id` (ingest.write) body per schema below, `Idempotency-Key` required
- `POST /imports/manual` (finding.write) `{source_id?, asset_id, title, severity, rule_id?, location?, cve?, evidence?, recommendation?, assignee_user_id?, due_at?}` → finding (uses/creates the org's MANUAL source)

## Ingestion API for CI/CD — owner: ingest (token auth `Authorization: Bearer nst_<prefix>_<secret>`)
- `GET /api/ingest/v1/schema` → JSON Schema of the findings document (public)
- `POST /api/ingest/v1/sarif?asset=<asset id or identifier>` SARIF 2.1.0
- `POST /api/ingest/v1/findings` JSON document:
  ```json
  { "schema": "noospire.findings/v1", "asset": "ast_… or identifier", "project": "prj_… or key (optional)",
    "generated_at": "ISO", "tool": {"name": "…", "version": "…"},
    "findings": [ { "id": "tool-stable-id (optional)", "rule_id": "…", "title": "…", "severity": "CRITICAL|HIGH|MEDIUM|LOW|INFO",
                    "location": "…", "cve": "CVE-…", "cvss": 9.8, "kev": true, "intel_source": "CISA KEV",
                    "intel_updated_at": "ISO", "evidence": "…", "recommendation": "…" } ] }
  ```
  Both require `Idempotency-Key`. Token may only write to its `project_ids`; asset must belong to them (else 404).
  Response 202 `{ import_id, status, counts:{new,updated,unchanged,skipped} }`; replay of the same key → 200 with the original import (no re-processing). Same key + different body hash → 409.

### Ingestion rules (must hold)
- Fingerprint = sha256(rule_id|normalized location|title) unless the document supplies `id`; uniqueness (org, source, asset, fingerprint).
- Seen again → update `last_seen_at`, `last_import_id`, severity/intel/evidence if changed (event SEEN_AGAIN); NEVER touch status, assignee, due_at or history. RESOLVED/FALSE_POSITIVE stay closed (a RESOLVED one seen again → event SEEN_AGAIN + needs_review=1, review_reason="reappeared").
- Absence from an import never closes anything.
- New finding covered by an ACTIVE exception → status RISK_ACCEPTED + EXCEPTION event.
- Evidence/recommendation redacted (lib/redact.ts) before storage. Bodies never stored raw.
- A failed parse/validation records import status FAILED with a redacted error, sets source health ERROR, and returns 422.
- Success sets source `last_success_at`, health OK. Due date defaults from org `default_due_days` by severity.

## Overview — owner: reports
- `GET /overview?project_id&environment&from&to` →
  `{ assets:{total, by_type, by_environment}, findings:{open_by_severity, overdue, needs_review}, trend:[{day, new, resolved}],
     sources:[{id,name,kind,health,last_success_at,last_error_at,expected_interval_hours,state:"never"|"fresh"|"stale"|"error"}],
     coverage:{ assets_without_data, assets_total }, generated_at }`

## Reports — owner: reports
- `POST /reports` (report.export) `{kind:EXECUTIVE|TECHNICAL, format:PDF|CSV, filters:{project_id?,environment?,from?,to?,severity?}}` → `{ id, kind, format, bytes, created_at }`
  Stored at R2 `orgs/<orgId>/reports/<id>.<pdf|csv>`; content includes org name, filters, exported_at, data freshness per source, and "not assessed" scope (assets with no data / sources never reporting). Evidence redacted.
- `GET /reports` → list · `GET /reports/:id/download` → re-checks membership + report.export (or report.read for creator) at download time, streams from R2 with `Content-Disposition: attachment`. Other org → 404.

## Audit — owner: core
- `GET /audit?action&actor&object_type&from&to&page` (audit.read) → entries (meta already redacted).
