# NoosPire — repository audit (Phase 0 / slice S0)

> **Tóm tắt (VI)**
> 1. Repo có hai sản phẩm: nền tảng quét Python/FastAPI (`backend/`, `frontend/`) và ứng dụng SaaS Cloudflare Workers `apps/dash` (Dash + Admin, D1, React).
> 2. `apps/dash` đã có đa tenant, RBAC, nhập SARIF/JSON idempotent, vòng đời finding, ngoại lệ, báo cáo PDF/CSV, duyệt tổ chức, quota, trang quản trị — 107/107 test vitest đạt (chạy 2026-12-08).
> 3. Các bảng S1–S3 (xác minh email, MFA admin, xác minh sở hữu, phạm vi, engine, scan) mới có ở mức migration `0005`; chưa có route/test nghiệp vụ.
> 4. Nên tái sử dụng logic engine Python (`tls_health`, `public_web`, `web_surface` có ghim IP), `ssrf.py`, `process_safety.py`; KHÔNG port nguyên `verify_ownership_challenge` (so khớp chuỗi con, có ADMIN_OVERRIDE).
> 5. Nợ kỹ thuật chính: `apps/dash` chưa được git theo dõi, cô lập tenant chỉ ở tầng ứng dụng, không có test UI, chưa có R2 ở staging/prod.

Snapshot: 2026-12-08, branch `feat/saas-multitenant`. Round-3 agents (identity, assets, orchestrator,
runner, qa3) work in parallel; anything they add after this snapshot is **not** reflected here.
Evidence = file paths read + test files counted + one local test run. Nothing here is staging or
production evidence, and nothing here is Empire assessment evidence (AGENTS.md).

## 1. Products in the repository

| Product | Location | Stack | Role in the target platform |
| --- | --- | --- | --- |
| NoosPire scanner platform ("Sentinel" lineage) | `backend/`, `frontend/`, `docs/`, `tests/`, `tests_bridge/` | Python, FastAPI/Pydantic, async SQLAlchemy, SQLite WAL, durable DB queue; Next.js 14 static export | Source of the **engine core** to reuse in the runner (data plane). Remains self-hostable. |
| NoosPire Dash + Admin | `apps/dash/` | Cloudflare Workers (Hono 4), D1, optional R2, React 18 + Vite SPAs, zod, pdf-lib | **Control plane** of the SaaS: tenants, assets, findings, reports, admin. |

### 1.1 apps/dash — modules
Worker code is ~5.5k lines (`worker/lib`, `worker/routes`, `worker/admin`).

