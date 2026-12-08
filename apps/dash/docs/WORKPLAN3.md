# Round 3: platform foundation (S0–S3). Plan: ~/.claude/plans/unified-conjuring-puffin-*.md

Owner decisions: D1 stays (data access behind small helpers so Postgres+RLS later is mechanical);
the scanner runner is a self-hosted Docker host; there is no domain yet (workers.dev; email/OAuth config-driven).
Contracts: PLATFORM_API.md, ENGINE_CONTRACT.md, ADMIN_API.md, API.md. Seams written by the integrator:
`migrations/0005_platform_foundation.sql`, `worker/lib/net.ts` (+ test/net.test.ts), and the RBAC/env/role
additions in `worker/lib/{rbac,types}.ts`.

Rules (from WORKPLAN/WORKPLAN2, still in force):
- Tenant filters everywhere; 404 for others' objects.
- Redact before storing; audit every mutation.
- Synthetic data only. No commits, no deploys.
- Never scan or fetch third-party hosts in tests; mock `fetch`/resolvers.
- Seam files: additive edits only, and report them.
- Shared UI files (`web/src/main.tsx` routes, nav, `web/src/i18n/*` dictionaries,
  `admin-web/src/main.tsx`/nav/i18n): small additive edits only; re-read immediately before
  editing. Put your own strings in your own i18n keys namespace (`auth.*`, `own.*`, `scan.*`…).
- Migrations: each agent creates only its own numbered file:
  - identity 0008_identity.sql
  - assets 0007_assets.sql
  - orchestrator 0006_engines.sql (profiles seed, sources kind ENGINE, `max_scans_per_day` default)
- Always `TMPDIR=$PWD/.wrangler/vitest-tmp` (vitest) or `~/.cache/noos-agents/tmp` (wrangler/chrome),
  and `--persist-to ~/.cache/noos-agents/<agent>` for local servers.
  Ports: identity 8801/8802, assets 8803, orchestrator 8804/8805, qa3 8806.

| Agent | Owns |
| --- | --- |
| research | `docs/product/MARKET_RESEARCH.md`, `docs/product/STANDARDS.md` |
| docs | `docs/product/{REPO_AUDIT,PRD,ARCHITECTURE,THREAT_MODEL,GAP_ANALYSIS,ROADMAP,POSTURE_INDEX}.md` |
| identity | `worker/routes/auth.ts`, `worker/lib/{mailer,crypto,totp,webauthn,oauth}.ts`, `worker/admin/routes/{auth,mail}.ts`, `worker/admin/lib.ts` (MFA/step-up gate), `migrations/0008_identity.sql`, web pages for verify/reset/OAuth/password, admin-web pages for MFA/passkeys/step-up/outbox |
| assets | `worker/routes/{ownership,discovery,scope,openapi}.ts`, `worker/lib/{ownership,discovery,openapi}.ts`, `worker/routes/assets.ts` (new types/columns), ownership re-check in `worker/routes/jobs.ts` (one function call), `migrations/0007_assets.sql`, web onboarding wizard + asset ownership/scope UI |
| orchestrator | `worker/routes/{scans,runner-api}.ts`, `worker/lib/{orchestrator,engine-ingest}.ts`, `worker/engines/**`, `worker/admin/routes/{engines,runners,jobs}.ts`, `migrations/0006_engines.sql`, cron wiring in `worker/index.ts` + `worker/routes/jobs.ts` (one call), web scans UI, admin-web engines/runners/jobs pages |
| runner | `runner/**` (repo root: Python package reusing `backend/app/engines` + `backend/app/core/{ssrf,scope_gate,process_safety}.py` by import, Dockerfile, docker-compose with lab + egress policy, tests) |
| qa3 | `test/{identity,ownership,scope,scans,runner-api,tenancy3}.test.ts`, `test/helpers*.ts` (additive), `vitest.config.ts`, `scripts/seed-demo.mjs`, `scripts/smoke-staging.py`, `docs/ACCEPTANCE.md` |

Acceptance (round 3):
1. Signup → verification mail in the outbox → verify → org writes allowed. Unverified → 403 `email_unverified`.
2. Password reset works without enumeration; reset kills sessions.
3. Admin: MFA enrolment mandatory; TOTP and passkey login; step-up enforced on privileged ops.
4. Ownership: DNS TXT / HTTP file / meta verify (mocked), spoof cases fail, parent-domain inheritance only via DNS TXT.
5. Discovery: CT names → PENDING_APPROVAL subdomains; nothing outside the verified domain.
6. Scans refused when not verified, out of scope, consent missing, over concurrency/quota. QUICK
   profile runs the Worker engines end to end and produces normalized findings with evidence.
7. A rescan with the issue fixed yields VERIFIED_FIXED + RESOLVED. Imported findings untouched.
8. Runner: leases only advertised engines; completion maps findings to the job's org/asset only;
   another org's job cannot be completed; expired leases requeue; SSRF denials happen inside the runner.
9. Cross-tenant: every new table/endpoint is isolated (404).
10. Admin: engine registry, runners (token once), jobs retry/cancel; all privileged ops audited.
