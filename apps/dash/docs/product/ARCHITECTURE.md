# NoosPire — architecture

> **Tóm tắt (VI)**
> 1. Control plane = 2 Cloudflare Worker (Dash cho tenant, Admin cho chủ nền tảng) dùng chung D1; data plane = Runner Docker tự host, kéo job qua HTTPS.
> 2. Hàng đợi là bảng `scan_jobs` trong D1 với lease/heartbeat/backoff/dead-letter; engine L0 thụ động chạy ngay trong Worker, engine nhị phân (TLS, ZAP, Nuclei) chạy trong Runner.
> 3. Mọi truy cập dữ liệu đi qua helper có `org_id` để sau này chuyển sang Postgres + RLS qua Hyperdrive theo lộ trình cụ thể (mục 7).
> 4. Báo cáo lưu trong D1 (`report_blobs`) hiện tại, chuyển sang R2 riêng tư khi bật; email/OAuth cấu hình qua biến môi trường, mặc định tắt.
> 5. Trạng thái: phần ingestion/tenant/admin đã chạy và có test; orchestrator, runner, engine registry mới ở mức schema + hợp đồng.

Status legend: **[built]** implemented + tested locally · **[schema]** migration/contract only · **[planned]**.

## 1. System context
```
                     Internet users                                   Founder-admin
                          │                                                │
            https://noospire-dash.noosguard.workers.dev     https://noospire-admin.noosguard.workers.dev
                          │                                                │
          ┌───────────────▼──────────────┐                ┌────────────────▼─────────────┐
          │ Dash Worker (Hono) [built]   │                │ Admin Worker (Hono) [built]  │
          │  static SPA web/dist         │                │  static SPA admin-web/dist   │
          │  /api/auth /api/orgs/:org/*  │                │  /api/auth /api/admin/*      │
          │  /api/ingest/v1 (nst_ token) │                │  MFA/step-up [schema]        │
          │  /api/runner/v1 (nrn_) [plan]│                └──────────────┬───────────────┘
          │  cron: */15 [built]          │                               │
          │  L0 engines + orchestrator   │                               │
          │  [schema/planned]            │                               │
          └──────┬───────────────┬───────┘                               │
                 │ D1 binding    │ fetch (safeFetch, DoH)                │ D1 binding
          ┌──────▼───────────────┴───────────────────────────────────────▼──┐
          │ D1 (one DB per env): tenants, findings, audit, scan_jobs queue,  │
          │ report_blobs. R2 private bucket [planned for staging/prod]       │
          └──────▲───────────────────────────────────────────────────────────┘
                 │ HTTPS pull: heartbeat / lease / progress / complete
          ┌──────┴────────────────────────────────────┐       egress-filtered
          │ NoosPire Runner (Docker host) [planned]    │──────► owner-verified
          │  Python engine core (backend/app/engines)  │        public targets only
          │  ZAP baseline, testssl/tls_health, Nuclei  │
          └────────────────────────────────────────────┘
   CI/CD + self-hosted NoosPire (dash_push.py) ──► /api/ingest/v1 [built]
```

## 2. Control plane
- **Dash Worker** (`worker/index.ts`): tenant API + SPA. Middleware order: `secureHeaders` → `requireSession`
  (cookie + CSRF on unsafe methods) → `requireOrg` (membership-resolved `OrgContext`, lifecycle gate) → route
  (`requirePerm`, `projectFilter`, `requireProject`, `audit`, `redact`). [built]
- **Admin Worker** (`worker/admin/index.ts`): separate Worker, cookie (`na_session`, SameSite=Strict), session
  table and SPA; only `platform_admins`; `platform_audit`; data minimisation. [built] MFA (TOTP + WebAuthn),
  step-up for privileged ops, engine/runner/job admin. [schema]
- **Shared library** (`worker/lib/*`) is imported by both Workers; there is no service-to-service call.
- **Cron** (`scheduled`): late sources, exception expiry, digests, retention, `job_runs`. [built]
  Planned additions: lease + run WORKER jobs, lease reaper, ownership re-check, monitors (trigger → `* * * * *`).

## 3. Data plane — runner
- Pull model: the runner opens outbound HTTPS only; the control plane never connects to it. This avoids
  exposing runner ports and works behind NAT.
- Auth: `Authorization: Bearer nrn_<prefix>_<secret>`; stored as SHA-256 in `runners.token_hash`, shown once. [schema]
- Each job input carries `target_url`, `allow_hosts[]`, `resolved_policy`, `limits` (requests, minutes, rps).
  The runner never chooses targets, org or asset; completion is keyed to the job row.
