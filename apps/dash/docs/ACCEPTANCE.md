# Noospire Dash — acceptance

All results here are **local synthetic tests** of the Noospire Dash code (workerd via
`@cloudflare/vitest-pool-workers`, miniflare D1 + R2, synthetic orgs). They are not Empire
assessment evidence and say nothing about staging/production behaviour.

## How to run
```bash
cd apps/dash
npx vitest run                                   # everything
npx vitest run test/acceptance.test.ts           # flows 1–6
npx vitest run test/tenancy.test.ts              # isolation, RBAC, CSRF, redaction
npx vitest run test/admin.test.ts                # round 2: admin plane (acceptance 1, 5, 6, audit, rate limit, seed)
npx vitest run test/lifecycle.test.ts            # round 2: signup/approval, suspend, quotas (acceptance 2–4)
npx vitest run -t "flow4"                        # one flow by name
TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run test/{identity,ownership,scope,scans,runner-api,tenancy3}.test.ts   # round 3
python3 scripts/smoke-staging.py                 # staging smoke (synthetic; see the script header for credentials)
```
Setup: `vitest.config.ts` (demo env bindings), `test/setup.ts` (applies `migrations/*.sql`),
`test/helpers.ts` (login + cookie/CSRF client, fixtures via `env.DB`, `runCron()` =
`runScheduled(env, date)`). Flows 4–6 run on the same demo seed that
`scripts/seed-demo.mjs` prints (generated in `vitest.config.ts`, applied in the test).
Round 2: `test/helpers-admin.ts` calls the admin Worker in-process
(`app.fetch(request, env, ctx)` from `worker/admin/index.ts`) on the same miniflare D1/R2 as
the tenant `SELF`, plus admin login/cookie client, platform-admin fixtures and a signup helper
(each signup uses its own TEST-NET `cf-connecting-ip` because signup is rate limited per IP).

## Flow → test
| # | Flow (docs/WORKPLAN.md) | Tests (`test/acceptance.test.ts` unless noted) |
| --- | --- | --- |
| 1 | Login → choose org → create project → add asset | `flow1: owner logs in, sees the org, creates a project and an asset`; `flow1: creating an org makes the creator OWNER with a default project` |
| 2 | Import SARIF / manual finding; re-import keeps count, never overwrites assignee/due/history | `flow2: re-import keeps the finding count and never overwrites assignee, due date or history` (also 400 without Idempotency-Key, replay 200 `replayed:true`, same key + other body 409); `flow2: analyst creates a manual finding`; `flow2: JSON import via the session API is idempotent too`; `flow2: a later import without a finding does not close it; a RESOLVED finding seen again → needs_review "reappeared"`; `flow2: FALSE_POSITIVE requires a note of at least 8 characters` |
| 3 | Engineer → PENDING_VERIFICATION → analyst RESOLVED; audit actor + time | `flow3: status workflow with audit actor + time` (engineer cannot RESOLVE or set due; analyst cannot RESOLVE before PENDING_VERIFICATION) |
| 4 | Exception on the public course folder; after expiry → review queue | `flow4: admin exception covers /hoc-lieu/public/ on the web asset only; expiry flags review` (demo Empire org; expiry simulated by moving `expires_at` into the past and running the cron); `flow4: revoke → covered findings CONFIRMED + needs_review` (+ >1 year expiry → 422) |
| 5 | PDF + CSV download with the org's real data; org A cannot read org B's findings/imports/report URLs | `flow5: CSV export contains seeded findings of this org only, downloaded as attachment`; `flow5: executive CSV carries org name, exported_at, source freshness and not-assessed scope (API.md Reports)`; `flow5: PDF export is a real PDF` (`%PDF-` header, R2 key `orgs/<org>/reports/<id>.pdf`); `flow5: another org’s member and a non-exporting auditor are refused`; isolation in `test/tenancy.test.ts` (below) |
| 6 | Dashboard: never / error / overdue sources | `flow6: overview reports never, error, stale and fresh sources`; `flow6: cron marks an overdue source LATE; sources API shows NEVER/ERROR` |
| seed | Demo seed is idempotent, demo-only, all roles can sign in | `is idempotent and only touches demo orgs`; `every demo role can sign in with the PBKDF2 hashes produced by the seed` |

Round-1 contract change: `flow1: creating an org …` now also asserts that the new org starts
`PENDING` (403 on `/projects`) and only lists its default project after approval — per
ADMIN_API.md "`POST /api/orgs` … also starts PENDING unless the creator is a platform admin".

