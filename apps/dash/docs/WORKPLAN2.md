# Round 2 — admin plane, tenant lifecycle, gaps, scanner bridge

(Superseded 2026-12-11: see DEPLOY.md.) Deploy target decided by the owner (2026-12-08): the logged-in Cloudflare account's workers.dev
subdomain is `noosguard` and it already runs NoosGuard workers named `dash` and `admin`.
Noospire deploys as **`noospire-dash`** and **`noospire-admin`** (→ `*.noosguard.workers.dev`),
staging first. Never use the names `dash`/`admin` on that account.

Seam added by the integrator: `migrations/0003_platform.sql`, org gate + limits in
`worker/lib/auth.ts`/`types.ts`, `worker/admin/{index,lib}.ts`, `wrangler.admin.jsonc`,
`docs/ADMIN_API.md`. Rules from `WORKPLAN.md` still apply (tenant filters, redaction, audit,
no commits, no deploys, synthetic data, additive-only seam changes, no edits to others' files).

| Agent | Owns |
| --- | --- |
| admin-api | `worker/admin/routes/**`, `scripts/bootstrap-platform-admin.mjs` |
| admin-web | `admin-web/**` (index.html, vite.config.ts with root admin-web → admin-web/dist, dev proxy /api → 127.0.0.1:8797, src/**, public/**) |
| tenant | dash backend + web changes for signup, lifecycle screens, quotas, job_runs and the round-1 gaps: `worker/routes/{auth,orgs,members,projects,assets,exceptions,sources,reports,imports}.ts`, `worker/routes/jobs.ts`, `web/src/**` |
| bridge | `backend/app/integrations/dash_push.py`, `scripts/push_to_dash.py` (repo root), `docs/DASH_BRIDGE.md` in apps/dash/docs, tests under `tests_bridge/` (repo root) |
| qa2 | `test/admin.test.ts`, `test/lifecycle.test.ts`, `test/helpers-admin.ts`, `vitest.config.ts` (add the admin worker), `scripts/seed-demo.mjs` (add a platform admin + one PENDING and one SUSPENDED synthetic org), `docs/{RUN_LOCAL,DEPLOY,ACCEPTANCE}.md` |

Acceptance for round 2:
1. Platform admin signs in at the admin app; a tenant session cookie gets 401 there, and an admin
   cookie gets 401 on the tenant API. SUPPORT cannot mutate (403).
2. A new business signs up on dash → sees "chờ duyệt"; all tenant writes 403 `org_pending`;
   admin approves → the owner can create a project/asset. Reject shows the reason.
3. Suspend → tenant is read-only and its ingestion tokens get 403; reactivate restores.
4. Quotas: exceeding max_assets/members/projects/report-per-day is refused with the codes in ADMIN_API.md.
5. Admin org detail shows usage vs limits, sources health and recent imports, but no evidence text.
6. Disabling a user kills their sessions immediately (tenant + admin).
7. Bridge: the Python scanner platform can push its findings for one asset into a dash source
   token as `noospire.findings/v1`, idempotently (same scan → same Idempotency-Key).
