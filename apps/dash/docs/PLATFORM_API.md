# NoosPire platform API — slices S1–S3 (contract)

Conventions, errors and pagination are as in API.md. Every tenant route lives under
`/api/orgs/:orgId/…` behind `requireSession` + `requireOrg`. Use `requirePerm`, `projectFilter`
and `requireProject` (404 for out-of-scope objects), `audit()`, and redact before storing.
Seam files: `worker/lib/net.ts` (DoH, IP classes, `safeFetch`) and `migrations/0005_platform_foundation.sql`.

## S1 Identity (owner: identity)
Dash (`worker/routes/auth.ts`):
- Signup now sends a verification email (mailer). Unverified users can sign in but every
  org write returns 403 `email_unverified` (add the check in `requireOrg` behind a small helper).
  `POST /api/auth/verify-email {token}` · `POST /api/auth/resend-verification` (rate limited).
- `POST /api/auth/password/forgot {email}` → always 202 (no enumeration) · `POST /api/auth/password/reset {token,password≥12}`
  revokes all of the user's sessions.
- `POST /api/auth/password/change {current,new}` (session).
- OAuth: `GET /api/auth/oauth/:provider/start` → 302 (state + PKCE in a signed short cookie);
  `GET /api/auth/oauth/:provider/callback`. Providers GITHUB and GOOGLE are enabled only when
  their client id + secret env vars exist. Link to an existing user only when the provider email
  is verified and matches; otherwise create a user (email_verified_at set).
  `GET /api/auth/providers` → `{github:boolean, google:boolean}`.
- Signup body gains `workspace_type: PERSONAL|BUSINESS|AGENCY` (PERSONAL needs no company fields).
Mailer (`worker/lib/mailer.ts`): `sendMail(env, {to, template, vars})` writes `mail_outbox`.
Provider `outbox` (default) keeps the row QUEUED; `resend` posts to the Resend API with `RESEND_API_KEY`.
Templates in VI + EN. Links use `DASH_URL`.

Admin (`worker/admin/routes/auth.ts`, `worker/admin/lib.ts`):
- Login is step 1. If the admin has TOTP enabled → `{mfa_required:true}` and the session has
  `mfa_at` NULL. `POST /api/auth/mfa/verify {code | recovery_code}` sets `mfa_at`.
  If TOTP is not enabled yet → `{mfa_enroll_required:true}`.
  A session without `mfa_at` may call only `/api/auth/me`, `/api/auth/mfa/*` and `/api/auth/logout`;
  everything else returns 403 `mfa_required`.
- `POST /api/auth/mfa/totp/setup` → `{otpauth_uri, secret}` (secret encrypted at rest with DATA_KEY,
  lib/crypto.ts AES-GCM) · `POST /api/auth/mfa/totp/confirm {code}` → `{recovery_codes:[10]}` (shown once).
- Passkeys (WebAuthn, plane ADMIN): `POST /api/auth/passkey/register/options|verify`,
  `POST /api/auth/passkey/login/options|verify`. A passkey login counts as MFA.
  Implement verification with WebCrypto (ES256 + RS256); no new dependency unless unavoidable.
- Step-up: privileged mutations (org approve/reject/suspend, plan, user disable, admin grant/revoke,
  engine enable/disable, runner create) require `step_up_at` within 10 min, else 403 `step_up_required`.
  `POST /api/auth/step-up {password, code}`.
- `POST /api/auth/password/change`. `GET /api/admin/mail-outbox` (SUPERADMIN; tokens in bodies masked).
- Without DATA_KEY the admin worker refuses TOTP setup with 503 `data_key_missing` (tests bind one).

## S2 Assets, ownership, scope, discovery (owner: assets)
- Asset types gain DOMAIN, SUBDOMAIN, IP_ADDRESS, CERTIFICATE. New columns:
  verification_status, verified_via, scope_status, parent_asset_id, discovered_by.
- `POST /ownership` (ownership.manage) `{asset_id, method: DNS_TXT|HTTP_FILE|HTML_META}`
  → `{id, hostname, method, token, instructions:{vi,en}, record?:{name:"_noospire-challenge.<host>", type:"TXT", value:"noospire-verification=<token>"}, url?: "https://<host>/.well-known/noospire-verification.txt", meta?: '<meta name="noospire-verification" content="<token>">'}`