| Area | Files | What it does (evidence) |
| --- | --- | --- |
| Entry / routing | `worker/index.ts` | Hono app; `/api/auth`, `/api/ingest/v1/*` (source token), `/api/orgs/:orgId/*` (session + `requireOrg`); `secureHeaders`, `Cache-Control: no-store`; cron `scheduled()` → `runScheduled`. |
| Auth | `worker/lib/auth.ts`, `worker/routes/auth.ts` | PBKDF2-SHA256 100k (Workers cap), session cookie `nd_session` (HttpOnly, SameSite=Lax, 12 h, hashed id in D1), double-submit CSRF `nd_csrf`/`x-csrf-token`; login rate limit 10 failures/15 min per email hash (counted in `audit_log`); signup (env `ALLOW_SIGNUP`) rate-limited per IP hash. |
| Tenancy | `requireOrg` in `worker/lib/auth.ts` | Org from URL + membership of the session user; non-member → 404; lifecycle gate PENDING/REJECTED (only `GET /me`), SUSPENDED read-only. |
| RBAC | `worker/lib/rbac.ts` | Action × role matrix (OWNER, ADMIN, ANALYST, ENGINEER, AUDITOR, BILLING), project scoping (`projectFilter`, `requireProject` → 404). S2–S7 actions already declared (`ownership.manage`, `scope.approve`, `scan.*`, `monitor.manage`, `ai.use`, `billing.*`). |
| Ingestion | `worker/lib/ingest-core.ts`, `sarif.ts`, `schema.ts`, `routes/{imports,ingest}.ts` | SARIF 2.1.0 + `noospire.findings/v1`; `Idempotency-Key` (replay 200 / conflict 409); fingerprint `sha256(rule|location|title)`; never overwrites assignee/due/history; absence never closes; reappeared RESOLVED → `needs_review`. |
| Findings / exceptions | `routes/{findings,exceptions}.ts`, `lib/exceptions-core.ts`, `lib/priority.ts` | Status workflow NEW→CONFIRMED→IN_PROGRESS→PENDING_VERIFICATION→RESOLVED (+FALSE_POSITIVE, RISK_ACCEPTED); explainable priority (severity × criticality × exposure + KEV + overdue); scoped exceptions with expiry → review queue. |
| Reports | `routes/reports.ts`, `lib/{report-data,pdf,csv,report-store,fonts}.ts` | EXECUTIVE/TECHNICAL × PDF/CSV; storage R2 if bound, else chunked D1 `report_blobs`; key `orgs/<org>/reports/<id>`; download re-checks membership. |
| Sources / health | `routes/sources.ts`, `routes/jobs.ts` | Source tokens `nst_<prefix>_<secret>` (hashed, rotate/revoke, project-limited); cron every 15 min: late sources, exception expiry, digests, retention purge, `job_runs` heartbeat. |
| Quotas / plans | `lib/quotas.ts`, `lib/types.ts` | `max_assets/members/projects/import_mb/reports_per_day`, codes `quota_*`. |
| Redaction / audit | `lib/redact.ts`, `lib/audit.ts` | Regex redaction (JWT, bearer, cookies, `nst_` tokens, vendor keys, private keys, emails, VN phones, long numbers) before storage; tenant `audit_log`. |
| Network seam (S2/S3) | `lib/net.ts` | DoH resolver, IPv4/IPv6 public-address classification, `assertPublicHostname`, `safeFetch` (http(s), default ports, per-hop scope + DNS re-check, manual redirects ≤ 5, timeout, byte cap). Not yet used by any route. |
| Admin plane | `worker/admin/{index,lib}.ts`, `worker/admin/routes/{auth,overview,orgs,users,audit,system}.ts` | Separate Worker `noospire-admin`; cookie `na_session` (SameSite=Strict, 4 h); only `platform_admins`; SUPERADMIN / SUPPORT (read-only); org approve/reject/suspend/reactivate, plan/limits, user disable/sessions, admin grants, `platform_audit`; data minimisation (no evidence/report/token fields). |
| Dash SPA | `web/src/pages/{Overview,Assets,Findings,Sources,Reports,Settings,Audit,Auth,Lifecycle}.tsx`, `web/src/i18n/{vi,en}.ts` | VI + EN UI for the above. |
| Admin SPA | `admin-web/src/pages/{Login,Overview,Orgs,OrgDetail,Users,Audit,System}.tsx` | Admin console for the above. |
| Scripts | `scripts/{seed-demo,bootstrap-owner,bootstrap-platform-admin}.mjs` | Demo seed refuses non-demo envs; bootstrap scripts emit SQL with password from env. |

### 1.2 apps/dash — data model (D1, `migrations/`)
- `0001_init.sql`: users, sessions, organizations, memberships, invites, projects, asset_groups,
  assets, sources, source_tokens, imports, findings, finding_events, exceptions, exception_events,
  reports, source_digests, audit_log.
- `0002_import_body_hash.sql`: idempotency body hash.
- `0003_platform.sql`: org status/plan/limits/profile; platform_admins, admin_sessions, platform_audit, job_runs.
- `0004_report_blobs.sql`: chunked report bytes in D1.
- `0005_platform_foundation.sql` (integrator seam, **schema only**): `organizations.workspace_type`
  (PERSONAL/BUSINESS/AGENCY), `parent_org_id`; memberships rebuilt with role BILLING; `users.email_verified_at`;
  auth_tokens, oauth_identities, mail_outbox; admin TOTP/recovery/`mfa_at`/`step_up_at`; webauthn_credentials/challenges;
  assets rebuilt with DOMAIN/SUBDOMAIN/IP_ADDRESS/CERTIFICATE + `verification_status`, `scope_status`, `parent_asset_id`,
  `discovered_by`; ownership_verifications; api_endpoints; engine_registry, engine_versions, scan_profiles, runners,
  scan_runs, scan_jobs; findings + `engine_id, category, confidence, refs, verification_status, last_scan_run_id`; finding_evidence.
  Evidence that it applies: `test/setup.ts` applies every migration and the full suite passes.

Every tenant table carries `org_id`; isolation is enforced in application SQL (`WHERE org_id = ?` +
`requireOrg`), not by the database. D1 has no row-level security.

### 1.3 apps/dash — tests (observed)
`cd apps/dash && TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run` on 2026-12-08 13:35 (local):
**6 files, 107 tests passed**.