- Isolation inside the runner: one container per job (or a pool with per-job tmpfs), non-root, `process_safety`
  rlimits + tree kill, read-only root FS, no Docker socket, egress via a filtering proxy/nftables that denies
  RFC1918/loopback/link-local/metadata/CGNAT/ULA and pins DNS answers. [planned]
- Engines reused from `backend/app/engines` by import (tls_health, public_web, web_surface, leaked_infra) plus
  binaries (ZAP baseline passive, testssl.sh, Nuclei with a curated safe template set). [planned]

## 4. Queue and lease model (D1 `scan_jobs`) [schema]
```
 POST /scans ─► orchestrator checks ─► scan_runs(QUEUED) + scan_jobs(QUEUED, execution WORKER|RUNNER)
                                              │
            cron (WORKER) / POST /lease (RUNNER, advertised engines only)
                                              ▼
   UPDATE scan_jobs SET status='LEASED', leased_by=?, lease_expires_at=now+lease, attempts=attempts+1
    WHERE id = (SELECT id FROM scan_jobs WHERE execution=? AND status='QUEUED' AND available_at<=now
                AND engine_id IN (...) ORDER BY priority, available_at LIMIT 1)
      AND status='QUEUED'                         -- compare-and-set; D1 serialises writes
                                              │
      progress (extends lease) ─► complete {SUCCEEDED|FAILED}
          FAILED: attempts < max → QUEUED, available_at = now + {1,5,25} min; else DEAD
          lease expired (reaper) → QUEUED (no attempt refund)
          cancel → CANCELLED; late completion for a non-LEASED or foreign lease → 409, ignored
   run status = SUCCEEDED (all) | PARTIAL (some) | FAILED (none) | CANCELLED
```
- Ordering of orchestrator checks (PLATFORM_API.md S3): org ACTIVE + project scope → ownership VERIFIED/INHERITED
  and IN_SCOPE → profile tier vs consent → per-tenant concurrency → daily quota → engine selection.
- Idempotency: `scan_runs UNIQUE(org_id, idempotency_key)`.
- Per-tenant concurrency: count LEASED+QUEUED jobs per org before insert; global per-engine concurrency from manifest.
- Why not Cloudflare Queues yet: the consumer is an external pull-based runner and D1 already gives
  transactional state + admin visibility. Revisit when job volume needs push fan-out.

## 5. Engine registry [schema]
- `engine_registry` (one row per engine id; `enabled` kill switch; `health`), `engine_versions` (manifest history).
- Worker engines register from code at deploy (manifest in `worker/engines/*.ts`); runner engines register via
  `POST /api/runner/v1/heartbeat {version, engines:[manifest]}`. Server re-validates every manifest
  (`destructive` must be false, tier ∈ L0/L1, L2 refused, schema shape) — ENGINE_CONTRACT.md.
- `scan_profiles` QUICK (L0 http_config, email_security, dns_hygiene), STANDARD (+ tls_scan, zap_baseline; L1 consent),
  ADVANCED (+ nuclei_safe; L1 consent). No L2 profile.
- Output `noospire.engine-result/v1` → `engine-ingest` → existing `ingest-core` (fingerprint, dedupe, events),
  source `engine:<id>` kind ENGINE; evidence rows in `finding_evidence` (redacted, ≤ 16 KB each).

## 6. Data access seams
Today routes call `c.env.DB.prepare(...)` directly with `org_id` binds. To make a later move mechanical:
1. **Tenant-scoped helper** (`worker/lib/db.ts`, planned): `tdb(c)` returns an object whose methods always bind
   `org.orgId` from `OrgContext` (never from the request body), e.g. `tdb(c).all(sql, ...binds)` asserts the SQL
   contains `org_id = ?1`. New S1–S7 code uses it; old routes migrate opportunistically.
2. **Platform helper** (`pdb(env)`) for admin/cron/runner code that is legitimately cross-tenant; every call site
   is greppable and reviewed.
3. SQL kept to the common subset of SQLite and Postgres (no `json_each` in hot paths without a wrapper; ISO-8601
   TEXT timestamps; TEXT ids; `INSERT … ON CONFLICT` supported by both).
4. Tests: tenancy suites run against the helper, so they keep working after the swap.