- `POST /ownership/:id/check` → runs the check (DoH for TXT; `safeFetch` with allowHosts=[host] for file/meta;
  file body must equal the token exactly, trimmed; meta parsed from ≤ 256 KB of HTML `<head>`).
  On success: VERIFIED, asset `verification_status=VERIFIED`, and subdomain/web/API assets under a verified
  DOMAIN become `INHERITED`. HTTP methods prove only the exact host, never its parent domain.
  Rate limit 10 checks / hour / verification.
- `GET /ownership?asset_id` · `DELETE /ownership/:id` (REVOKED → affected assets UNVERIFIED).
- Cron re-check: VERIFIED rows with `recheck_due_at` past are re-checked every 7 days; on failure → FAILED, assets UNVERIFIED, audit + notification.
- Discovery `POST /discovery/run {asset_id}` (scan.run; DOMAIN must be VERIFIED). Certificate Transparency via crt.sh
  (`safeFetch` allowHosts ['crt.sh'], ≤ 2 MB, timeout) + DNS A/AAAA/CNAME for each name. New names under the
  verified domain become SUBDOMAIN assets with `scope_status=PENDING_APPROVAL` and `discovered_by='ct_discovery'`.
  Names outside the domain are ignored. Wildcards are stripped. Capped at 500 new names per run.
- `GET /scope/pending` · `POST /scope/decide {asset_ids[], decision: IN_SCOPE|OUT_OF_SCOPE}` (scope.approve), audited.
- `POST /assets/:id/openapi` (asset.write; API asset) body = OpenAPI 3.x JSON or YAML ≤ 2 MB → api_endpoints upsert
  `{created, updated}`. Never fetches remote `$ref`s. `GET /assets/:id/endpoints`.
- Onboarding (web): website URL → create DOMAIN + WEB asset → verification instructions with copy buttons and
  "Kiểm tra" → discovery → scope approval list → choose a scan profile (S3) with plain-language explanation.

## S3 Engines, orchestrator, runner (owner: orchestrator, runner)
Engine contract: see ENGINE_CONTRACT.md.
- `GET /scan-profiles` (public to members) · `GET /engines` (member view: id, name, category, tier, health, enabled).
- `POST /scans` (scan.run) `{asset_id, profile_id, consent?: {accepted:true, text_version}}`, header `Idempotency-Key` optional.
  Orchestrator checks, in order:
  1. org ACTIVE; asset in project scope;
  2. asset VERIFIED or INHERITED, and scope_status IN_SCOPE (`ownership_required` / `scope_required`, 409);
  3. profile max_tier ≥ L1 needs consent (`consent_required`, 422);
  4. per-org concurrency (max 2 running runs; `concurrency_limit`, 429);
  5. quota `max_scans_per_day` (new limit key, default 20; `quota_scans`, 429);
  6. engines = profile.engines ∩ enabled registry ∩ engines supporting the asset type.
  It then creates the scan_run and one scan_job per engine (execution WORKER|RUNNER) and returns `{run}`.
- `GET /scans?asset_id&status` · `GET /scans/:id` (jobs, summary, findings count) · `POST /scans/:id/cancel` (scan.cancel).
- Worker execution: the cron (every minute in staging/prod; extend triggers) leases WORKER jobs (lease 120 s),
  runs the engine with the job input and maps output to findings through the ingest core.
  Source: one auto-created system source per org, kind ENGINE, `engine:<id>`. Fingerprint is the engine's stable id.
  It then marks SUCCEEDED/FAILED with backoff 1, 5, 25 min, and DEAD after max_attempts.
  Run status: SUCCEEDED when all jobs succeeded, PARTIAL when some did, FAILED when none did.
