-- S1–S3 foundation: workspace types, spec roles, identity (email verification, reset, OAuth,
-- admin MFA/passkeys), asset kinds + ownership + scope, engine registry, scan orchestration.
-- Table rebuilds use deferred FK checks (D1-recommended pattern).
PRAGMA defer_foreign_keys = true;

-- ---------- Workspaces ----------
ALTER TABLE organizations ADD COLUMN workspace_type TEXT NOT NULL DEFAULT 'BUSINESS'
  CHECK (workspace_type IN ('PERSONAL','BUSINESS','AGENCY'));
ALTER TABLE organizations ADD COLUMN parent_org_id TEXT REFERENCES organizations(id); -- agency → client workspaces (S7)

-- ---------- Roles: OWNER, ADMIN (Administrator), ANALYST (Security Analyst),
-- ENGINEER (project-scoped remediation), AUDITOR (Viewer), BILLING (Billing Manager)
CREATE TABLE memberships_new (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('OWNER','ADMIN','ANALYST','ENGINEER','AUDITOR','BILLING')),
  project_ids TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
INSERT INTO memberships_new SELECT org_id, user_id, role, project_ids, created_at FROM memberships;
DROP TABLE memberships;
ALTER TABLE memberships_new RENAME TO memberships;
CREATE INDEX idx_memberships_user ON memberships(user_id);

-- ---------- Identity ----------
ALTER TABLE users ADD COLUMN email_verified_at TEXT;
-- Existing accounts (created by invite/admin/seed) are treated as verified.
UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL;

