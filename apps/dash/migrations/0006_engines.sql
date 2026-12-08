-- S3 engines + orchestrator (owner: orchestrator).
-- 1. sources.kind gains ENGINE (one system source per org per engine, name `engine:<id>`).
-- 2. Scan profiles QUICK / STANDARD / ADVANCED with plain-language VI/EN explanations.
-- 3. Engine registry seed for the Worker (L0) engines. Runner engines register via heartbeat.
-- 4. Queue / lookup indexes.
--
-- Why the rebuild below is longer than 0005's: dropping a parent table runs an implicit
-- DELETE. With rows in child tables, `defer_foreign_keys` alone still fails at commit (the
-- deferred violation counter is never decremented by the later RENAME), and ON DELETE CASCADE
-- children (source_tokens, finding_events, finding_evidence) would be wiped. So the child rows
-- are copied aside, removed, the parent is rebuilt with no children, and everything is restored
-- verbatim. Column lists are explicit so the restore does not depend on column order.
PRAGMA defer_foreign_keys = true;

-- ---------- 1. sources.kind += ENGINE ----------
CREATE TABLE _bak_source_tokens AS SELECT * FROM source_tokens;
CREATE TABLE _bak_imports AS SELECT * FROM imports;
CREATE TABLE _bak_findings AS SELECT * FROM findings;
CREATE TABLE _bak_finding_events AS SELECT * FROM finding_events;
CREATE TABLE _bak_finding_evidence AS SELECT * FROM finding_evidence;

DELETE FROM finding_evidence;
DELETE FROM finding_events;
DELETE FROM findings;
DELETE FROM imports;
DELETE FROM source_tokens;

CREATE TABLE sources_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id),       -- NULL = any project the token allows
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('MANUAL','SARIF','JSON','ENGINE')),
  expected_interval_hours INTEGER,
  health TEXT NOT NULL DEFAULT 'NEVER' CHECK (health IN ('NEVER','OK','LATE','ERROR')),
  last_success_at TEXT,
  last_error_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  archived_at TEXT
);
INSERT INTO sources_new (id, org_id, project_id, name, kind, expected_interval_hours, health, last_success_at, last_error_at, last_error, created_at, archived_at)
  SELECT id, org_id, project_id, name, kind, expected_interval_hours, health, last_success_at, last_error_at, last_error, created_at, archived_at FROM sources;
DROP TABLE sources;
ALTER TABLE sources_new RENAME TO sources;
CREATE INDEX idx_sources_org ON sources(org_id, kind);
-- At most one live system source per org + engine (ENGINE kind only).
CREATE UNIQUE INDEX idx_sources_engine ON sources(org_id, name) WHERE kind = 'ENGINE';

INSERT INTO source_tokens (id, org_id, source_id, prefix, secret_hash, project_ids, created_by, created_at, last_used_at, revoked_at, replaced_by)
  SELECT id, org_id, source_id, prefix, secret_hash, project_ids, created_by, created_at, last_used_at, revoked_at, replaced_by FROM _bak_source_tokens;
INSERT INTO imports (id, org_id, source_id, idempotency_key, format, status, asset_ids, count_new, count_updated, count_unchanged, count_skipped,
                     error, bytes, actor, received_at, finished_at, body_sha256)
  SELECT id, org_id, source_id, idempotency_key, format, status, asset_ids, count_new, count_updated, count_unchanged, count_skipped,
         error, bytes, actor, received_at, finished_at, body_sha256 FROM _bak_imports;
INSERT INTO findings (id, org_id, project_id, asset_id, source_id, fingerprint, title, rule_id, location, severity, cve, cvss, kev,
                      intel_source, intel_updated_at, evidence, recommendation, status, assignee_user_id, due_at, needs_review, review_reason,
                      first_seen_at, last_seen_at, last_import_id, created_at, updated_at,
                      engine_id, category, confidence, refs, verification_status, last_scan_run_id)
  SELECT id, org_id, project_id, asset_id, source_id, fingerprint, title, rule_id, location, severity, cve, cvss, kev,
         intel_source, intel_updated_at, evidence, recommendation, status, assignee_user_id, due_at, needs_review, review_reason,
         first_seen_at, last_seen_at, last_import_id, created_at, updated_at,
         engine_id, category, confidence, refs, verification_status, last_scan_run_id FROM _bak_findings;
INSERT INTO finding_events (id, org_id, finding_id, actor, kind, from_value, to_value, note, import_id, at)
  SELECT id, org_id, finding_id, actor, kind, from_value, to_value, note, import_id, at FROM _bak_finding_events;
INSERT INTO finding_evidence (id, org_id, finding_id, scan_run_id, engine_id, kind, data, observed_at)
  SELECT id, org_id, finding_id, scan_run_id, engine_id, kind, data, observed_at FROM _bak_finding_evidence;

DROP TABLE _bak_source_tokens;
DROP TABLE _bak_imports;
DROP TABLE _bak_findings;
DROP TABLE _bak_finding_events;
DROP TABLE _bak_finding_evidence;