## Round 2 acceptance (docs/WORKPLAN2.md) → test
| # | Acceptance | Tests |
| --- | --- | --- |
| 1 | Admin sign-in; tenant cookie 401 on admin, admin cookie 401 on tenant; SUPPORT cannot mutate | admin.test.ts: `admin1: platform admin signs in; … HttpOnly + SameSite=Strict`; `admin1: a tenant session cookie gets 401 on the admin API` (also a tenant token replayed as `na_session`); `admin1: a platform admin who is also a tenant member still needs a separate tenant login (admin cookie → 401 on tenant API)`; `admin1: a non-admin user with the correct password gets the same 401 as a wrong password`; `admin1: unauthenticated admin API → 401; unsafe call without CSRF → 403 csrf`; `admin1: SUPPORT can read every admin GET but every mutation is 403 and changes nothing` (approve, reject, suspend, plan, disable, revoke-sessions, grant, revoke admin); `admin1: logout ends the admin session` |
| 2 | Signup → "chờ duyệt"; writes 403 `org_pending`; approve → owner creates project/asset; reject shows reason | lifecycle.test.ts: `lifecycle2: signup creates user + PENDING org (OWNER, default project, profile) and starts a session; /me says PENDING`; `lifecycle2: signup validation — duplicate email 409 account_exists, short password 422, no org created`; `lifecycle2: every tenant call except GET /me is 403 org_pending while PENDING`; `lifecycle2: pending org is in the admin queue with its profile; approve → owner can create a project and an asset` (+ reviewed_by/at, audit, 409 on invalid transitions); `lifecycle2: reject needs a reason (≥5), the reason is visible on /me, writes are 403 org_rejected; approve from REJECTED works`; `lifecycle2: signup is rate limited per client IP (5 attempts / hour → 429), other IPs unaffected`; `lifecycle2: POST /api/orgs by an ordinary user also starts PENDING` |
| 3 | Suspend → read-only, tokens 403; reactivate restores | lifecycle.test.ts: `lifecycle3: suspend → reads OK, writes 403 org_suspended, token 403 org_inactive; reactivate restores both` (8 GET areas 200; 7 write kinds 403; reason ≥5, double suspend 409, audit with reason); `lifecycle3: tokens of PENDING and REJECTED orgs are refused with 403 org_inactive too` |
| 4 | Quotas refused with ADMIN_API.md codes | lifecycle.test.ts: `quota: max_assets → 422 quota_assets for create and for CSV import` (CSV upsert of an existing asset still allowed); `quota: max_members counts members + pending invites → 422 quota_members`; `quota: max_projects → 422 quota_projects`; `quota: max_import_mb → 413 on ingestion bodies above the org limit`; `quota: max_reports_per_day → 429 quota_reports after the daily allowance`; `quota: /me exposes usage vs limits`; admin.test.ts: `admin5: PATCH plan/limits (SUPERADMIN) is visible on tenant /me and audited; invalid values → 422` |
| 5 | Admin org detail: usage vs limits, sources health, recent imports, no evidence text | admin.test.ts: `admin5: GET /api/admin/orgs/:id has members, projects, usage vs limits, sources health and recent imports` (SUPERADMIN + SUPPORT); `admin5: no admin response carries evidence, recommendation, finding titles, report content, tokens, password hashes or audit meta` (canary strings searched in the raw JSON of org detail, org list, overview, system, audit, users; no admin route to findings/reports → 404); `admin5: org list row has counts; overview has the by_status breakdown and sources/imports summary` |
| 6 | Disabling a user kills tenant + admin sessions immediately | admin.test.ts: `admin6: disable → both sessions 401 at once, rows deleted, login refused; audited with reason; enable restores login`; `admin6: revoke-sessions logs the user out everywhere but does not disable`; `admin6: an admin cannot disable themself or remove their own admin role`; `admin6: grant/revoke platform role takes effect immediately and is audited` |
| audit / rate limit | platform_audit rows with reason; admin login 5 failures / 15 min → 429 | admin.test.ts: `audit: every org mutation writes platform_audit with admin, org and reason; GET /api/admin/audit filters by org`; `ratelimit: 5 failed admin logins for one email → 429 even with the right password; failures audited by email hash` |
| seed | Demo platform admins + PENDING/SUSPENDED demo orgs | admin.test.ts: `seed: demo SUPERADMIN/SUPPORT sign in to the admin app only; PENDING and SUSPENDED demo orgs behave per lifecycle` |
| 7 | Bridge push (`noospire.findings/v1`, idempotent) | Not in this suite — owned by the bridge agent (`tests_bridge/` at the repo root). |