- Rescan verification: when a run of engine E on asset A succeeds, open findings from E on A that are absent and were
  previously detected by E get `verification_status=VERIFIED_FIXED` and status RESOLVED (event "not detected by
  E in run R"). Findings present again get STILL_PRESENT. Imported (non-engine) findings are never touched.
- Runner API (`/api/runner/v1/*`, `Authorization: Bearer nrn_<prefix>_<secret>`, no session):
  - `POST /heartbeat {version, engines:[manifest…]}` → upserts engine_registry / engine_versions (execution RUNNER).
  - `POST /lease {engines:[ids], max:1..4}` → jobs with input incl. `allow_hosts`, `resolved_policy`, `limits`.
  - `POST /jobs/:id/progress` · `POST /jobs/:id/complete {status, findings:[normalized], evidence:[...], summary}`.
    Findings go through the same ingest core, keyed to the job's org/asset, so the runner can never choose org or asset.
  - A lease is valid only for the runner holding it. Expired leases return to QUEUED.
- Admin (`worker/admin/routes/engines.ts`, `runners.ts`, `jobs.ts`): registry list/detail with manifest and versions,
  enable/disable (step-up), runners create (token shown once) / disable, jobs list with filters, retry DEAD, cancel.
- L0 engines in the Worker (`worker/engines/*.ts`, each exports `manifest` + `run(input, ctx)`):
  - `http_config`: headers (HSTS, CSP, XFO/frame-ancestors, XCTO, Referrer-Policy, Permissions-Policy),
    cookies (Secure/HttpOnly/SameSite), http→https redirect, server banner disclosure.
  - `email_security`: SPF (presence, `+all`/`?all`, >10 lookups estimate), DMARC (p=none, rua), MX, MTA-STS
    (TXT + policy file via safeFetch), TLS-RPT, DKIM for org-configured selectors.
  - `dns_hygiene`: CAA, dangling CNAME hint (CNAME to a known takeover-prone suffix with NXDOMAIN target),
    NS count, DNSSEC (AD flag via DoH `do=1`).
  - `ct_discovery` (used by discovery; also a profile engine).
  - `uptime`: status and latency, stored as a monitor sample rather than a finding unless down.
- Profiles (seeded by migration 0006):
  - QUICK: L0 http_config, email_security, dns_hygiene.
  - STANDARD: QUICK + runner tls_scan + zap_baseline (L1, consent).
  - ADVANCED: STANDARD + nuclei_safe (L1, curated non-intrusive templates; consent). No L2 profile until authenticated testing exists.

## S4 Intelligence, remediation, posture (owner: intel)
Migration `0013_intel.sql`. New RBAC actions: `intel.read`, `posture.read`, `task.read` (all read roles incl.
AUDITOR/ENGINEER), `task.work` (ANALYST, ENGINEER; OWNER/ADMIN via all), `task.manage` (ANALYST; OWNER/ADMIN).
Re-check additionally requires `scan.run`. New audit actions: task.create, task.update, task.assign, task.recheck,
task.recheck_result, user.preference; platform audit `intel.sync`. Events: `intel.match`, `intel.kev_added`,
`task.assigned`, `recheck.requested`, `recheck.completed`.
- Technology inventory: post-ingest hook (`worker/lib/techinv-hook.ts`) on SUCCEEDED http_config / nuclei_safe /
  zap_baseline results → `asset_technologies`. Versions are stored only when literally observed.
- `GET /intel/technologies?asset_id` · `GET /intel/matches?asset_id` · `GET /intel/news?days=30` ·
  `GET /intel/advisories/:id` (global advisory + this org's matches). Matches are VERSION (inside an affected range,
  confidence MEDIUM) or PRODUCT (KEV product with no usable version: INFO/LOW finding "Cần xác minh / needs
  verification", never kev=1 and never a claim that the asset is vulnerable). Findings: category INTEL,
  engine_id `intel_match`, via the ingest core, with CVE/KEV/EPSS/URL refs.
- `GET /tasks` · `GET /tasks/assignees` · `POST /tasks` (task.manage) `{finding_ids, title?, assignee_user_id?, due_at?, note?}`
  (due = earliest finding due or SLA of worst severity) · `POST /tasks/check-request` (task.work)
  `{finding_ids, analyst_user_id, note?}` · `GET /tasks/:id` · `PATCH /tasks/:id` `{status?, assignee_user_id?, due_at?, note?}`
  (manage, or assignee/creator with task.work for status/note) ·
  `POST /tasks/:id/recheck` `{finding_id?, consent?}` → 202. Applies every createRun gate (org active, ownership,
  scope, engine enabled, asset type, L2 refused, L1 consent, concurrency 429 `concurrency_limit`, daily quota 429
  `quota_scans`); runs only the finding's engine (trigger RESCAN): WORKER engines run immediately, RUNNER engines
  queue. Imported findings → 422 `not_rescannable`. The result (FIXED / STILL_PRESENT / INCONCLUSIVE / FAILED) is
  settled by the cron and on read.
- `GET /posture` · `GET /posture/assets/:assetId` · `GET /posture/history?days=90` · `GET|PUT /posture/prefs`
  `{ui_mode: SIMPLE|ADVANCED}`. See product/POSTURE_INDEX.md.
- Admin: `GET /api/admin/intel` (feed status) · `POST /api/admin/intel/sync` `{feed: kev|epss|osv|nvd|match|all, reason}`
  (SUPERADMIN + step-up, platform-audited).
- Cron (*/15, `worker/routes/jobs.ts` steps `intel`, `rechecks`, `posture_snapshots`): KEV every 6 h, EPSS/OSV/NVD
  every 24 h; fetches use `feedFetch` (https:443 only, exact allowHosts www.cisa.gov / api.first.org / api.osv.dev /
  services.nvd.nist.gov, public-DNS check, redirects re-validated, size caps, ETag/If-Modified-Since).
  Vars: `INTEL_FEEDS` (`off` disables; demo needs `true`), secret `NVD_API_KEY` (optional; NVD skipped without it).

## 0014 Unified sign-in and Telegram bot access (tenant)

- `GET /api/auth/me` adds `platform_admin: {role, url} | null`.
- `POST /api/auth/sso/admin` (session; platform admins only, else 403) → `{url}` = `ADMIN_URL/sso#code=…`. Code: 60 s, single use, plane-bound.
- `POST /api/auth/sso/consume {code}` (public) → dash session for a code minted by the admin plane (`/sso/dash`).
- `GET /api/orgs/:orgId/notifications/bot-access` → `{access: {state: NONE|ISSUED|ACTIVE|REVOKED, key_prefix, issued_at, activated_at, …}}`.
- `POST /api/orgs/:orgId/notifications/bot-access/activate {key}` (integration.manage) → ACTIVE; wrong key 400 `invalid_bot_key`; 5 failures / 15 min → 429.
- Bot gate: without an ACTIVE key only `/start /help /link /unlink /org /lang` work.
- Technical report (`kind: TECHNICAL`) follows a pentest-report structure (cover, document control, executive summary, scope & RoE, methodology, risk rating, findings summary NP-xxx, detailed findings with impact/repro/evidence/remediation/references, limitations, appendices A–E; INFO findings are listed in appendix E only).

## 0015 Automation, scan-all batches, engine selection, vulnerability report

- `POST /api/orgs/:orgId/scans` accepts `engines?: string[]` — a subset of the profile's engines (422 `no_engines` otherwise). Never widens a profile or tier.
- `GET /api/orgs/:orgId/automation` (scan.read) → `{automation, intervals, scannable_assets, max_scans_per_day, last_batch}`.
- `PUT /api/orgs/:orgId/automation` (monitor.manage) `{scan_enabled, interval_hours: 3|6|12|24|168, profile_id, engines?, consent?, news_enabled, news_min_cvss?}`; L1 profiles need consent.
- `POST /api/orgs/:orgId/scan-batches` (scan.run) `{profile_id, engines?, consent?, asset_ids?}` → 201; 409 `batch_active`; 422 `no_assets`. The cron queues assets through `createRun` (all gates; ≤2 concurrent; stops on `quota_scans`).
- `GET /scan-batches`, `GET /scan-batches/:id` (with results), `POST /scan-batches/:id/cancel` (scan.cancel).
- `GET /api/orgs/:orgId/findings/:id/bug-report?format=pdf|md` (finding.read) — English single-finding report (CVSS v3.1, CWE/OWASP, read-only reproduction, redacted evidence, impact, remediation, references, timeline).
- News auto-check: new CISA KEV advisories + advisories matched to the org go to linked Telegram chats (bot key ACTIVE, intel.read).
- Telegram webhook: each `update_id` is processed once (0016); re-deliveries answer `{ok: true, duplicate: true}`.

## 0017 Manual ownership verification

- `GET /api/orgs/:orgId/ownership/manual-requests` (asset.read) — the org's requests.
- `POST /api/orgs/:orgId/ownership/manual-requests` (ownership.manage) `{asset_id, reference, note?, contact?}` → 201; DOMAIN/WEB/API with a public hostname; one PENDING per asset (409 `request_pending`); 20/day. SUPERADMINs are told by Telegram + mail.
- `POST /api/orgs/:orgId/ownership/manual-requests/:id/cancel` (ownership.manage).
- Approval (admin plane) records a time-limited `ADMIN_ATTESTATION`; the requester is told by mail + Telegram. A pending request never grants scan capability.
- Dash: floating AI assistant (bottom-right on every org page) using `POST /ai/ask` and `POST /ai/findings/:id/explain`.
