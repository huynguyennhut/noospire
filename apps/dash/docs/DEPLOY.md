# Noospire Dash + Admin — deploy (staging, then production)

> **Production deploys require the owner's explicit approval** for that specific release,
> with the Cloudflare account and environment confirmed. Agents prepare changes and these
> steps; they do not run `wrangler deploy`, remote migrations or DNS/account changes.

## Current deployment (2026-12-11)

| App | Config | Worker | URL |
| --- | --- | --- | --- |
| Tenant app | `wrangler.proxy-dash.jsonc` | `dash` | https://dash.noospire.workers.dev |
| Admin plane | `wrangler.proxy-admin.jsonc` | `admin` | https://admin.noospire.workers.dev |

These run in NoosPire's own Cloudflare account (subdomain `noospire`), pinned by `account_id` in both configs. The API and
data are on the owner's machine: see [APP_HOST.md](APP_HOST.md). Deploy with `npm run deploy:production` and
`npm run deploy:admin:production`; each Worker needs the secret `ORIGIN_KEY` (same value as in `~/.config/noospire/app.env`).

**Never remove `account_id`.** The NoosGuard account (subdomain `noosguard`) has its own Workers named `dash` and `admin`,
and a deploy there would overwrite them. Passkeys are bound to the host name, so ones made on the old host do not work here.

The scanner runner calls the dash address. To recreate it, from the repository root:
`NOOSPIRE_CONTROL_URL=https://dash.noospire.workers.dev docker compose -f runner/docker-compose.yml up -d --no-build --no-deps runner`

The old addresses (`noospire-dash` and `noospire-admin` in the NoosGuard account) redirect here with a 308, from
`wrangler.redirect-dash.jsonc` and `wrangler.redirect-admin.jsonc`. To change them, log wrangler in to the NoosGuard account.
Before the redirect they ran versions `b1acca3b-60ee-4637-be6e-64b609da8b2e` (dash) and `be3c23a9-2325-4b6e-b823-977a30af70c8` (admin).

Everything below is history from when NoosPire shared the NoosGuard account. Its addresses, names and steps are out of date.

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

## One environment (2026-12-10)
Staging is merged away: `noospire-dash` + `noospire-admin` with D1 **`noospire-dash-prod`** are the only deployment.
Ignore the staging steps below; they are history. Test locally (`npm run dev`, vitest) before deploying.

The config briefly bound production to `noospire-dash-staging` (2026-12-10 04:41 UTC), which hid the real data. Do not
point production at that database again. Release of the rewritten bot, in order:
1. `wrangler d1 export` both databases to `.wrangler/backups/`.
2. `wrangler d1 migrations apply DB --remote --env production` (0020, indexes only).
3. `DATA_KEY_SHARED`: the same new random 32-byte base64 secret on both Workers (`wrangler secret put`).
4. `npm run deploy:production`, `npm run deploy:admin:production`.
   Released 2026-12-10 with 0020–0022; the bot now runs on the owner's machine, see BOT_HOST.md.
5. Admin → Bot → set up (or wait ≤ 15 min): the webhook moves to production by itself.
6. Remove the staging Workers once production is confirmed; keep the staging D1 until its export is verified.

Rollback: `wrangler rollback` per Worker. Code older than this release needs `TELEGRAM_WEBHOOK_SECRET` as the webhook
secret, so re-run `setWebhook` with that value after rolling back.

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

### 2026-12-09 — S5–S7 + Telegram bot to production
- Production D1 backed up (`.wrangler/backups/prod-before-0010-*.sql`, local, gitignored), then migrations 0010–0013 applied.
- `noospire-dash` + `noospire-admin` deployed (staging first; staging smoke 32/32).
- Secrets: tenant has `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `DATA_KEY`.
  The **admin** Worker also needs `TELEGRAM_BOT_TOKEN` (admin "bind chat" test-send); added to staging + production.
- @noospirebot webhook → `https://noospire-dash.noosguard.workers.dev/api/integrations/telegram/webhook` with
  `secret_token` (allowed_updates: message, callback_query). Staging shares the bot, so it has no webhook.
