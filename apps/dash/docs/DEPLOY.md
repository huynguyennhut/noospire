# Noospire Dash + Admin — deploy (staging, then production)

> **Production deploys require the owner's explicit approval** for that specific release,
> with the Cloudflare account and environment confirmed. Agents prepare changes and these
> steps; they do not run `wrangler deploy`, remote migrations or DNS/account changes.

## Targets (decided by the owner, 2026-12-08)
The logged-in Cloudflare account's workers.dev subdomain is **`noosguard`**. It already runs
NoosGuard Workers named **`dash`** and **`admin`** — **never deploy Noospire under the names
`dash` or `admin` on this account** (a `wrangler deploy` with those names would overwrite
NoosGuard). Noospire uses:

| App | Config | Worker (production) | URL |
| --- | --- | --- | --- |
| Tenant app | `wrangler.jsonc` | `noospire-dash` | https://noospire-dash.noosguard.workers.dev |
| Admin plane | `wrangler.admin.jsonc` | `noospire-admin` | https://noospire-admin.noosguard.workers.dev |
| Tenant staging | `wrangler.jsonc --env staging` | `noospire-dash-staging` | https://noospire-dash-staging.noosguard.workers.dev |
| Admin staging | `wrangler.admin.jsonc --env staging` | `noospire-admin-staging` | https://noospire-admin-staging.noosguard.workers.dev |

Before every deploy, check the name that will be used:
```bash
grep -n '"name"' wrangler.jsonc wrangler.admin.jsonc   # must be noospire-* only — never "dash" / "admin"
npx wrangler deployments list --env production          # run per config; confirm it is a noospire-* worker
```
Both Workers bind the **same** D1 database and R2 bucket per environment (the admin plane
reads tenant metadata and counts; it never reads finding evidence, report files or tokens).

## 0. Prerequisites (owner, once)
```bash
cd apps/dash && npm ci
npx wrangler login
npx wrangler whoami                    # confirm the intended account (subdomain noosguard)
```
Do **not** change the account's workers.dev subdomain — it is shared with NoosGuard.

## 1. Create D1 databases and put their ids in BOTH configs
```bash
npx wrangler d1 create noospire-dash-staging
npx wrangler d1 create noospire-dash-prod
```
Copy each printed `database_id` into `wrangler.jsonc` **and** `wrangler.admin.jsonc`,
replacing `REPLACE_ME_STAGING_D1_ID` (env.staging) and `REPLACE_ME_PROD_D1_ID`
(env.production). The two configs must point at the same database per environment.

## 2. Create private R2 buckets
```bash
npx wrangler r2 bucket create noospire-dash-staging-reports
npx wrangler r2 bucket create noospire-dash-prod-reports
```
Keep them **private**: no public `r2.dev` URL, no custom domain. Reports are streamed only
by the tenant Worker after a membership + permission check.

## 3. Apply migrations remotely (incl. `0003_platform.sql`)
Migrations live in `migrations/` and are applied once per database (either config works;
use the tenant one):
```bash
npx wrangler d1 migrations list  DB --remote --env staging
npx wrangler d1 migrations apply DB --remote --env staging      # 0001_init, 0002_import_body_hash, 0003_platform
# production — only with owner approval, after a backup:
npx wrangler d1 export noospire-dash-prod --remote --output backup-$(date +%F).sql
npx wrangler d1 migrations apply DB --remote --env production
```
`0003_platform.sql` is additive: it adds org `status` (existing orgs become `ACTIVE`),
`status_reason`, `reviewed_by/at`, `plan`, `limits`, `profile`, and the tables
`platform_admins`, `admin_sessions`, `platform_audit`, `job_runs`. D1 Time Travel is the
second safety net: `npx wrangler d1 time-travel info noospire-dash-prod`.

## 4. Bootstrap accounts (no demo seed in staging/production)
`scripts/seed-demo.mjs` refuses non-demo envs and must never be applied remotely.

**Platform admin** (needed to approve signups) — one-time, idempotent (creates the user or
promotes an existing one to SUPERADMIN; password from env, never argv, ≥ 14 chars):
```bash
read -rs NOOSPIRE_ADMIN_PASSWORD && export NOOSPIRE_ADMIN_PASSWORD
node scripts/bootstrap-platform-admin.mjs --email ops@your-domain.example --name "Platform Ops" > .wrangler/platform-admin.sql
unset NOOSPIRE_ADMIN_PASSWORD
npx wrangler d1 execute DB --remote --env staging -c wrangler.admin.jsonc --file .wrangler/platform-admin.sql
rm .wrangler/platform-admin.sql                         # contains a password hash
```
Further admins: `POST /api/admin/users/admins {email, role}` in the admin app (existing users).

**First tenant owner** (optional — tenants can also self-register when `ALLOW_SIGNUP=true`,
then wait for approval):
```bash
read -rs OWNER_PASSWORD && export OWNER_PASSWORD      # ≥ 12 chars, not echoed
node scripts/bootstrap-owner.mjs --email owner@your-domain.example \
  --name "Tên chủ sở hữu" --org "Tên tổ chức" [--industry education] > .wrangler/bootstrap.sql
unset OWNER_PASSWORD
npx wrangler d1 execute DB --remote --env staging --file .wrangler/bootstrap.sql
rm .wrangler/bootstrap.sql
```
Generate separate SQL files (and passwords) for production.

`ALLOW_SIGNUP` is currently `"true"` in all three envs of `wrangler.jsonc`; set it to
`"false"` before deploying if public self-serve signup is not wanted yet.