| File | `it/test` call sites | Covers |
| --- | --- | --- |
| `test/acceptance.test.ts` | 18 | flows 1–6 (projects/assets, imports idempotency, workflow, exceptions, reports, source health), demo seed |
| `test/tenancy.test.ts` | 15 | cross-tenant 404, token scoping, RBAC, session/CSRF, redaction |
| `test/admin.test.ts` | 18 | admin auth separation, SUPPORT read-only, org detail minimisation, user disable, audit, rate limit |
| `test/lifecycle.test.ts` | 15 | signup → PENDING, approve/reject/suspend, quotas |
| `test/report-store.test.ts` | 1 | D1 blob store |
| `test/net.test.ts` | 7 sites, parametrised over IP lists (≈ 40 cases) | IP classes, hostnames, safeFetch scope/redirect/port/userinfo/body cap (mocked fetch + resolver) |

Not covered: SPAs (no browser tests), real Cloudflare behaviour (cookies across workers.dev hosts,
cron scheduling, remote D1), `ALLOW_SIGNUP=false`, last-SUPERADMIN guard (see `docs/ACCEPTANCE.md`).

### 1.4 apps/dash — deployment
- `wrangler.jsonc` (tenant `noospire-dash`) and `wrangler.admin.jsonc` (`noospire-admin`), envs demo/staging/production,
  both bind the **same** D1 per env. Staging/production D1 ids are filled in; **no R2 binding** in staging/production,
  so reports live in D1 `report_blobs`.
- Hosts since 2026-12-11: `dash.noospire.workers.dev`, `admin.noospire.workers.dev`. At the time of this audit: `noospire-dash[-staging].noosguard.workers.dev`, `noospire-admin[-staging].noosguard.workers.dev`
  (`docs/DEPLOY.md`). The account also runs NoosGuard Workers named `dash`/`admin` — never reuse those names.
- Cron `*/15 * * * *` on the tenant Worker only. Secrets: none required today; `DATA_KEY`, `RESEND_API_KEY`,
  OAuth ids, `ANTHROPIC_API_KEY` are declared in `Env` (`worker/lib/types.ts`) for S1/S6.
- Whether the current build is live on those hosts was not verified in this audit (no network calls made).

### 1.5 Python platform — modules relevant to reuse
| Module | Lines | What it is | Reuse verdict |
| --- | --- | --- | --- |
| `backend/app/engines/catalog.py` | 175 | `EngineSpec` declarative catalog (category, requires_ownership, `destructive=False`, availability probes) | Map fields into ENGINE_CONTRACT manifests; keep the "describes, never claims it ran" honesty rule. |
| `backend/app/engines/tls_health.py` | 201 | Certificate + service health; resolves, vets every IP, **connects to the vetted IP (pinned)**, SNI = host, no redirects, capped body | Reuse as runner `tls_scan` core. |
| `backend/app/engines/public_web.py` | 304 | One bounded HEAD; header assessment (`assess_headers`); shares pinning with tls_health | Reuse header rules; port rule set to Worker `http_config` for parity. |
| `backend/app/engines/web_surface.py` | 336 | Same-origin, ≤ 12 requests, never submits forms, pinned IPs, hashes not bodies | Reuse as runner L1 "safe crawl" engine. |
| `backend/app/engines/native_nuclei.py` | 122 | Nuclei run **offline on sanitised headers** in a namespace sandbox (no network target) | Reuse pattern; a networked `nuclei_safe` needs a new curated template set. |
| `backend/app/engines/leaked_infra.py` | 164 | Pure analyser for exposed `.env`/`.git`/backups/secrets markers (no I/O) | Reuse; fetching side must go through the runner's pinned fetcher. |
| `backend/app/engines/sbom.py` + `advisories.py`, `versions.py` | 193+214+135 | CycloneDX/SPDX → OSV snapshot matching, no network | Reuse for SUPPLY_CHAIN (S8). |
| `backend/app/engines/runner.py` | 674 | Fenced execution (lease fencing token, single-transaction commit) bound to SQLAlchemy models | Reuse the **pattern** (fencing, phases); not importable without the backend DB. |
| `backend/app/core/ssrf.py` | 280 | `SSRFProtector.validate_target` (blocked v4/v6 nets, metadata hosts) | Reuse the block lists. Caveat: `create_safe_client` validates then lets httpx **re-resolve** (no pinning) — do not use it for runner egress; use the tls_health pinning path. |
| `backend/app/core/scope_gate.py` | 243 | `ScopeValidator.validate_preflight`, `check_rate_and_budget` | Depends on SQLAlchemy models + `inventory_reconciliation`; reuse logic, not the class. In the SaaS, scope is decided by the control plane and passed as `allow_hosts`. |
| `backend/app/core/target_verifier.py` | 775 | 8-step live verification + `verify_ownership_challenge` | **Do not port as-is**: token match is a substring (`challenge_token in resp.text` / in TXT), an `ADMIN_OVERRIDE` method returns success, and the HTTP probe uses unpinned httpx. PLATFORM_API.md already requires exact match. |
| `backend/app/core/process_safety.py` | 229 | Non-root check, RLIMIT_AS/CPU/NOFILE, process-tree kill < 3 s (psutil) | Reuse in the runner for every scanner subprocess. |
| `backend/app/core/queue.py` | 390 | Durable DB queue: leases, fencing, backoff, reaper (Postgres SKIP LOCKED / SQLite CAS) | Reference design for the D1 `scan_jobs` lease semantics. |
| `backend/app/core/ai_assistant.py` | 161 | Evidence-only payload, BYO key, no key → COVERAGE_GAP (never a fake PASS), HTTP to Anthropic without SDK | Port the rules to the Worker (S6). |
| `backend/app/integrations/dash_push.py` | 360 | Bridge to Dash `noospire.findings/v1`: allow-listed, redacted evidence; deterministic doc; HTTPS only, no redirects | Keep as the self-hosted → SaaS path. `tests_bridge/test_dash_push.py`: 25 test functions, 6 `parametrize` decorators (the plan cites 62 collected cases; not re-run here). |
| `backend/app/scanners/{zap,trivy,sqlmap,nuclei}.py` | — | Adapters (catalog state "adapter", execution staged) | ZAP baseline + Trivy are runner candidates; **SQLmap is not offered in the SaaS** (L2-class, see THREAT_MODEL). |

