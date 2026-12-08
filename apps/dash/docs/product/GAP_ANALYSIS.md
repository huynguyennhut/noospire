# NoosPire — gap analysis (spec §1–17 vs current state)

> **Tóm tắt (VI)**
> 1. So sánh từng mục của đặc tả chủ sở hữu (§1–17) với mã nguồn hiện tại, có dẫn chứng file và test.
> 2. Đã có: nền tảng đa tenant, RBAC, ingestion, vòng đời finding, báo cáo, admin vận hành tổ chức/người dùng (test đạt).
> 3. Thiếu lớn: xác minh sở hữu, khám phá, orchestrator + engine + runner, AI, giám sát định kỳ, billing, MFA admin, OAuth/xác minh email.
> 4. PostgreSQL RLS (§7, §10) chưa có — quyết định giữ D1, có lộ trình Hyperdrive.
> 5. Không đánh dấu hoàn thành nếu chưa có mã + test; "schema" nghĩa là mới có bảng/hợp đồng.

Legend: **Done** (code + passing test) · **Partial** · **Schema** (migration/contract only) · **Missing** · **Decided-differently**.
Snapshot 2026-12-08; round-3 work in progress is not counted.

| § | Spec area | Current state | Gap | Slice |
| --- | --- | --- | --- | --- |
| 1 | Vision: discovery, inventory, posture, web/API, vuln/misconfig, cloud, AI, remediation, monitoring, reports, multi-tenant; cloud-independent; no WAF/pentest claims | Inventory, findings, reports, multi-tenant **Done**; others Missing. Control plane is Cloudflare-specific (Workers/D1) | Discovery, assessment, AI, monitoring. Cloud independence: runner + Python core are portable; control plane portability depends on the `tdb`/`pdb` seam + Hono (runs on Node) | S2–S6 |
| 2A | Admin: overview, orgs, users, engines, engine config, orchestration monitoring, jobs, subscriptions, usage, infra/error monitoring, audit, config, flags, policies/quotas; MFA/passkey, step-up, no default access to secrets | Overview, orgs, users, audit, per-org limits **Done** (`admin.test.ts`); `/system` Partial; data minimisation **Done** (canary test) | Engines, runners, jobs (Schema); subscriptions/usage, flags, platform config, error/perf dashboards (Missing); MFA/passkey/step-up (Schema) | S1, S3, S7 |
| 2B | Dash auth: email reg + verification, Google/GitHub OAuth, passkey, recovery | Email/password signup + invites **Done** | Verification, reset, OAuth (Schema); Dash passkeys (`webauthn_credentials.plane='DASH'` Schema) | S1 |
| 2B | Workspaces personal/business/agency | `workspace_type` column (Schema) | API, PERSONAL without company fields, agency parent/child | S1, S7 |
| 2B | Roles Owner/Administrator/Security Analyst/Viewer/Billing | OWNER/ADMIN/ANALYST/ENGINEER/AUDITOR **Done**; BILLING in matrix + migration (Partial, no test) | Display names; BILLING tests; ENGINEER kept as project-scoped extra role | S1 |
| 2B | 16 Dash modules | 1,2,3,7,13,15,16 **Done**; 6,8,10,11,12,14 Partial; 4,5,9 Missing | See PRD §6 | S2–S7 |
| 3 | 8-step low-tech onboarding | Steps 1–3 Partial | Wizard, verification, discovery, profile explanation, AI report, monitoring | S1–S6 |
| 4 | Engine ecosystem A–G | Python engines exist (tls_health, public_web, web_surface, leaked_infra, sbom, nuclei sandbox) but not connected to Dash | Worker L0 engines (http_config, email_security, dns_hygiene, ct_discovery, uptime); runner TLS + ZAP; API engine (OpenAPI inventory Schema); cloud Missing; supply chain (SBOM exists in Python) | S3, S8 |
| 5 | Engine registry + adapter contract; L0/L1/L2 tiers; investigate ZAP/Nuclei/Nmap/testssl/Trivy/Semgrep/Dependency-Check | Contract written (`ENGINE_CONTRACT.md`); tables (Schema) | Registry code, manifest validation, health; tool fit per tier documented in MARKET_RESEARCH/STANDARDS (research agent) | S3 |
| 6 | Orchestrator (17 responsibilities) + async, priorities, idempotency, retry, DLQ, per-tenant concurrency, health, timeouts, cancel, quotas | Ingestion idempotency + normalisation + dedupe **Done**; `scan_runs/jobs` (Schema) | Everything else; AI trigger (S6); dashboard update | S3 |
| 7 | Ownership, scope, per-tenant authz, **Postgres RLS**, credential encryption, API keys, audit, rate limit, worker isolation, egress, redaction, secure report access, signed URLs, SSRF list | Per-tenant authz, audit, rate limits (login/signup/admin), redaction, secure report access (Worker re-check) **Done**; SSRF primitives **Done** (`net.test.ts`) | Ownership/scope (Schema); RLS **Decided-differently** (D1 now, Hyperdrive path); encryption `DATA_KEY` (Schema); worker isolation + egress (runner, Missing); signed URLs not needed while streaming via Worker; DNS rebinding residual in Worker (documented) | S2, S3 |
| 8 | AI: correlation, prioritisation, business explanation, remediation, Q&A, change analysis, reports; cited output; no shell/network | Deterministic explainable priority **Done** (`lib/priority.ts`); Python assistant exists | All AI features in Dash | S4 (correlation), S6 |
| 9 | Normalised finding model + workflow + documented posture index | Finding model mostly **Done**; engine_id/category/confidence/refs/verification_status added (Schema); workflow statuses exist with different names | Label mapping (Detected=NEW, Triaged/Acknowledged=CONFIRMED, Fix in progress=IN_PROGRESS, Rescanned=PENDING_VERIFICATION, Resolved); posture index (methodology in POSTURE_INDEX.md, not implemented) | S4 |
| 10 | Postgres schema entities | Present in D1: users, organizations, memberships, sessions, assets, ownership_verifications, engine_registry, engine_versions, scan_profiles, scan_runs, scan_jobs, findings, finding_evidence, audit_log | Missing: roles table (roles are an enum — acceptable), subscriptions, usage_records, asset_scopes (scope is columns on assets), remediation_tasks, monitors, notifications, integrations. Cross-tenant tests exist for current tables only | S2–S7 |
| 11 | Cloud-native: React/Vite/TS/Tailwind, Hono/Workers control plane, Postgres, object storage, queue, Docker workers, LLM, Stripe | React/Vite/TS + Hono/Workers **Done** (plain CSS, not Tailwind); D1; R2 code path | Postgres (deferred), R2 in prod, runner, LLM, Stripe | S3, S6, S7 |
| 12 | Plans FREE/STARTER/PRO/BUSINESS/AGENCY; metering; no invented pricing | Plans FREE/STANDARD/ENTERPRISE + limits **Done** | Plan names per spec, usage_records, metering of scans/engine minutes/storage/AI, Stripe | S7 |
| 13 | Design: dark/light, density, Simple/Advanced, no fake metrics, marked demo env | VI/EN SPAs; demo env isolated (`ALLOW_DEMO_SEED` only in demo; seed refuses other envs) | Simple/Advanced toggle; theme parity check; no UI tests | S4 |
| 14 | Market + standards research | Owned by research agent (`MARKET_RESEARCH.md`, `STANDARDS.md`) | — | S0 |
| 15 | Phased roadmap 0–8 | Phase 0 = this doc set; Phase 1–2 Partial (tenant/admin/inventory/CSV done; MFA, OAuth, verification, discovery not) | See ROADMAP.md | S0–S8 |
| 16 | Execution rules (reuse, tests for isolation/ownership/authz/scanner safety, no third-party scans, docs in sync, no fake results) | Followed for shipped code (tests per acceptance); `apps/dash` not under git | Ownership + scanner-safety tests don't exist yet (nothing to test) | all |
| 17 | MVP definition (14 criteria) | DONE 2, PARTIAL 8, NOT STARTED 4 — see PRD §7 | Verification, discovery, safe assessments, AI | S1–S6 |

## Highest-risk gaps (order of attention)
1. No ownership gate yet — must exist and be tested **before** any engine can run (S2 before S3 execution).
2. Admin without MFA while it will soon control engines/runners (S1).
3. Runner egress/pinning not built; Worker-side rebinding residual documented.
4. Cross-tenant tests for every 0005 table.
5. Source not under version control.
