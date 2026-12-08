# Noospire Dash — run locally

Everything below runs on your machine against the **local demo environment**
(`wrangler … --env demo --local`: miniflare D1 + R2 under `.wrangler/state`). Nothing
here touches Cloudflare. All data is synthetic.

Two Workers share one D1 + R2:
- **`noospire-dash`** (tenant app, `wrangler.jsonc`, `worker/index.ts`, SPA `web/`) — port 8787.
- **`noospire-admin`** (platform control plane, `wrangler.admin.jsonc`, `worker/admin/index.ts`,
  SPA `admin-web/`) — port 8797. Only users listed in `platform_admins` can sign in; separate
  cookie (`na_session`) and session table, so tenant and admin sessions never cross.

## Prerequisites
- Node.js 20+ (tested with Node 26) and npm.
- Run every command from `apps/dash/`.

## 1. Install
```bash
cd apps/dash
npm ci            # or: npm install
cp .dev.vars.example .dev.vars   # optional; the demo env already sets these vars
```

## 2. Migrate the local D1
```bash
npm run db:migrate:local    # wrangler d1 migrations apply DB --local --env demo
```

## 3. Seed demo data (demo env only)
```bash
npm run db:seed:demo
# = node scripts/seed-demo.mjs > .wrangler/seed-demo.sql
#   && wrangler d1 execute DB --local --env demo --file .wrangler/seed-demo.sql
```
The seed is **idempotent**: it deletes and re-inserts only the four demo organizations
(`is_demo = 1`, ids `org_demo_empire`, `org_demo_minhan`, `org_demo_pending`,
`org_demo_suspended`), their platform-audit rows, and the users on the demo domains
`empire-demo.test`, `minhan-demo.test`, `phuongnam-demo.test`, `hoaian-demo.test`,
`noospire-demo.test` (incl. their tenant and admin sessions and platform roles). It refuses to run when the target env is not `demo`
(`--env <name>` flag or `NOOSPIRE_ENV` / `CLOUDFLARE_ENV` / `WRANGLER_ENV`). Never run it
against staging or production — those start with `scripts/bootstrap-owner.mjs` (see DEPLOY.md).

### Demo organizations
| Org | Content |
| --- | --- |
| **Học viện Empire (demo)** — education | Projects LMS + Cổng thông tin; assets: web portal (`https://portal.empire-demo.test`, public course folder `/hoc-lieu/public/`), LMS API, mobile app, backend repository. Sources: CI SARIF (fresh), partner JSON (**never sent data**), nightly DAST (**last import FAILED → ERROR**), SCA SARIF (**overdue**: expected every 24 h, last success 3 days ago). Findings across all severities incl. Log4Shell (CVE-2021-44228, CISA KEV), an overdue HIGH, a directory-listing finding under `/hoc-lieu/public/` for the exception flow, an expired exception with its finding in the review queue, one RESOLVED with full history. |
| **Cửa hàng Minh An (demo)** — retail | Project Bán hàng trực tuyến; assets: sales portal, orders API, code repository; CI SARIF + manual sources; IDOR, committed API key, jQuery CVE-2020-11023 (KEV), missing HSTS. |
| **Công ty Phương Nam (demo)** — `PENDING` | A self-serve signup waiting for approval: signup profile (contact, website, size, use case), default project only. Its owner sees the "chờ duyệt" screen; every tenant call except `GET /me` → 403 `org_pending`. Approve/reject it in the admin app. |
| **Nhà sách Hoài An (demo)** — `SUSPENDED` | Plan FREE, one project/asset/manual source, suspended by the demo superadmin with a reason (in `platform_audit`). Read-only for its members: writes → 403 `org_suspended`, ingestion tokens → 403 `org_inactive`. |

Empire and Minh An are `ACTIVE` (plan STANDARD).

### Demo accounts (DEMO ONLY)
Shared demo password: **`NoospireDemo!2026`** (printed to stderr by the seed; override with
`DEMO_PASSWORD=… npm run db:seed:demo`). It exists only in the local demo database and must
never be used anywhere else.

| Email | Role |
| --- | --- |
| owner@empire-demo.test | OWNER |
| admin@empire-demo.test | ADMIN |
| analyst@empire-demo.test | ANALYST |
| engineer@empire-demo.test | ENGINEER (all projects) |
| engineer.lms@empire-demo.test | ENGINEER restricted to project LMS (`project_ids`) |
| auditor@empire-demo.test | AUDITOR |
| owner@ / admin@ / analyst@ / engineer@ / auditor@minhan-demo.test | same roles in Minh An |
| owner@phuongnam-demo.test | OWNER of the PENDING org |
| owner@hoaian-demo.test, analyst@hoaian-demo.test | OWNER / ANALYST of the SUSPENDED org |
| **admin@noospire-demo.test** | **Platform SUPERADMIN** — admin app only (no tenant membership) |
| support@noospire-demo.test | Platform SUPPORT (read-only) — admin app only |