## 5. Deploy — staging first
```bash
npm run typecheck && TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run   # must be green
npm run deploy:staging                # = npm run build && wrangler deploy --env staging
npm run deploy:admin:staging          # = npm run build:admin && wrangler deploy -c wrangler.admin.jsonc --env staging
curl -s https://noospire-dash-staging.noosguard.workers.dev/api/health    # {"ok":true,"env":"staging"}
curl -s https://noospire-admin-staging.noosguard.workers.dev/api/health   # {"ok":true,"plane":"admin","env":"staging"}
```
Staging smoke test (manual): sign in to the admin app with the bootstrap admin; sign up a
test business on dash → it shows "chờ duyệt"; approve it in admin → create project/asset;
create a source token and push a SARIF/JSON import; export a PDF + CSV; suspend the org →
dash read-only and the token gets 403 `org_inactive`; reactivate; check that a dash cookie
gets 401 on the admin API; check the cron in Workers logs and `GET /api/admin/system` jobs.

## 6. Deploy — production (ONLY after explicit owner approval)
```bash
grep -n '"name"' wrangler.jsonc wrangler.admin.jsonc   # production names: noospire-dash / noospire-admin
npm run deploy:production             # = npm run build && wrangler deploy --env production
npm run deploy:admin:production       # = npm run build:admin && wrangler deploy -c wrangler.admin.jsonc --env production
curl -s https://noospire-dash.noosguard.workers.dev/api/health     # {"ok":true,"env":"production"}
curl -s https://noospire-admin.noosguard.workers.dev/api/health    # {"ok":true,"plane":"admin","env":"production"}
```
The cron `*/15 * * * *` (source lateness, exception expiry, digests, retention, `job_runs`
heartbeat) is part of the tenant Worker only.

## 7. Rollback
```bash
npx wrangler deployments list --env production                         # tenant
npx wrangler deployments list -c wrangler.admin.jsonc --env production # admin
npx wrangler rollback --env production                                 # previous version (tenant)
npx wrangler rollback -c wrangler.admin.jsonc --env production         # previous version (admin)
npx wrangler rollback <version-id> --env production -m "reason"
```
`wrangler rollback` reverts Worker code and static assets only — **not** D1 schema or data.
Rolling the tenant Worker back to a round-1 build after `0003_platform.sql` is safe for
data (the new columns have defaults) but removes the lifecycle gate and quotas, so roll
back both Workers together or keep round-2 code. Undoing a migration means restoring the
export from step 3 or D1 Time Travel (`npx wrangler d1 time-travel restore noospire-dash-prod
--timestamp <ISO>`) — destructive, owner approval required. An emergency stop for the admin
plane alone: `npx wrangler delete -c wrangler.admin.jsonc --env production` only with owner
approval (check the name first: it must be `noospire-admin`, never `admin`).

## Environment summary
| Env | Tenant Worker | Admin Worker | D1 (shared) | R2 (shared, private) | Demo seed |
| --- | --- | --- | --- | --- | --- |
| demo (local) | `noospire-dash-demo` :8787 | `noospire-admin-demo` :8797 | local miniflare | local | allowed |
| staging | `noospire-dash-staging` | `noospire-admin-staging` | `noospire-dash-staging` | `noospire-dash-staging-reports` | no |
| production | `noospire-dash` | `noospire-admin` | `noospire-dash-prod` | `noospire-dash-prod-reports` | no |

## Current deployment (2026-12-08)

| Env | Tenant app | Admin app | D1 |
| --- | --- | --- | --- |
| staging | https://noospire-dash-staging.noosguard.workers.dev | https://noospire-admin-staging.noosguard.workers.dev | noospire-dash-staging `7b73ebd7-5b47-4eb1-beb5-818190c18e49` |
| production | https://noospire-dash.noosguard.workers.dev | https://noospire-admin.noosguard.workers.dev | noospire-dash-prod `cccf0b55-8d35-45db-bfac-834e2faac188` |

- R2 is **not enabled** on this account, so staging/production have no `REPORTS` binding and
  reports are stored in D1 (`report_blobs`, migration 0004, `worker/lib/report-store.ts`). After
  enabling R2 in the dashboard, create private buckets and add the `r2_buckets` binding back to
  both configs; new reports then go to R2 (old D1-stored reports stay downloadable only while
  the binding is absent — migrate them first if needed).
- Platform admin credentials were generated locally and stored only in
  `~/.config/noospire/{staging,production}-admin.txt` (mode 600). Production has no demo data.
- Staging contains synthetic smoke-test orgs ("Smoke Test Co (synthetic)").
- Rollback: `npx wrangler rollback --env <env>` (and `-c wrangler.admin.jsonc`) to the previous version.

## Round 3 deployment (2026-12-08)
- Migrations 0005–0008 applied to staging and production. 0005 was rewritten to preserve child rows during
  the assets rebuild and was tested on an export of staging first (no row loss, clean foreign_key_check).
- Secrets: `DATA_KEY` set per Worker and environment (4 distinct keys; local copy only in
  `~/.config/noospire/data-keys.env`, mode 600). Losing the admin key makes TOTP secrets unreadable —
  recovery: rotate DATA_KEY + re-enroll via `scripts/bootstrap-platform-admin.mjs` and a D1 update clearing totp columns.
- Vars: DASH_URL / ADMIN_URL / MAIL_PROVIDER=outbox for staging and production. Cron: `*/15 * * * *` + `* * * * *`.
- Platform admin MFA is enrolled for both environments; TOTP secret + recovery codes are in
  `~/.config/noospire/{staging,production}-admin.txt` (mode 600).
- Staging smoke: `scripts/smoke-staging.py` → 32/32 (uses the synthetic tenant in `~/.config/noospire/staging-smoke-tenant.txt`).
- Production checks: health, admin login + MFA gate, OAuth providers disabled (no client ids). No data created.