The Python test suites (`tests/`, 31 files) were **not run**: AGENTS.md forbids `pytest tests` in this checkout.

## 2. Authentication summary
| Plane | Mechanism | Status |
| --- | --- | --- |
| Dash users | email + password (PBKDF2 100k), cookie session + CSRF, invites | Implemented + tested |
| Dash signup | public when `ALLOW_SIGNUP=true`, org PENDING until admin approval | Implemented + tested |
| Email verification / reset / OAuth / passkeys | schema in 0005, contract in PLATFORM_API.md | Not implemented (S1) |
| Admin | separate Worker + cookie + session table, platform_admins only, SUPPORT read-only | Implemented + tested |
| Admin MFA / step-up | schema in 0005 | Not implemented (S1) |
| Ingestion | `nst_` bearer source tokens, hashed, project-scoped | Implemented + tested |
| Runner | `runners` table, `nrn_` tokens in contract | Not implemented (S3) |

## 3. Technical debt and risks
1. **`apps/dash/` is untracked in git** (`git status` shows `?? apps/dash/`): no history, no review trail, easy to lose. Commit when the owner asks.
2. Tenant isolation is purely application-level SQL; one missing `org_id` predicate leaks data. Mitigated by tenancy tests; Postgres RLS is the long-term fix (ARCHITECTURE §7).
3. Both Workers share one D1 with full read/write; admin data minimisation is code-enforced only.
4. PBKDF2 at 100k iterations (platform cap) is below current OWASP guidance for PBKDF2-SHA256; consider a memory-hard hash via WASM or a per-user upgrade path.
5. No UI/browser tests; no staging smoke for admin↔tenant cookie separation in this repo snapshot.
6. Reports in D1 blobs in staging/prod (no R2) — DB size and row limits; move to private R2 when enabled.
7. Cron is every 15 min; the S3 Worker-engine executor needs a 1-min trigger (PLATFORM_API.md).
8. `@cloudflare/vitest-pool-workers` prints a rename/deprecation warning; test runtime compat date 2026-08-22 vs production 2026-11-01.
9. `lib/redact.ts` knows `nst_` tokens but not the planned `nrn_` runner tokens or OAuth codes — add when S1/S3 land.
10. Python side: ownership challenge substring match + ADMIN_OVERRIDE; unpinned `create_safe_client`; `scope_gate` coupled to the backend DB.
11. Two parallel implementations of multi-tenancy (Python `SENTINEL_MULTI_TENANT` orgs and Dash orgs). Decision (plan): Dash is the tenant system of record; the Python platform becomes the runner + self-hosted edition.

## 4. Preserve / reuse list
- Dash: `lib/{auth,rbac,redact,audit,quotas,report-store,ingest-core,net}.ts`, admin plane, idempotent ingestion, priority explainability, exception model, report pipeline, VI/EN i18n.
- Python: engines `tls_health`, `public_web`, `web_surface`, `leaked_infra`, `sbom`, nuclei sandbox pattern; `ssrf.py` block lists; `process_safety.py`; queue fencing design; `ai_assistant.py` rules; `dash_push.py`.