## 7. Postgres + RLS migration path (via Hyperdrive) [planned]
1. **Provision** Postgres (managed, region near users) + a Cloudflare Hyperdrive config; add binding `HYPERDRIVE`.
2. **Schema port**: translate `migrations/*.sql` to Postgres DDL (TEXT→TEXT/UUID, INTEGER booleans→BOOLEAN, JSON
   TEXT→JSONB, CHECK constraints kept). Add `ENABLE ROW LEVEL SECURITY` + policies on every table with `org_id`:
   `USING (org_id = current_setting('app.org_id')::text)`; role `app_tenant` (no BYPASSRLS), role `app_platform`
   (BYPASSRLS, used only by `pdb`).
3. **Driver switch**: implement `tdb`/`pdb` over `postgres`/`pg` through Hyperdrive; `tdb` opens a transaction
   and runs `SET LOCAL app.org_id = $1` first. Keep the D1 implementation behind the same interface.
4. **Dual-run**: CI runs the full vitest suite against both backends (D1 in workerd; Postgres in a container).
   Add RLS-specific tests that deliberately omit `org_id` predicates and expect zero rows.
5. **Data move**: maintenance window → `wrangler d1 export` → transform → `COPY` into Postgres → row-count and
   checksum comparison per table → flip binding per env (staging first) → keep D1 read-only 14 days for rollback.
6. Queue: `scan_jobs` lease becomes `SELECT … FOR UPDATE SKIP LOCKED` (as in `backend/app/core/queue.py`).
Trigger to start: D1 size/throughput limits, need for DB-enforced isolation (enterprise buyers), or analytics joins.

## 8. Storage
- Now: reports in D1 `report_blobs` (512 KB chunks, key `orgs/<org>/reports/<id>.<ext>`, `org_id` checked on read).
  Downloads stream through the Worker after a membership + permission re-check (no public URLs).
- Later: private R2 bucket (`REPORTS` binding — code path already exists and is tested in the demo env), still
  streamed via the Worker; if direct links are needed, short-lived signed URLs (≤ 5 min, single object, org-checked).
- Evidence stays in D1 (`finding_evidence`, ≤ 16 KB redacted per item); raw bodies are never stored.

## 9. Email and OAuth (config-driven) [schema]
- `MAIL_PROVIDER=outbox` (default: rows stay QUEUED in `mail_outbox`, visible to admins with tokens masked) |
  `resend` (`RESEND_API_KEY`) | `cloudflare`. `MAIL_FROM`, `DASH_URL`, `ADMIN_URL` vars. Real sending stays off
  until a domain with SPF/DKIM/DMARC exists.
- OAuth GitHub/Google enabled only when both client id and secret are set; state + PKCE in a signed short cookie;
  link by verified matching email only.
- Secrets via `wrangler secret put`: `DATA_KEY` (AES-GCM for TOTP secrets/BYO keys), `RESEND_API_KEY`,
  `GITHUB_/GOOGLE_CLIENT_SECRET`, `ANTHROPIC_API_KEY`.

## 10. AI layer [planned, S6]
Worker → Claude API with structured output, over stored findings/evidence only; no tools that touch networks or
shells; answers cite finding/evidence ids, confidence and verification steps; platform key or org BYO key
(encrypted with `DATA_KEY`); tokens metered into `usage_records`. Rules ported from `backend/app/core/ai_assistant.py`.

## 11. Environments
| Env | Workers | D1 | R2 | Data |
| --- | --- | --- | --- | --- |
| demo (local) | `noospire-dash-demo`, `noospire-admin-demo` | local miniflare | local | synthetic seed only |
| test (vitest) | in-process workerd | miniflare per run | miniflare | fixtures |
| staging | `noospire-dash-staging`, `noospire-admin-staging` | `noospire-dash-staging` | none (D1 blobs) | no demo seed; smoke script |
| production | `noospire-dash`, `noospire-admin` | `noospire-dash-prod` | none (D1 blobs) | real tenants; deploy only with owner approval |
| runner lab | docker-compose internal network | — | — | deliberately misconfigured nginx + juice-shop; no third-party targets |

## 12. Key decisions
| Decision | Reason | Revisit when |
| --- | --- | --- |
| Keep D1 | Already deployed + tested; zero ops | RLS needed, size/throughput limits |
| Pull runner, self-hosted Docker | Binaries can't run in Workers; no inbound ports | Managed containers become viable/cheaper |
| D1 lease queue, not Queues | Transactional with run state; admin visibility | High fan-out |
| Two Workers, one DB | Separate auth surface/cookies; simple ops | Admin needs a separate DB role (Postgres move) |
| workers.dev hosts | No domain yet | `noospire.com` on Cloudflare |