## 4. Develop
```bash
npm run build      # builds the SPA into web/dist (served by the Worker's ASSETS binding)
npm run dev        # wrangler dev --env demo  → http://localhost:8787
npm run dev:web    # optional: Vite dev server for the SPA (hot reload)
curl -s localhost:8787/api/health   # {"ok":true,"env":"demo"}
```
The cron (`*/15 * * * *`: source lateness, exception expiry, digests, retention) can be
triggered locally while `npm run dev` runs:
`curl -X POST "localhost:8787/cdn-cgi/local/explorer/api/local/scheduled?worker=noospire-dash-demo" -H "content-type: application/json" -d '{"cron":"*/15 * * * *"}'` (`GET /__scheduled` is swallowed by the assets layer).

### Admin app (platform control plane)
```bash
npm run build:admin   # vite build --config admin-web/vite.config.ts → admin-web/dist
npm run dev:admin     # wrangler dev -c wrangler.admin.jsonc --env demo --port 8797 → http://localhost:8797
npx vite --config admin-web/vite.config.ts   # optional: admin SPA dev server :5174, proxies /api → 127.0.0.1:8797
curl -s localhost:8797/api/health   # {"ok":true,"plane":"admin","env":"demo"}
```
Run it next to `npm run dev`; both demo configs point at the same local D1
(`noospire-dash-demo`) and R2 under `.wrangler/state`, so `npm run db:migrate:local` (which
includes `0003_platform.sql`) covers both. Sign in with `admin@noospire-demo.test` (or
`support@…` for the read-only view). Tenant cookies are rejected by the admin API and admin
cookies by the tenant API (401) — use two browser profiles or the two ports.

Self-serve signup (`POST /api/auth/signup`) is on in the demo env (`ALLOW_SIGNUP=true` in
`wrangler.jsonc`); new orgs start `PENDING` and appear in the admin overview's pending queue.

### Platform admin without the demo seed
`scripts/bootstrap-platform-admin.mjs` creates (or promotes an existing user to) a
SUPERADMIN. It prints SQL; the password comes from `NOOSPIRE_ADMIN_PASSWORD` (≥ 14 chars),
never from argv:
```bash
read -rs NOOSPIRE_ADMIN_PASSWORD && export NOOSPIRE_ADMIN_PASSWORD
node scripts/bootstrap-platform-admin.mjs --email ops@example.test --name "Platform Ops" > .wrangler/platform-admin.sql
unset NOOSPIRE_ADMIN_PASSWORD
npx wrangler d1 execute DB --local --env demo --file .wrangler/platform-admin.sql
rm .wrangler/platform-admin.sql      # contains a password hash
```

## 5. Test
```bash
npx vitest run           # or: npm test
npx vitest run test/tenancy.test.ts -t "auditor"   # one test
npx tsc -p tsconfig.json --noEmit                  # typecheck (worker, web, tests)
```
Tests run inside workerd via `@cloudflare/vitest-pool-workers` (`vitest.config.ts`) with the
demo env bindings on a miniflare D1/R2 separate from `.wrangler/state`; `test/setup.ts` applies
`migrations/*.sql`, and the acceptance suite applies the same demo seed the script produces.
The pool runs the tenant Worker as `SELF`; the admin Worker is called in-process through its
exported Hono app (`test/helpers-admin.ts` → `app.fetch(request, env, ctx)`) on the same
bindings, i.e. the same shared D1/R2 as in production. `vitest.config.ts` also binds
`ALLOW_SIGNUP=true` for the signup tests.
No network access. Note: the bundled workerd only supports compatibility dates up to
2026-08-22, so the test config overrides `compatibility_date` (wrangler.jsonc keeps 2026-11-01).
If workerd fails at startup with `SQLITE_IOERR_SHMSIZE` / `SQLITE_IOERR_WRITE` (seen when the user's
disk quota on `/tmp` is exhausted — EDQUOT), point miniflare's temp files at the disk:
`mkdir -p .wrangler/vitest-tmp && TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run`.
See `docs/ACCEPTANCE.md` for the flow → test mapping and the latest results.

## 6. Reset local data
```bash
rm -rf .wrangler/state && npm run db:migrate:local && npm run db:seed:demo
```
