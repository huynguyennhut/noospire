# NoosPire — threat model (STRIDE)

> **Tóm tắt (VI)**
> 1. Phân tích STRIDE cho từng thành phần: Dash Worker, Admin Worker, D1, Runner, token ingestion, token runner, lớp AI, email.
> 2. Rủi ro lớn nhất của sản phẩm là bị lợi dụng để quét mục tiêu không thuộc sở hữu; biện pháp: xác minh sở hữu chính xác, phạm vi được duyệt, kiểm tra lại ở Runner, giới hạn egress.
> 3. Cô lập tenant hiện chỉ ở tầng ứng dụng nhưng đã có test 404 chéo tenant; RLS Postgres là bước sau.
> 4. Rủi ro còn lại đã ghi nhận: DNS rebinding giữa kiểm tra DoH và `fetch()` của Worker (không ghim IP được); Runner phải ghim IP.
> 5. Mỗi biện pháp có trạng thái: đã làm + có test / đã làm chưa test / kế hoạch — không tính là xong nếu chưa có test.

Status: **IT** implemented + tested (local vitest, 2026-12-08: 107/107) · **I** implemented, no automated test ·
**S** schema/contract only · **P** planned. Nothing here is validated on staging/production unless stated.

## 1. Assets to protect
Tenant findings/evidence/reports; credentials (passwords, session/CSRF, `nst_` source tokens, future `nrn_`
runner tokens, TOTP secrets, OAuth secrets, BYO AI keys, `DATA_KEY`); ownership state (who may assess what);
platform reputation (NoosPire must never become a scanning-as-a-service for attackers); availability of
customer targets (no DoS); admin authority.

## 2. Trust boundaries
```
 browser ──(1)── Dash Worker ──(3)── D1 ──(3)── Admin Worker ──(2)── admin browser
 CI / self-hosted ──(4: nst_)──┘   │                          
 runner ──────────(5: nrn_)────────┘   Worker/runner ──(6)── target hosts (verified, in scope)
 Worker ──(7)── Claude API          Worker ──(8)── mail provider / OAuth providers / DoH / crt.sh
```

## 3. STRIDE per component
### 3.1 Dash Worker (tenant API + SPA)
| | Threat | Mitigation | Status |
| --- | --- | --- | --- |
| S | Session theft / credential stuffing | HttpOnly cookie, hashed session ids, 12 h expiry, login rate limit 10/15 min per email hash, signup rate limit per IP | IT (`tenancy`, `lifecycle`) |
| S | Account takeover via unverified email / OAuth linking | Email verification gate (`email_unverified`), OAuth link only on verified matching email | S (S1) |
| T | CSRF on state-changing calls | Double-submit token on POST/PUT/PATCH/DELETE (cookie is SameSite=Lax) | IT |
| T | Client-supplied `org_id`/`project_id` | Org from URL + membership only; project scoping returns 404 | IT |
| R | Denying a status change / exception | `audit_log` with actor + time on every mutation; finding_events | IT (flow3, audit tests) |
| I | Cross-tenant reads | `requireOrg` 404, `org_id` predicates, report download re-check | IT (`tenancy` cross-tenant suite) |
| I | Secrets in evidence/errors/audit | `redact()` before storage | IT (redaction tests) — `nrn_`/OAuth codes not yet in rules (P) |
| D | Oversized imports, report floods | Body caps (5 MB / plan), `quota_reports` per day | IT (`quota`) |
| D | Scan floods | per-org concurrency, `max_scans_per_day` | S |
| E | Role escalation (ADMIN grants OWNER, engineer resolves) | RBAC matrix (IT: RBAC suite + flow3); last-OWNER / ADMIN-cannot-grant-OWNER guards in `routes/members.ts` | IT for matrix; I for last-OWNER guard (no test found) |
| E | Org PENDING/SUSPENDED still writing | Lifecycle gate in `requireOrg` | IT (`lifecycle2/3`) |