- Empire chat bound to the Empire org owner via `POST /api/admin/notifications/orgs/:id/telegram` (user binding +
  personal channel, min severity MEDIUM).
- Rollback: redeploy the previous Worker version (`wrangler rollback --env production`); migrations 0010–0013 are additive.

## 2026-12-09 — 0014: unified sign-in, bot access keys, bot news/engines, pentest-format technical report

- Staging: migration 0014 applied, both Workers deployed, `scripts/smoke-staging.py` 32/32.
- Production: D1 backed up to `.wrangler/backups/prod-before-0014-20261209-0505.sql` (local, gitignored), 0014 applied,
  `npm run deploy:production` and `npm run deploy:admin:production`.
- Account unification (owner request): the existing SUPERADMIN user (which holds the enrolled admin TOTP; the secret is
  AAD-bound to the user id, so the user was kept) was renamed to the owner's email with a new password, given OWNER in the
  Empire org, and the Empire Telegram chat + personal channel were rebound to it. The former Empire owner user was
  disabled (not deleted) and all sessions of both users revoked. Credentials live only in `~/.config/noospire/production-admin.txt`.
- Empire bot key issued from the admin plane and activated from the dash (key never stored in plaintext); bot command
  menu registered via `POST /api/admin/bot/telegram/setup` (14 commands, VI + EN).
- Rollback: redeploy the previous Worker versions (`wrangler rollback`), restore the backup above for data. 0014 only adds
  tables (`sso_handoffs`, `org_bot_access`, `tg_ephemeral`); note that with the new code an org without an ACTIVE
  `org_bot_access` row only gets the free bot commands (start/help/link/unlink/org/lang).

## 2026-12-09 — 0015/0016: scan-all, auto-scan, news auto-check, bot key in Telegram, vulnerability report, bot fleet

- Staging: 0015 + 0016 applied, both Workers deployed, smoke 32/32. Production: D1 backed up before each migration
  (`.wrangler/backups/prod-before-0015-20261209-0537.sql`, `prod-before-0016-20261209-0544.sql`), migrations applied,
  both Workers deployed.
- Empire configuration (owner request): `max_scans_per_day` 20 → 120 (admin plan/limits, audited), automation
  `QUICK` every 6 h over all verified in-scope assets (14) + security-news auto check; bot command menu re-registered (17).
- 0015 tables: `scan_batches`, `org_automation`. 0016: `tg_updates` (webhook de-duplication, purged after 2 days).
- Rollback: `wrangler rollback` for both Workers; to stop automation without a deploy:
  `UPDATE org_automation SET scan_enabled = 0, news_enabled = 0;` and cancel batches with
  `UPDATE scan_batches SET status='CANCELLED', pending='[]' WHERE status IN ('QUEUED','RUNNING');`.

## 2026-12-09 — 0017: platform operations

- Staging + production: 0017 applied (prod backup `.wrangler/backups/prod-before-0017-20261209-0606.sql`), both Workers
  deployed with `placement.mode = "smart"` (runs next to D1 in APAC). Staging smoke 32/32.
- New: `platform_settings` (AI key / mail provider, secrets AES-GCM with DATA_KEY), `ownership_requests` (manual
  verification → SUPERADMIN approval = ADMIN_ATTESTATION), `bot_broadcasts`, `tg_updates.kind/ms/ok` (bot request log).
- Rollback: `wrangler rollback` per Worker; remove smart placement by deleting the `placement` key and redeploying;
  clear stored settings with `DELETE FROM platform_settings;` (falls back to Worker secrets/vars).

## 2026-12-09 — 0018: multiple bot keys, bot request log, latency, wording

- Prod backup `.wrangler/backups/prod-before-0018-20261209-0637.sql`; 0018 applied on staging + production; both Workers
  deployed; staging smoke 32/32; bot command menu re-registered (wording "doanh nghiệp").
