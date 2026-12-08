# Noospire Dash MVP — work plan and file ownership

Goal: an end-to-end multi-tenant security risk MVP on Cloudflare Workers + D1 + private R2,
deployable to https://dash.noospire.workers.dev (production deploy only with the owner's
explicit go-ahead and confirmed account/environment). Contract: `docs/API.md`.
Schema: `migrations/0001_init.sql`. Seam (scaffold, shared): `worker/index.ts`, `worker/lib/{types,rbac,auth,util,redact,audit,errors}.ts`.

Why a new app: the existing Python/FastAPI scanner platform cannot run on Workers, and this
product ingests results (SARIF/JSON/manual) instead of executing tests. The old platform can
later push its results into the ingestion API as one more source.

## Agents and the files each one owns

| Agent | Owns (only edit these) |
| --- | --- |
| core | `worker/routes/{auth,orgs,members,projects,assets,findings,exceptions,audit}.ts`, `worker/lib/{exceptions-core,priority,csv}.ts`, `migrations/0002_*.sql` if strictly needed |
| ingest | `worker/routes/{sources,imports,ingest,jobs}.ts`, `worker/lib/{ingest-core,sarif,schema}.ts` |
| reports | `worker/routes/{overview,reports}.ts`, `worker/lib/{pdf,report-data,fonts}.ts`, `worker/assets/fonts/*` |
| web | `web/**` (React SPA: `web/index.html`, `web/vite.config.ts`, `web/src/**`) |
| qa | `test/**`, `vitest.config.ts`, `scripts/**`, `docs/{RUN_LOCAL,DEPLOY,ACCEPTANCE}.md`, `.dev.vars.example` |

Shared seam files: change only additively (new exports, never rename/remove), and say so in
your final report. Dependencies: already installed; if you must add one, `npm install` it and
report it. Never edit another agent's files — if you need something from them, code against
`docs/API.md`, and list the dependency in your report.

## Rules for everyone
- Every query on tenant data filters by `org_id` from `c.get('org').orgId` (never from the body),
  and by `projectFilter()` for project-scoped roles. Out-of-scope = 404.
- Permission check first (`requirePerm`), validate input with zod, size-limit bodies.
- Redact (`lib/redact.ts`) before storing evidence, errors or audit meta. No tokens/JWT/raw
  bodies/personal data in audit or reports.
- Audit every action listed in `lib/audit.ts` AuditAction.
- Vietnamese is the default UI language; API returns codes, the UI translates.
- Synthetic data only. Never call external networks from tests/seed. Do not deploy.
- Do not commit or push (the owner reviews). Do not touch files outside `apps/dash/`.
- Verify: `npx tsc -p tsconfig.json --noEmit` clean for your files; exercise your endpoints
  with `vitest` (pool-workers) or `wrangler dev --env demo --local` + curl.

## Acceptance flows (qa owns the tests; all agents must make them pass)
1. Login → choose org → create project → add asset.
2. Analyst imports SARIF or creates a manual finding; re-importing keeps the finding count and
   does not overwrite assignee, due date or history.
3. Engineer takes the finding → PENDING_VERIFICATION; analyst verifies → RESOLVED; audit has actor + time.
4. Admin creates an exception for the public course-material folder (education demo); after it
   expires the finding is in the review queue.
5. Authorized users download PDF and CSV with the selected org's real data; a member of org A
   cannot read org B's findings, imports or report URLs.
6. Dashboard shows a source that never sent data, one that errored, and one that is overdue.