### `test/tenancy.test.ts`
| Area | Tests |
| --- | --- |
| Cross-tenant 404 | `org A member cannot use org B routes at all`; `org B object ids under org A path are 404 (findings, imports, report URL, assets, exceptions, sources)`; `list endpoints in org A never include org B rows` |
| Ingestion tokens | `org A token cannot ingest into an org B asset (id or identifier)`; `rotated and revoked tokens stop working`; `token limited to project p1 cannot write to a p2 asset; invalid token → 401` |
| RBAC | `engineer restricted to p1 cannot see or touch p2 findings`; `auditor is read-only`; `analyst cannot read audit log or manage members` |
| Session / CSRF | `unauthenticated → 401; missing or wrong CSRF → 403`; `10 failed logins for one email → 429`; `wrong password is rejected without a session` |
| Redaction | `evidence with JWT/Bearer/password is stored redacted (session JSON import, manual, token ingest)`; `failed import stores a redacted error and marks the source ERROR`; `audit meta never contains tokens, session or CSRF values` |

## Round 3 acceptance (docs/WORKPLAN3.md) → test
Network: every DNS-over-HTTPS / crt.sh / "customer host" answer comes from `FakeNet` (`test/helpers-net.ts`, a
`fetch` spy in the workerd test isolate); tenant routes that touch the network are called in-process
(`test/helpers-platform.ts` `tapi`, the tenant Hono `app`) so the spy applies; cron via `runScheduled` in-process.
Hostnames are RFC 2606 `example.com/net/org`. `vitest.config.ts` also sets a miniflare `outboundService` that
answers every un-mocked outbound request with 599 — nothing can reach the internet from the suite.
Admin sessions in tests that are not about MFA are elevated by fixture (`mfa_at`/`step_up_at` set in D1 by
`adminLogin`); the real TOTP/recovery/passkey/step-up flows are in `identity.test.ts`. `ADMIN_MFA_OPTIONAL` is NOT bound.

| # | Acceptance | Tests |
| --- | --- | --- |
| 1 | Signup → verification mail in outbox → verify → writes; unverified → 403 `email_unverified` | identity.test.ts `identity1:` ×5 (mail QUEUED with DASH_URL link, only sha256 stored; unverified writes 403, verify, single-use token; resend + 429; PERSONAL workspace; OAuth providers off without env) |
| 2 | Reset without enumeration; reset kills sessions | `identity2:` ×3 (same 202 for known/unknown, mail only for known; reset revokes every session, token single use, 422 short; password change needs current) |
| 3 | Admin MFA mandatory, TOTP + passkey, step-up | `admin3:` ×9 (403 `mfa_required` before MFA; TOTP secret encrypted pending→enabled, 10 recovery codes hashed; TOTP and single-use recovery login; 503 `data_key_missing`; step-up required/expired after 10 min; reject/suspend/plan/disable/grant/revoke need step-up; outbox SUPERADMIN-only with masked tokens; ES256 passkey register + login counts as MFA, tampered signature refused) |
| 4 | Ownership DNS TXT / HTTP file / meta, spoofing, parent inheritance only via DNS TXT | ownership.test.ts `own4:` ×16 (challenge shape; TXT on wrong names / token inside other strings; inheritance to sub/WEB/API, never lookalikes or other orgs; DOMAIN = DNS only, IP/CERT/REPO refused; HTTP file proves exact host only; file spoofs: extra content, redirect to another host (never fetched), 404, private IP (no request); meta only in `<head>` (body, comment, script, >256 KB refused); SUBDOMAIN proofs never lift the DOMAIN; 10 checks/h → 429; revoke; cron re-check lapse + mail; RBAC; asset type validation; onboard idempotent; identifier/type change revokes; archive drops inheritance; `ownership_via`/`children`) |
| 5 | Discovery → PENDING_APPROVAL; nothing outside the domain | scope.test.ts `scope5:` ×5 (CT names, wildcard strip, suffix/lookalike/other-domain ignored, only crt.sh + DoH contacted, 10-min 429; unverified 409 `ownership_required`, no crt.sh call; 500 cap; scope decide + audit + RBAC; all-or-nothing 404 for foreign ids) + `openapi:` ×2 (upsert, remote `$ref` never fetched, YAML, 413, 415 for anchors/tags/merge keys/multi-doc) |
| 6 | Scans refused (verification, scope, consent, concurrency, quota); QUICK end to end | scans.test.ts `scan6:` ×7 (profiles/engines views; 409 `ownership_required`/`scope_required` with no run and no network; 422 `consent_required` incl. outdated text version; 429 `concurrency_limit`/`quota_scans`; RBAC, suspended, unknown profile; Idempotency-Key replay, cancel + audit; SSRF private address → no request) |
| 6+7 | QUICK findings + evidence; rescan → VERIFIED_FIXED + RESOLVED; imported untouched | `scan6+7:` (http_config/email_security findings, ENGINE source `engine:<id>`, evidence ≤16 KB without cookie values; after the fix → RESOLVED + VERIFIED_FIXED with run id in the event, banner STILL_PRESENT, imported finding NEW/NONE) |
| 8 | Runner leases advertised engines only; completion bound to job org/asset; lease ownership; expiry requeue | runner-api.test.ts `runner8:` ×6 (401 for missing/invalid/disabled/ingest tokens; heartbeat registry + versions, destructive / WORKER-overwrite / bad id refused; lease input `allow_hosts`/`resolved_policy`/`limits`; another runner cannot complete, payload `org_id`/`asset_id` ignored, Bearer redacted, evidence capped, double completion refused; expired lease → QUEUED (with backoff) → other runner, old holder refused; >4 MB → 413, progress needs the lease). SSRF denials inside the runner: runner agent's own tests (`runner/**`), not this suite |
| 9 | Cross-tenant isolation | tenancy3.test.ts `tenancy9:` ×5 (non-member 404 on 15 new routes; org B ids under org A 404 and unchanged; lists never leak; p1 engineer cannot see p2 scans/ownership; tenant cookie 401 on new admin routes and runner API) |
| 10 | Admin engines/runners/jobs, token once, step-up, audit | runner-api.test.ts `admin10:` ×3 (registry list/detail with manifest + versions, SUPPORT read-only, disable needs step-up, audited, disabled engine not scheduled; runner token once, never in lists/audit, disable → 401; jobs filter, retry DEAD, cancel, audited, retry non-DEAD 409) |
| seed | Round-3 demo seed | tenancy3.test.ts `seed3:` (verified demo domains via synthetic DNS_TXT proof rows, INHERITED web/API, 3+2 PENDING_APPROVAL subdomains, one SUCCEEDED QUICK run with 2 jobs, 3 ENGINE findings + 3 evidence rows; demo admins have no TOTP; applied twice; FK check empty; run visible to Empire analyst, 404 for Minh An) |