### 3.2 Admin Worker
| | Threat | Mitigation | Status |
| --- | --- | --- | --- |
| S | Password-only admin compromise | Mandatory TOTP / passkey; recovery codes hashed | S (S1) |
| S | Tenant cookie replayed on admin | Separate cookie name/table; 401 cross-use | IT (`admin1`) |
| S | Admin login brute force | 5 failures / 15 min per email hash → 429; same 401 for non-admins | IT (`ratelimit`, `admin1`) |
| T | CSRF | `x-csrf-token` + SameSite=Strict | IT |
| R | Untraceable privileged ops | `platform_audit` with reason | IT (`audit`) |
| I | Admin reading customer evidence/secrets | Data minimisation; no admin route to findings/reports | IT (`admin5` canary test) — but D1 binding is full-access (code-enforced only) |
| E | SUPPORT mutating; self-disable; removing last SUPERADMIN | Role check; self guards | IT except last-SUPERADMIN (I) |
| E | Stolen live session used for privileged ops | Step-up within 10 min for approve/suspend/plan/disable/grants/engine/runner | S (S1) |
| E | Public admin bootstrap | Only `scripts/bootstrap-platform-admin.mjs` (SQL via wrangler) | I |

### 3.3 D1 (shared by both Workers)
| | Threat | Mitigation | Status |
| --- | --- | --- | --- |
| T/I | Missing `org_id` predicate in new code | Tenancy tests per new table; `tdb` helper; later Postgres RLS | IT for existing tables; P for helper/RLS |
| T | Migration damage in prod | Export backup + Time Travel before `migrations apply`; owner approval | I (DEPLOY.md process) |
| I | Hashes leaked | Passwords PBKDF2 (100k — below current OWASP guidance), tokens SHA-256, TOTP AES-GCM with `DATA_KEY` | IT (passwords/tokens); S (TOTP) |
| D | DB size from report blobs | Retention purge; R2 move | I (purge not asserted) / P |

### 3.4 Runner (data plane)
| | Threat | Mitigation | Status |
| --- | --- | --- | --- |
| S | Fake runner leasing jobs | `nrn_` token hashed, admin-created, disable switch | S |
| T | Runner reports findings for another org/asset | Completion keyed to job row; lease holder check | S (acceptance 8 planned) |
| T | Compromised runner image | Pinned base images + digests, SBOM, read-only FS, no Docker socket, non-root | P |
| I | Runner exfiltrates other jobs' data | Lease returns only the job input it holds; no tenant DB access | S |
| D | Runner used to DoS targets | Engine rate limits (rps, max_requests, timeout), per-org concurrency | P |
| E | Scanner escape to host / internal network | Container isolation, rlimits (`process_safety.py`), egress firewall denying private ranges, pinned DNS | P (`process_safety` exists in Python, not wired) |

### 3.5 Ingestion tokens (`nst_`)
Bearer, hashed, project-scoped, rotate/revoke, refused for non-ACTIVE orgs, cannot target another org's asset,
byte caps, idempotency. Status: **IT** (`tenancy`: token cross-org, rotate/revoke, project limits; `lifecycle3`).
Residual: tokens are long-lived until revoked (P: optional expiry + last-used alerts).

