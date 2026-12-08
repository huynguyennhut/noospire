# NoosPire — roadmap (slices S0–S8)

> **Tóm tắt (VI)**
> 1. Lộ trình chia thành các lát dọc S0–S8; mỗi lát: xây → test → smoke staging → triển khai production khi chủ sở hữu duyệt.
> 2. Thứ tự ưu tiên an toàn: S1 danh tính + MFA admin, S2 xác minh sở hữu + phạm vi, rồi mới S3 engine/orchestrator/runner.
> 3. S4 trí tuệ bảo mật + Chỉ số tư thế, S5 giám sát, S6 AI, S7 thương mại (Stripe), S8 nghiên cứu cloud/API/supply chain/agent.
> 4. Mỗi lát có tiêu chí chấp nhận kiểm chứng bằng test; không lát nào "xong" khi chưa có test.
> 5. Cần chủ sở hữu cung cấp: máy Linux có Docker cho Runner; sau này tên miền noospire.com, OAuth app, Stripe, R2, khóa Claude.

Universal definition of done for every slice: `tsc` clean; `TMPDIR=$PWD/.wrangler/vitest-tmp npx vitest run` green
including new cross-tenant, authz and safety suites; SPA build; `docs/ACCEPTANCE.md` results updated; staging
deploy + scripted smoke; production deploy **only with owner approval** (health + admin login checks only, no data).
Status as of 2026-12-08 snapshot.

## S0 — Audit & research (docs only) · status: in progress
Deliverables: `docs/product/{REPO_AUDIT,PRD,ARCHITECTURE,THREAT_MODEL,GAP_ANALYSIS,ROADMAP,POSTURE_INDEX}.md` (docs agent),
`MARKET_RESEARCH.md`, `STANDARDS.md` (research agent).
Acceptance: every status claim cites a file or test; market claims cite primary sources and separate
established / market / hypothesis / differentiator / validated.
Owner inputs: none.

## S1 — Foundation gaps (Phase 1) · status: schema (0005) + contract
Scope: workspace types; roles incl. Billing Manager; email verification + password reset via pluggable mailer
(outbox default); GitHub/Google OAuth (off without ids); admin TOTP (mandatory) + passkeys + step-up; admin
password change; no public admin bootstrap.
Acceptance (WORKPLAN3 1–3):
- Signup → verification mail in outbox → verify → writes allowed; unverified → 403 `email_unverified`.
- Reset: no enumeration (always 202), reset revokes sessions.
- Admin: session without `mfa_at` can only reach `/me`, `/mfa/*`, `/logout`; TOTP + recovery code + passkey login tested;
  step-up enforced on each privileged op listed in PLATFORM_API.md; `DATA_KEY` missing → 503 on TOTP setup.
- OAuth: disabled providers return false in `/providers`; state/PKCE mismatch rejected; link only on verified matching email (mocked).
Owner inputs: `DATA_KEY` secret per env; later OAuth client ids/secrets; a mail domain to switch `MAIL_PROVIDER` off `outbox`.

## S2 — Assets, ownership, scope (Phase 2) · status: schema + contract
Scope: asset kinds DOMAIN/SUBDOMAIN/IP/CERT; ownership via DNS TXT (DoH), HTTP file, HTML meta; 7-day re-check;
CT + DNS discovery → PENDING_APPROVAL; scope decisions; OpenAPI import → endpoints; onboarding wizard.
Acceptance (WORKPLAN3 4–5, 9):
- Exact-match verification; spoof cases fail (token in other TXT/body text, cross-host redirect, HTTP proof for parent).
- Parent inheritance only via DNS TXT; revoke → assets UNVERIFIED; re-check failure → FAILED + audit.
- Discovery never creates names outside the verified domain; wildcards stripped; ≤ 500 per run; all mocked (no crt.sh in tests).
- Cross-tenant 404 for ownership, scope, endpoints.
Owner inputs: none (works on workers.dev).