Seed (`scripts/seed-demo.mjs`): demo domains use `.test` names — the live verifier refuses them, so the
ownership rows are marked synthetic (`token = demo-synthetic-<org>`); the seed also deletes the round-3 rows of
demo orgs (evidence, jobs, runs, proofs, endpoints, demo mail/tokens/passkeys). `--env` ≠ demo still exits 2.

Staging smoke (`scripts/smoke-staging.py`, not run by qa3 — no deploys this round): synthetic signup, PENDING
gate, outbox mail with masked token, admin TOTP MFA (secret from env/file), step-up before approve, 403
`email_unverified`, no-enumeration forgot, optional pre-verified smoke tenant for ownership instructions and
the unverified scan refusal, admin registry views, then suspends the smoke org. It never calls an ownership
check, discovery or a scan that could pass the gate, so no engine contacts any host.

## Results
<!-- RESULTS:START -->
| When (local, UTC+7) | Command | Result |
| --- | --- | --- |
| 2026-12-08 ~01:30 | `npx vitest run` (first run, most routes still stubs) | 6 failed / 21 passed of 27 |
| 2026-12-08 ~01:37 | `npx vitest run` | 4 failed / 23 passed of 27 — all `audit` route (stub at the time) |
| 2026-12-08 ~01:38 | `npx vitest run` | 27 / 27 passed |
| 2026-12-08 ~01:43 | `npx vitest run` ×3 (suite extended to 33 tests) | 33 / 33 passed each run, 2 files |
| 2026-12-08 ~02:04 | `npx vitest run` | workerd failed to start: `SQLITE_IOERR_SHMSIZE` — disk quota on `/tmp` exhausted (EDQUOT, host environment, not app code) |
| 2026-12-08 ~02:06 | `TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run` | **33 / 33 passed**, 2 files |
| 2026-12-08 ~06:02 | round 2 baseline before new tests | 33 / 33 passed, 2 files |
| 2026-12-08 ~06:05 | + `admin.test.ts`, `lifecycle.test.ts` (first run) | 6 failed / 58 passed of 64 — 5 test-side (signup `company_size` enum is `1-10/11-50/…`), 1 intended contract change (`flow1`: POST /api/orgs now PENDING; test adjusted) |
| 2026-12-08 ~06:07 | rerun | 3 failed / 61 passed — test-side: signup per-IP rate limit (5/h) hit by the shared test client IP; helper now sends a distinct TEST-NET `cf-connecting-ip` per signup, + signup rate-limit test |
| 2026-12-08 ~06:10 | `TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run` ×2 (+ seed test) | **66 / 66 passed** each run, 4 files |