### 3.6 Runner tokens (`nrn_`)
Shown once, hashed, platform-level (not tenant), heartbeat-tracked, disable in admin with step-up. Leak impact is
high (can lease any tenant's RUNNER jobs and see their targets) → keep runner count small, alert on unknown IP /
missed heartbeat, rotate on suspicion. Status: **S**.

### 3.7 AI layer
| Threat | Mitigation | Status |
| --- | --- | --- |
| Prompt injection via scanned content (page titles, headers in evidence) | Evidence passed as quoted data; no tools; structured output validated; answers must cite existing finding/evidence ids (server checks ids exist in the org) | P |
| Fabricated CVEs / "fixed" claims | Output schema requires refs from stored data; "verified fixed" only from engine rescans, never from AI | P |
| Cross-tenant leakage in context | Context built from one org's rows via tenant helper | P |
| Key leakage | Platform key as Worker secret; BYO key AES-GCM; never logged | P (Python `ai_assistant.py` rules exist) |
| Cost abuse | Per-org AI token metering + quota | P |

### 3.8 Mail
| Threat | Mitigation | Status |
| --- | --- | --- |
| Token leakage in outbox views | Tokens masked in admin outbox | S |
| Account enumeration via reset | Always 202 | S |
| Spoofed NoosPire mail | Real sending off until a domain with SPF/DKIM/DMARC exists | S |
| Mail used to spam third parties | Verification/reset only to the account email; resend rate limit | S |

## 4. Cross-cutting threats
### 4.1 Tenant isolation
All tenant data has `org_id`; tenant derived from session membership, never from the client; 404 (not 403) for
foreign objects. **IT** for 0001–0004 tables (`tenancy.test.ts`). Every 0005 table (ownership, scope, scans, jobs,
evidence, api_endpoints) needs its own cross-tenant suite before release (planned `tenancy3.test.ts`).

### 4.2 SSRF and unsafe target resolution
Worker (`worker/lib/net.ts`, **IT** in `net.test.ts`): http(s) only, default ports, no userinfo, hostname syntax +
reserved suffixes, IPv4/IPv6 private/loopback/link-local/metadata/CGNAT/ULA/6to4/Teredo/NAT64-embedded checks, all
A/AAAA must be public, every redirect hop re-checked against `allowHosts`, ≤ 5 hops, timeout, body cap.
**Residual risk (documented in `net.ts`):** a Worker cannot pin the IP used by `fetch()`; between the DoH check and
Cloudflare's own resolution a rebinding DNS server can switch answers. Impact is bounded because Workers' egress
cannot reach a customer's private network or cloud metadata, but the check cannot be treated as rebinding-proof.
Mitigations: keep Worker engines L0 and read-only; low TTL answers are a signal to defer to the runner; the runner
**must pin** (connect to the vetted IP with SNI/Host = hostname, as `tls_health.py`/`public_web.py` do) and enforce
egress at the network layer. Note `SSRFProtector.create_safe_client` (Python) does not pin — do not use it in the runner.

### 4.3 Scanner abuse (assessing non-owned targets)
Controls in order: ownership VERIFIED (or INHERITED via DNS TXT on the parent) → scope IN_SCOPE (discovered assets
start PENDING_APPROVAL) → L1 consent text version recorded per run → orchestrator re-check at job creation → runner
re-checks `allow_hosts` per request → periodic ownership re-check (7 days) revokes. No L2, no brute force, no
destructive templates, no SQLmap in the SaaS. Status: **S** (all orchestration is schema/contract only today).
Abuse signals to build: many verification attempts on unrelated domains, signups from disposable mail, scans of
high-profile hosts → admin review queue (P).

### 4.4 Ownership-verification spoofing
| Attack | Mitigation | Status |
| --- | --- | --- |
| Token anywhere in a page/TXT (substring) | Exact match: TXT value `noospire-verification=<token>`, file body equals token (trimmed), meta parsed from `<head>` | S — note Python `verify_ownership_challenge` uses substring match; don't port |
| Redirect from victim host to attacker host serving the token | `safeFetch` allowHosts = [exact host]; cross-host redirect stops | IT for safeFetch; S for verification |
| Proving parent domain via HTTP on a subdomain/shared host | HTTP/meta prove only the exact host; inheritance only via DNS TXT | S |
| User-generated content hosts (e.g. shared platforms) | Block-list for multi-tenant hosting suffixes (P); scope approval by a human | P |
| Expired control (domain sold) | Re-check every 7 days → FAILED → UNVERIFIED | S |
| Admin override | Not offered in SaaS (Python has `ADMIN_OVERRIDE`) | S |
| Token reuse across orgs | Token per verification row, org-bound | S |

### 4.5 Supply chain
npm deps (hono, zod, pdf-lib, react…) via lockfile (`package-lock.json`); runner images and scanner binaries
(ZAP, Nuclei, testssl, Trivy) pinned by digest/checksum, templates curated and hashed (pattern in
`native_nuclei.py` `_verify`). Planned: `npm audit`/OSV in CI, Dependabot-style updates, SBOM of runner image.
Status: lockfile I; rest P. `apps/dash` is not yet under git, which weakens change review (REPO_AUDIT §3).

### 4.6 Secrets
Worker secrets via `wrangler secret`; `.dev.vars` git-ignored; no secrets required today. Bootstrap passwords via
env, never argv; generated SQL deleted after use (DEPLOY.md). Tokens shown once and stored hashed. `DATA_KEY`
rotation procedure: P. Redaction of known token shapes before storage: IT.

## 5. Open items (owner-visible)
1. Implement + test MFA/step-up before exposing engine/runner admin (S1 before S3 admin).
2. Tenancy suite for every 0005 table.
3. Runner egress firewall + pinning tests inside the container (lab only).
4. Add `nrn_` and OAuth code patterns to `redact.ts`.
5. Abuse-signal review queue for verification/scan patterns.