-- One-time tokens: email verification, password reset, admin step-up. Stored hashed.
CREATE TABLE auth_tokens (
  id TEXT PRIMARY KEY,                    -- sha256(token)
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('VERIFY_EMAIL','RESET_PASSWORD')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX idx_auth_tokens_user ON auth_tokens(user_id, purpose);

CREATE TABLE oauth_identities (
  provider TEXT NOT NULL CHECK (provider IN ('GITHUB','GOOGLE')),
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (provider, subject)
);

-- Outgoing mail. With no real mail provider configured the row stays QUEUED and is visible to
-- platform admins (dev outbox). Body is redacted of tokens in admin views.
CREATE TABLE mail_outbox (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  template TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','SENT','FAILED','SUPPRESSED')),
  provider_message_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX idx_mail_outbox_created ON mail_outbox(created_at);

-- Admin MFA: TOTP secret encrypted with the DATA_KEY secret (AES-GCM, lib/crypto.ts).
ALTER TABLE platform_admins ADD COLUMN totp_secret_enc TEXT;
ALTER TABLE platform_admins ADD COLUMN totp_enabled_at TEXT;
ALTER TABLE platform_admins ADD COLUMN recovery_codes TEXT;      -- JSON array of sha256 hashes
ALTER TABLE admin_sessions ADD COLUMN mfa_at TEXT;               -- NULL = password only (limited)
ALTER TABLE admin_sessions ADD COLUMN step_up_at TEXT;           -- recent re-auth for privileged ops

CREATE TABLE webauthn_credentials (
  id TEXT PRIMARY KEY,                    -- credential id (base64url)
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plane TEXT NOT NULL CHECK (plane IN ('ADMIN','DASH')),
  public_key TEXT NOT NULL,               -- base64url COSE
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  name TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX idx_webauthn_user ON webauthn_credentials(user_id, plane);

CREATE TABLE webauthn_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  challenge TEXT NOT NULL,
  purpose TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- ---------- Assets: add discovery kinds + ownership/scope state ----------
-- Dropping a parent with child rows fails at commit even with deferred FKs (the implicit DELETE's
-- violation counter is never decremented by the RENAME) and would cascade-delete events. So the
-- child rows are copied aside, removed, and restored verbatim after the rebuild (same as 0006).
CREATE TABLE _bak5_findings AS SELECT * FROM findings;
CREATE TABLE _bak5_finding_events AS SELECT * FROM finding_events;
CREATE TABLE _bak5_exceptions AS SELECT * FROM exceptions;
CREATE TABLE _bak5_exception_events AS SELECT * FROM exception_events;
DELETE FROM exception_events;
DELETE FROM exceptions;
DELETE FROM finding_events;
DELETE FROM findings;
CREATE TABLE assets_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  group_id TEXT REFERENCES asset_groups(id),
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('WEB','API','MOBILE_APP','REPOSITORY','CONTAINER','SERVER',
                                     'DOMAIN','SUBDOMAIN','IP_ADDRESS','CERTIFICATE')),
  identifier TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'production' CHECK (environment IN ('production','staging','development','other')),
  owner TEXT,
  criticality TEXT NOT NULL DEFAULT 'MEDIUM',
  exposure TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (exposure IN ('INTERNET','PARTNER','INTERNAL','UNKNOWN')),
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  -- S2: ownership + scope. Assessments run only when ownership is VERIFIED (directly or via a
  -- verified parent domain) AND scope_status = IN_SCOPE.
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (verification_status IN ('UNVERIFIED','PENDING','VERIFIED','FAILED','INHERITED')),
  verified_via TEXT,                      -- ownership_verifications.id (own or parent's)
  scope_status TEXT NOT NULL DEFAULT 'IN_SCOPE' CHECK (scope_status IN ('IN_SCOPE','PENDING_APPROVAL','OUT_OF_SCOPE')),
  scope_decided_by TEXT REFERENCES users(id),
  scope_decided_at TEXT,
  parent_asset_id TEXT,                   -- e.g. subdomain → domain (no FK: rebuild-safe)
  discovered_by TEXT,                     -- engine id / 'manual' / 'csv' / 'openapi'
  discovered_at TEXT,
  UNIQUE (org_id, project_id, identifier)
);
INSERT INTO assets_new (id, org_id, project_id, group_id, name, type, identifier, environment, owner, criticality,
                        exposure, tags, created_at, updated_at, archived_at)
  SELECT id, org_id, project_id, group_id, name, type, identifier, environment, owner, criticality,
         exposure, tags, created_at, updated_at, archived_at FROM assets;
DROP TABLE assets;
ALTER TABLE assets_new RENAME TO assets;
CREATE INDEX idx_assets_org ON assets(org_id, project_id);
CREATE INDEX idx_assets_scope ON assets(org_id, scope_status);
CREATE INDEX idx_assets_parent ON assets(org_id, parent_asset_id);
INSERT INTO findings SELECT * FROM _bak5_findings;
INSERT INTO finding_events SELECT * FROM _bak5_finding_events;
INSERT INTO exceptions SELECT * FROM _bak5_exceptions;
INSERT INTO exception_events SELECT * FROM _bak5_exception_events;
DROP TABLE _bak5_findings;
DROP TABLE _bak5_finding_events;
DROP TABLE _bak5_exceptions;
DROP TABLE _bak5_exception_events;

CREATE TABLE ownership_verifications (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL,                 -- DOMAIN / WEB / API asset being proven
  hostname TEXT NOT NULL,                 -- normalized lowercase host (no port)
  method TEXT NOT NULL CHECK (method IN ('DNS_TXT','HTTP_FILE','HTML_META')),
  token TEXT NOT NULL,                    -- public challenge value (not a secret)
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','FAILED','EXPIRED','REVOKED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_error TEXT,
  verified_at TEXT,
  recheck_due_at TEXT,                    -- periodic re-validation; lapse → FAILED + assets UNVERIFIED
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_ownv_org ON ownership_verifications(org_id, hostname);
CREATE INDEX idx_ownv_due ON ownership_verifications(status, recheck_due_at);

CREATE TABLE api_endpoints (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  operation_id TEXT,
  summary TEXT,
  auth_schemes TEXT NOT NULL DEFAULT '[]', -- from OpenAPI security requirements
  deprecated INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'OPENAPI',
  created_at TEXT NOT NULL,
  UNIQUE (org_id, asset_id, method, path)
);

-- ---------- Engine registry ----------
CREATE TABLE engine_registry (
  id TEXT PRIMARY KEY,                    -- e.g. 'http_config', 'email_security', 'zap_baseline'
  name TEXT NOT NULL,
  category TEXT NOT NULL,                 -- DISCOVERY|NETWORK|WEB|API|EMAIL|CLOUD|SUPPLY_CHAIN
  tier TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
  execution TEXT NOT NULL CHECK (execution IN ('WORKER','RUNNER')),
  manifest TEXT NOT NULL,                 -- full adapter contract JSON (docs/ENGINE_CONTRACT.md)
  current_version TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,     -- platform kill switch (admin)
  health TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (health IN ('UNKNOWN','HEALTHY','DEGRADED','DOWN')),
  health_checked_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE engine_versions (
  engine_id TEXT NOT NULL REFERENCES engine_registry(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  manifest TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  PRIMARY KEY (engine_id, version)
);

CREATE TABLE scan_profiles (
  id TEXT PRIMARY KEY,                    -- QUICK | STANDARD | ADVANCED
  name_vi TEXT NOT NULL,
  name_en TEXT NOT NULL,
  explain_vi TEXT NOT NULL,
  explain_en TEXT NOT NULL,
  max_tier TEXT NOT NULL CHECK (max_tier IN ('L0','L1','L2')),
  engines TEXT NOT NULL,                  -- JSON array of engine ids
  requires_consent INTEGER NOT NULL DEFAULT 0
);

-- Self-hosted runners (pull jobs over HTTPS). Token stored hashed, shown once.
CREATE TABLE runners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  engines TEXT NOT NULL DEFAULT '[]',     -- engine ids this runner advertises
  version TEXT,
  last_heartbeat_at TEXT,
  disabled_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE scan_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  profile_id TEXT NOT NULL REFERENCES scan_profiles(id),
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','PARTIAL','FAILED','CANCELLED')),
  trigger TEXT NOT NULL CHECK (trigger IN ('MANUAL','SCHEDULE','RESCAN','ONBOARDING')),
  consent TEXT,                           -- JSON {tier, accepted_by, accepted_at, text_version}
  requested_by TEXT REFERENCES users(id),
  idempotency_key TEXT,
  priority INTEGER NOT NULL DEFAULT 5,
  summary TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  cancelled_by TEXT,
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX idx_scan_runs_org ON scan_runs(org_id, created_at);
CREATE INDEX idx_scan_runs_asset ON scan_runs(org_id, asset_id, created_at);

CREATE TABLE scan_jobs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES scan_runs(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  execution TEXT NOT NULL CHECK (execution IN ('WORKER','RUNNER')),
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','LEASED','SUCCEEDED','FAILED','DEAD','CANCELLED')),
  priority INTEGER NOT NULL DEFAULT 5,
  input TEXT NOT NULL,                    -- JSON: target, scope allow-list, limits
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  available_at TEXT NOT NULL,             -- backoff
  leased_by TEXT,                         -- runner id or 'worker'
  lease_expires_at TEXT,
  timeout_s INTEGER NOT NULL DEFAULT 600,
  result_summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX idx_scan_jobs_queue ON scan_jobs(execution, status, available_at, priority);
CREATE INDEX idx_scan_jobs_run ON scan_jobs(run_id);
CREATE INDEX idx_scan_jobs_org ON scan_jobs(org_id, status);

-- ---------- Findings: engine provenance + verification ----------
ALTER TABLE findings ADD COLUMN engine_id TEXT;
ALTER TABLE findings ADD COLUMN category TEXT;
ALTER TABLE findings ADD COLUMN confidence TEXT CHECK (confidence IN ('LOW','MEDIUM','HIGH','CONFIRMED'));
ALTER TABLE findings ADD COLUMN refs TEXT NOT NULL DEFAULT '[]';           -- [{type: CWE|CVE|OWASP|URL, value}]
ALTER TABLE findings ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'NONE'
  CHECK (verification_status IN ('NONE','PENDING_RESCAN','VERIFIED_FIXED','STILL_PRESENT'));
ALTER TABLE findings ADD COLUMN last_scan_run_id TEXT;

CREATE TABLE finding_evidence (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  scan_run_id TEXT,
  engine_id TEXT,
  kind TEXT NOT NULL,                     -- HTTP_EXCHANGE|DNS_RECORD|TLS_CERT|HEADER|TEXT
  data TEXT NOT NULL,                     -- redacted JSON, ≤ 16 KB
  observed_at TEXT NOT NULL
);
CREATE INDEX idx_fevidence_finding ON finding_evidence(org_id, finding_id, observed_at);