-- ---------- 2. Scan profiles ----------
INSERT OR REPLACE INTO scan_profiles (id, name_vi, name_en, explain_vi, explain_en, max_tier, engines, requires_consent) VALUES
('QUICK', 'Kiểm tra nhanh', 'Quick check',
 'Chỉ đọc cấu hình công khai, không gửi dữ liệu thử tấn công: tiêu đề bảo mật HTTP và cookie, chuyển hướng HTTPS, cấu hình email (SPF, DMARC, DKIM, MTA-STS) và vệ sinh DNS (CAA, DNSSEC, bản ghi trỏ tới dịch vụ đã xoá). Mỗi lần chỉ vài chục yêu cầu, an toàn cho website đang chạy. Mất khoảng 1–2 phút.',
 'Reads public configuration only and sends no attack payloads: HTTP security headers and cookies, HTTPS redirect, email setup (SPF, DMARC, DKIM, MTA-STS) and DNS hygiene (CAA, DNSSEC, records pointing at deleted services). A few dozen requests per run, safe for live sites. Takes about 1–2 minutes.',
 'L0', '["http_config","email_security","dns_hygiene"]', 0),
('STANDARD', 'Đánh giá tiêu chuẩn', 'Standard assessment',
 'Gồm mọi thứ của Kiểm tra nhanh, cộng thêm kiểm tra cấu hình TLS/chứng chỉ và quét thụ động OWASP ZAP (thu thập giới hạn, không gửi payload tấn công). Có gửi lưu lượng chủ động ở mức thấp nên cần bạn xác nhận đồng ý cho từng lần chạy. Chạy trên runner tự host; có thể mất 10–20 phút.',
 'Everything in Quick check plus a TLS/certificate configuration check and an OWASP ZAP passive baseline (limited spidering, no attack payloads). It sends low-volume active traffic, so you must record consent for each run. Runs on the self-hosted runner and can take 10–20 minutes.',
 'L1', '["http_config","email_security","dns_hygiene","tls_scan","zap_baseline"]', 1),
('ADVANCED', 'Đánh giá nâng cao', 'Advanced assessment',
 'Gồm mọi thứ của Đánh giá tiêu chuẩn, cộng thêm bộ mẫu Nuclei được chọn lọc chỉ gồm kiểm tra không xâm nhập (phát hiện lộ lọt cấu hình, phiên bản có lỗ hổng đã biết). Không thử đăng nhập, không brute force, không payload phá hoại. Cần xác nhận đồng ý cho từng lần chạy. Kiểm thử có xác thực (L2) chưa được hỗ trợ.',
 'Everything in Standard plus a curated Nuclei template set limited to non-intrusive checks (exposed configuration, known-vulnerable versions). No login attempts, no brute force, no destructive payloads. Consent is required for each run. Authenticated (L2) testing is not available yet.',
 'L1', '["http_config","email_security","dns_hygiene","tls_scan","zap_baseline","nuclei_safe"]', 1);

-- ---------- 3. Worker engine registry seed ----------
-- The Worker re-syncs manifest/current_version from code (worker/engines/index.ts) without touching
-- `enabled`; these rows only make the registry usable right after migrating.
INSERT OR IGNORE INTO engine_registry (id, name, category, tier, execution, manifest, current_version, enabled, health, updated_at) VALUES
('http_config', 'HTTP security configuration', 'WEB', 'L0', 'WORKER', '{"id":"http_config","output_schema":"noospire.engine-result/v1","seeded":true}', '1.0.0', 1, 'HEALTHY', '2026-12-08T00:00:00.000Z'),
('email_security', 'Email authentication (SPF/DMARC/DKIM/MTA-STS)', 'EMAIL', 'L0', 'WORKER', '{"id":"email_security","output_schema":"noospire.engine-result/v1","seeded":true}', '1.0.0', 1, 'HEALTHY', '2026-12-08T00:00:00.000Z'),
('dns_hygiene', 'DNS hygiene (CAA, DNSSEC, NS, dangling CNAME)', 'NETWORK', 'L0', 'WORKER', '{"id":"dns_hygiene","output_schema":"noospire.engine-result/v1","seeded":true}', '1.0.0', 1, 'HEALTHY', '2026-12-08T00:00:00.000Z'),
('ct_discovery', 'Certificate Transparency discovery', 'DISCOVERY', 'L0', 'WORKER', '{"id":"ct_discovery","output_schema":"noospire.engine-result/v1","seeded":true}', '1.0.0', 1, 'HEALTHY', '2026-12-08T00:00:00.000Z'),
('uptime', 'Availability and latency', 'WEB', 'L0', 'WORKER', '{"id":"uptime","output_schema":"noospire.engine-result/v1","seeded":true}', '1.0.0', 1, 'HEALTHY', '2026-12-08T00:00:00.000Z');

-- ---------- 4. Indexes ----------
CREATE INDEX idx_scan_jobs_lease ON scan_jobs(status, lease_expires_at);
CREATE INDEX idx_scan_runs_status ON scan_runs(org_id, status);
CREATE INDEX idx_findings_engine ON findings(org_id, asset_id, engine_id);
CREATE INDEX idx_runners_hash ON runners(token_hash);