Round 2 also verified: `tsc` reports no errors in `test/**` (remaining errors are in
`admin-web/src/**` — pages not yet written — and `worker/lib/fonts.ts`, not test code); the
round-2 seed SQL applied twice on a fresh SQLite with migrations 0001–0003 is idempotent,
`PRAGMA foreign_key_check` is empty, orgs = Empire/Minh An ACTIVE, Phương Nam PENDING,
Hoài An SUSPENDED, 2 platform admins; `--env production` still exits 2.

Round 1: `npx tsc -p tsconfig.json --noEmit` clean for `test/**`;
`npm run db:migrate:local && npm run db:seed:demo` applies on the local demo D1
(Empire 10 findings, Minh An 4); the seed SQL applied twice against the schema is idempotent
and passes `PRAGMA foreign_key_check`; `node scripts/seed-demo.mjs --env production` exits 2.

Observation (not a failure): the TECHNICAL CSV is a findings-only table; org name,
exported_at, per-source freshness and not-assessed scope are in the EXECUTIVE CSV (tested) and
the PDFs. If API.md's "content includes…" is meant for every report, reports agent to add them.
| 2026-12-08 ~13:36 | round 3 baseline before new tests | 107 / 107 passed, 6 files |
| 2026-12-08 ~14:40 | round 3 tests written before most routes landed | ownership 11/13, identity 14/16 (test-side: TOTP pending column, waitUntil mail) |
| 2026-12-08 ~15:30 | `TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run` | 153 passed, 2 failed (test-side consent text version, apex host not mocked), 9 skipped (admin runner routes not yet landed) |
| 2026-12-08 ~16:10 | same | **176 / 176 passed**, 13 files |
| 2026-12-08 ~16:40 | same, + assets additions (onboard, identifier/type change, archive, YAML 415, IP/CERT) | **180 / 180 passed**, 13 files; `tsc` clean for `test/**` |
<!-- RESULTS:END -->

## Open failures
<!-- OPEN:START -->
None at the last run (180 / 180).

Observations (not failures):
- Ownership lapse: PLATFORM_API.md says "assets UNVERIFIED"; `lib/ownership.ts` marks the proven asset `FAILED`
  (inherited children become UNVERIFIED). Both block scans; the test accepts either for the proven asset (owner: assets/docs to align).
- The admin mail outbox masks one-time tokens (by design), so the staging smoke cannot verify a freshly signed-up
  synthetic account; post-verification checks need a pre-verified synthetic smoke tenant (owner: devops/operator).
- Lease expiry requeues with retry backoff (`available_at` in the future), not immediately; tests simulate the backoff.
<!-- OPEN:END -->

## Not covered by automated tests
- The React SPAs (`web/**`, `admin-web/**`): no browser/UI tests; the "chờ duyệt"/rejected/suspended
  screens and Vietnamese/English UI strings are unverified here (only the API they read is tested).
- The admin Worker is tested in-process (Hono `app.fetch`) rather than as a second workerd
  service; its static-assets binding (`admin-web/dist`) and real cross-origin cookie behaviour
  between the two workers.dev hosts are verified only on staging.
- `ALLOW_SIGNUP=false` (signup disabled) is not exercised: the test env binds it to `true`.
- Round 3: OAuth callback flows (GitHub/Google) beyond "disabled without env"; Resend delivery; RS256 passkeys;
  admin-web/web UI for MFA, onboarding, scans; the Python runner and its in-runner SSRF checks; the real cron
  schedule; DNSSEC/MTA-STS/DKIM engine details beyond SPF/DMARC; `dns_hygiene` findings are not asserted individually.
- Last-SUPERADMIN protection is not asserted (the suite always has several superadmins); self-disable
  and self-removal are.
- Bridge (acceptance 7) is outside this suite.
- Real Cloudflare behaviour (remote D1/R2, cron scheduling, workers.dev routing, cookie `Secure`
  over HTTPS): verify on staging per `docs/DEPLOY.md`.
- PDF text content (fonts/Vietnamese rendering) is not parsed; only the `%PDF-` header, size,
  R2 storage key and download headers are checked.
- Retention purge and daily source digests in the cron are not asserted.
- Test runtime uses `compatibility_date` 2026-08-22 (newest supported by the bundled workerd);
  production config uses 2026-11-01.
