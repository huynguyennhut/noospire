# Noospire Admin API (platform control plane) v1

Worker `noospire-admin` (config `wrangler.admin.jsonc`, entry `worker/admin/index.ts`), same D1/R2
as the tenant app. Auth: cookie `na_session` (HttpOnly, SameSite=Strict, 4 h) in `admin_sessions`,
CSRF header `x-csrf-token` = cookie `na_csrf`. Only users present in `platform_admins` can sign in.
Roles: SUPERADMIN (all), SUPPORT (read-only: every GET). Errors/pagination as in API.md.

**Data minimization:** the admin plane sees tenant metadata and counts, never finding evidence,
recommendations, report files, tokens or member passwords. No impersonation.
Every mutation writes `platform_audit` (redacted meta, reason included).

## Auth — owner: admin-api
- `POST /api/auth/login` `{email,password}` → `{ admin:{id,email,name,role}, csrf }`; non-admins get the
  same 401 as a wrong password. Rate limit 5 failures / 15 min per email hash → 429 (platform_audit admin.login_failed, object_id = sha256(email)).
- `POST /api/auth/logout` · `GET /api/auth/me`

## Overview — `GET /api/admin/overview`
`{ orgs:{total, by_status:{PENDING,ACTIVE,SUSPENDED,REJECTED}}, users:{total, disabled}, assets_total,
   findings_open_by_severity, imports:{last_24h:{succeeded,failed}, last_7d:{succeeded,failed}},
   sources:{never, error, stale, fresh}, reports_last_7d, pending_queue:[{id,name,created_at,profile}] (oldest first, ≤ 20),
   jobs:{last_run_at, ok, summary} , generated_at }`

## Organizations — `/api/admin/orgs`
- `GET /?status&q&plan&page&size` → `[{id,name,slug,industry,status,plan,is_demo,created_at,reviewed_at,
   members, projects, assets, open_findings, last_import_at, sources_error}]`
- `GET /:id` → org row (incl. profile, limits merged with defaults, status_reason, reviewed_by{name}) +
  `members:[{user_id,name,email,role,created_at,disabled}]`, `projects:[{id,name,key,assets}]`,
  `usage:{assets,members,projects,reports_today,imports_7d}` vs `limits`,
  `sources:[{id,name,kind,health,last_success_at,last_error_at}]`, `recent_imports:[{id,source,status,count_new,count_updated,received_at}]` (≤ 20),
  `audit_tail` (tenant audit_log ≤ 30, action/actor_label/at/object only), `platform_audit` for this org.
- `POST /:id/approve` `{note?}` (PENDING|REJECTED → ACTIVE) · `POST /:id/reject` `{reason ≥ 5}` (PENDING → REJECTED)
  `POST /:id/suspend` `{reason ≥ 5}` (ACTIVE → SUSPENDED; also revokes nothing — read-only via gate) ·
  `POST /:id/reactivate` `{note?}` (SUSPENDED → ACTIVE). Invalid transition → 409. Sets reviewed_by/at, status_reason.
- `PATCH /:id/plan` `{plan: FREE|STANDARD|ENTERPRISE, limits?: partial OrgLimits (positive ints, sane caps)}`

## Users — `/api/admin/users`
- `GET /?q&disabled&page` → `[{id,name,email,created_at,disabled_at,orgs:[{id,name,role}], is_platform_admin, last_seen_at}]`
- `POST /:id/disable` `{reason}` (also deletes their tenant + admin sessions; cannot disable self or the last SUPERADMIN)
- `POST /:id/enable` · `POST /:id/revoke-sessions`
- `GET /admins` · `POST /admins` `{email, role}` (existing user) · `DELETE /admins/:userId` (not the last SUPERADMIN, not self)

## Audit — `GET /api/admin/audit?action&org_id&admin&from&to&page` → platform_audit entries

## System — `GET /api/admin/system`
`{ env, jobs:[last 20 job_runs], d1:{tables row counts for main tables}, failing_imports:[last 20 FAILED imports across orgs: org, source, error(redacted), at],
   late_sources:[org, source, last_success_at, expected_interval_hours] }`

## Tenant-side contract changes (owner: tenant agent, app `noospire-dash`)
- `POST /api/auth/signup` (public, only when env `ALLOW_SIGNUP=true`) `{org_name, industry?, name, email, password(≥12), profile:{contact_name?, contact_phone?, website?, company_size?, use_case?}}`
  → creates user + org (status PENDING) + OWNER membership + default project, starts a session → `{ user, csrf, org_id }`. Email already exists → 409 `account_exists`. Rate limited per IP-hash.
- Org lifecycle gate is in `lib/auth.ts requireOrg` (seam): PENDING/REJECTED → 403 `org_pending`/`org_rejected` except `GET /me`; SUSPENDED → writes 403 `org_suspended`; ingestion tokens of non-ACTIVE orgs → 403 `org_inactive`. `GET /me` must include `status`, `status_reason`, `plan`, `limits`, `usage`.
- Quotas (`c.get('org').limits`): asset create/CSV import (max_assets, 422 code `quota_assets`), invites (max_members incl. pending invites, `quota_members`), projects (`quota_projects`), ingestion body (max_import_mb, 413), report export per UTC day (`quota_reports`, 429).
- `POST /api/orgs` (create additional org) also starts PENDING unless the creator is a platform admin.
- `job_runs`: the cron writes one row per run (job `scheduled`, summary).