## S3 — Engine foundation + orchestrator + runner (Phase 3) · status: schema + contract
Scope: registry/versions/profiles; orchestrator checks; D1 lease queue with backoff/DLQ/cancel; Worker L0 engines
(http_config, email_security, dns_hygiene, ct_discovery, uptime); runner package (`runner/`) reusing Python engines,
`ssrf.py` lists, `process_safety.py`; Docker compose with egress policy and a local lab; runner API; admin
engines/runners/jobs pages; rescan verification.
Acceptance (WORKPLAN3 6–8, 10):
- Scan refused for unverified / out-of-scope / missing consent / over concurrency / over quota (each a test).
- QUICK profile end-to-end in Worker with mocked targets → normalised findings + evidence.
- Rescan with issue fixed → VERIFIED_FIXED + RESOLVED; imported findings untouched.
- Runner leases only advertised engines; can't complete another runner's or org's job; expired leases requeue.
- Runner `pytest runner/tests` against the lab; SSRF denials (private v4/v6, metadata, rebinding, redirect) observed inside the container.
- Engine enable/disable and runner create require step-up and are audited.
Owner inputs: **a Linux host with Docker** for the runner (staging first); approval of the first engine set (TLS, ZAP baseline passive).

## S4 — Security intelligence (Phase 4) · status: partial (findings, workflow, priority, reports exist)
Scope: spec workflow labels; cross-engine correlation (same asset + CWE/location); `remediation_tasks`; Posture Index
per `POSTURE_INDEX.md`; Simple/Advanced toggle.
Acceptance: correlation never merges across orgs/assets; index shows "Not assessed" for categories without fresh
engine data (test); index version stored with each snapshot; UI mode doesn't change API permissions.
Owner inputs: sign-off on index weights and wording ("not proof of security").

## S5 — Monitoring (Phase 5) · status: partial (source freshness only)
Scope: `monitors` with cron schedules; change detection (new subdomain, cert expiry window, header regression);
notifications (email/Telegram/webhook) with per-org settings; posture trend from stored snapshots.
Acceptance: scheduled run respects quotas and ownership re-check; change events deduplicated; webhook URLs pass
`safeFetch` rules; trend uses only real snapshots.
Owner inputs: mail domain for email delivery; Telegram bot token if wanted.

## S6 — AI layer (Phase 6) · status: not started in Dash
Scope: Claude API from the Worker with structured output over stored evidence; explanation, remediation, Q&A, change
analysis, report narrative; BYO key encrypted; metered.
Acceptance: every answer cites finding/evidence ids that exist in the same org (server-validated); no network/shell
tools; no key → explicit "AI unavailable" (never a fabricated answer); prompt-injection fixtures in evidence don't
change behaviour; usage recorded.
Owner inputs: platform Claude API key (secret) and monthly budget cap.

## S7 — Commercial (Phase 7) · status: plan + limits only
Scope: `subscriptions`, `usage_records` (assets, scans, engine minutes, storage, AI tokens); plans
FREE/STARTER/PRO/BUSINESS/AGENCY as limits; Stripe Checkout + webhooks; agency parent → client workspaces; billing
page for BILLING role.
Acceptance: webhook signature verified; idempotent webhook handling; usage can't be written cross-tenant; BILLING
role sees no security data (test); pricing absent until cost analysis.
Owner inputs: Stripe account + keys; pricing decision after cost analysis.

## S8 — Advanced ecosystem (Phase 8) · status: research only
Cloud (AWS/Azure/GCP read-only roles), API security beyond inventory, supply chain (reuse `sbom.py`, Trivy, Semgrep),
customer-deployed agent for internal networks (separate authorization), MSP features. Deliverable: research docs and
threat models before any code.
Owner inputs: decision on which integration first, based on customer interviews.

## Dependencies
```
S1 (MFA, verification) ─┐
S2 (ownership/scope) ───┼─► S3 (engines/runner) ─► S4 (intel, index) ─► S5 (monitoring) ─► S6 (AI)
                        └──────────────────────────────────────────────────────────────► S7 (commercial)
```
Hard rule: no engine executes against a target before S2's ownership + scope gate is implemented and tested.

## Owner inputs summary
| Needed for | Input |
| --- | --- |
| S1 | `DATA_KEY` secrets (staging, production) |
| S3 | Linux host with Docker (runner), egress firewall permission |
| S1/S5 | `noospire.com` on Cloudflare + mail sending (SPF/DKIM/DMARC) |
| S1 | GitHub/Google OAuth apps |
| S6 | Claude API key + budget |
| S7 | Stripe account; pricing decision |
| Storage | Enable R2 for staging/production |
| Hygiene | Approve committing `apps/dash` to git |