- `bot_keys` replaces `org_bot_access` (rows copied; old table kept, no longer written). Empire's key → `bk_dzvtky64` "Key chính Empire".
- Bot latency: button tokens are written in one D1 batch before the message is sent (`lib/telegram/pending.ts`); the public-DNS
  check for api.telegram.org is cached 5 min per isolate; independent reads run in parallel.
- Webhook: an update whose first attempt never finished is processed again on a Telegram retry after 95 s (0018).
- Rollback: `wrangler rollback`; bot gating reads `bot_keys` only — to roll back code to 0017 the old `org_bot_access` rows are still there.


## 2026-12-09 — 0019: live scan progress and durable report delivery

Owner approval: “Triển khai đi” after review of the implemented scan/report changes.
Deployment used the existing Cloudflare account `e690ba080719b5b1106a4bce49518fc7`,
with the tenant Worker names below; neither NoosGuard Worker (`dash` / `admin`) was
changed. Only the Noospire tenant Worker required a release; the admin Worker was
left at its existing version and its health was verified.

| Environment | Worker version | Migration |
| --- | --- | --- |
| staging | `ac2da7c2-45c0-4516-9899-e028cbf7647c` | `0019_report_delivery.sql` applied |
| production | `c64ca66d-343f-470d-9ffa-dea1623b3ed8` | `0019_report_delivery.sql` applied |

Production URL: https://noospire-dash.noosguard.workers.dev . Existing minute and
15-minute cron triggers were preserved. The Telegram webhook was not reconfigured.
Wrangler 4.171.1 was run with the already installed Node 26.13.1; no dependencies or
lockfiles were upgraded. Static assets were unchanged (Wrangler uploaded no new
asset files). Production Worker startup measured 150 ms during deployment.

Backups: `.wrangler/backups/bot-report-release-20261209T015610Z/` (gitignored,
private directory; SQL files mode 0600). Both SQL exports were restored into an
in-memory SQLite database and returned `PRAGMA quick_check = ok` before migration.
Production export SHA-256:
`ad50e028718c9425f8505385817ed7476f90faaac2ea3f93df6a7b4ccb991972`.
Post-migration D1 `foreign_key_check`: zero errors. Existing counts were preserved:
76 assets, 201 findings, 52 scan runs and 5 reports before the report smoke test.

Verification:
- Staging existing smoke workflow: **32/32 PASS**.
- Staging scoped-report checks: **19/19 PASS**, including an unverified synthetic
  asset, PDF generation/download, exact asset filter persistence, archive and logout.
  The initial run found no active smoke asset; the explicit synthetic fixture
  resolved that fixture gap. No scan passed the ownership gate.
- Production authenticated checks: **16/16 PASS**, including health, anonymous
  rejection, owner login, scoped API reads, real asset-scoped PDF export/download
  (45,386 bytes, valid PDF header), exact asset filter persistence and logout.
  Report ID: `rpt_4tax2iu75ky3ws4i6cc4` (one new stored report).
- Cloudflare deployment listing confirmed the production version above serves
  100% of traffic (deployed at `2026-12-09T01:59:36Z`). The scheduled-job heartbeat
  after deployment completed at `2026-12-09T02:00:56Z` with `ok = 1`.
- A 55-second production tail ending at `2026-12-09T02:04:09Z` observed five
  invocations, including the minute cron: all outcomes `ok`, zero exceptions and
  zero error-level log entries. Only sanitized event counts were saved in the
  private backup directory (`production-tail-summary.json`). This observation
  confirms invocation health, not delivery of a newly queued Telegram report.
- No real scan was started and no synthetic Telegram command/message was sent.
  Automatic Telegram delivery on a new live scan remains distinct from the
  confirmed production HTTP PDF generation and the isolated bot regression tests.

Code rollback (schema remains additive): production prior version
`bc0dfd98-4a21-47bd-92f7-58c3a0164369`; staging prior version
`0ea4b027-e732-424d-9bea-f399d909aef5`. Use `wrangler rollback <version-id> --env
<environment>` from `apps/dash` with the appropriate installed Node runtime. Keep
the new table/column and saved report files; an SQL restore is not required for a
code rollback and must not be performed as a routine rollback step.
