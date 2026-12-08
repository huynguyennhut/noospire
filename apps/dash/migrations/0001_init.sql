-- Noospire Dash — initial schema (D1 / SQLite).
-- Conventions: ids are TEXT (prefix_ + random), times are ISO-8601 UTC TEXT,
-- JSON columns are TEXT holding JSON. Every tenant table carries org_id and every
-- query MUST filter by it (see worker/lib/db.ts).

PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,          -- pbkdf2$sha256$<iter>$<salt_b64>$<hash_b64>
  locale TEXT NOT NULL DEFAULT 'vi',
  created_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,                  -- sha256(session token), token itself only in cookie
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  industry TEXT,
  retention_days INTEGER NOT NULL DEFAULT 365,
  data_steward_user_id TEXT REFERENCES users(id),
  -- settings: { criticality_levels:[{key,label,weight}], auditor_can_export:bool,
  --             asset_groups_label, default_due_days:{CRITICAL,HIGH,MEDIUM,LOW,INFO} }
  settings TEXT NOT NULL DEFAULT '{}',
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE memberships (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('OWNER','ADMIN','ANALYST','ENGINEER','AUDITOR')),
  project_ids TEXT,                     -- JSON array; NULL = all projects in org
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX idx_memberships_user ON memberships(user_id);

CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL,
  project_ids TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (org_id, key)
);

CREATE TABLE asset_groups (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  UNIQUE (org_id, name)
);

CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  group_id TEXT REFERENCES asset_groups(id),
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('WEB','API','MOBILE_APP','REPOSITORY','CONTAINER','SERVER')),
  identifier TEXT NOT NULL,             -- URL, repo slug, image ref, hostname…
  environment TEXT NOT NULL DEFAULT 'production' CHECK (environment IN ('production','staging','development','other')),
  owner TEXT,                           -- person or team label
  criticality TEXT NOT NULL DEFAULT 'MEDIUM',   -- key from org criticality_levels
  exposure TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (exposure IN ('INTERNET','PARTNER','INTERNAL','UNKNOWN')),
  tags TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (org_id, project_id, identifier)
);
CREATE INDEX idx_assets_org ON assets(org_id, project_id);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id),       -- NULL = any project the token allows
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('MANUAL','SARIF','JSON')),
  expected_interval_hours INTEGER,               -- NULL = no expectation
  health TEXT NOT NULL DEFAULT 'NEVER' CHECK (health IN ('NEVER','OK','LATE','ERROR')),
  last_success_at TEXT,
  last_error_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE source_tokens (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  prefix TEXT NOT NULL UNIQUE,                   -- shown in UI; token = nst_<prefix>_<secret>
  secret_hash TEXT NOT NULL,                     -- sha256 hex of full token
  project_ids TEXT NOT NULL,                     -- JSON array of allowed projects (non-empty)
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  replaced_by TEXT
);

CREATE TABLE imports (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id),
  idempotency_key TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('SARIF','JSON','MANUAL','CSV_ASSETS')),
  status TEXT NOT NULL CHECK (status IN ('PROCESSING','SUCCEEDED','FAILED')),
  asset_ids TEXT NOT NULL DEFAULT '[]',
  count_new INTEGER NOT NULL DEFAULT 0,
  count_updated INTEGER NOT NULL DEFAULT 0,
  count_unchanged INTEGER NOT NULL DEFAULT 0,
  count_skipped INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  actor TEXT NOT NULL,                           -- 'user:<id>' or 'token:<prefix>'
  received_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (org_id, source_id, idempotency_key)
);
CREATE INDEX idx_imports_org ON imports(org_id, received_at);

CREATE TABLE findings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  asset_id TEXT NOT NULL REFERENCES assets(id),
  source_id TEXT NOT NULL REFERENCES sources(id),
  fingerprint TEXT NOT NULL,
  title TEXT NOT NULL,
  rule_id TEXT,
  location TEXT,                                 -- path/URL/line within asset
  severity TEXT NOT NULL CHECK (severity IN ('CRITICAL','HIGH','MEDIUM','LOW','INFO')),
  cve TEXT,
  cvss REAL,
  kev INTEGER NOT NULL DEFAULT 0,
  intel_source TEXT,                             -- e.g. 'CISA KEV', 'NVD'
  intel_updated_at TEXT,
  evidence TEXT,                                 -- redacted
  recommendation TEXT,
  status TEXT NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION','RESOLVED','FALSE_POSITIVE','RISK_ACCEPTED')),
  assignee_user_id TEXT REFERENCES users(id),
  due_at TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,       -- set when a covering exception expires
  review_reason TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_import_id TEXT REFERENCES imports(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, source_id, asset_id, fingerprint)
);
CREATE INDEX idx_findings_org ON findings(org_id, project_id, status);
CREATE INDEX idx_findings_asset ON findings(org_id, asset_id);

CREATE TABLE finding_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,                           -- 'user:<id>' | 'token:<prefix>' | 'system'
  kind TEXT NOT NULL,                            -- CREATED|SEEN_AGAIN|STATUS|ASSIGN|DUE|COMMENT|EXCEPTION|REVIEW
  from_value TEXT,
  to_value TEXT,
  note TEXT,
  import_id TEXT,
  at TEXT NOT NULL
);
CREATE INDEX idx_finding_events ON finding_events(org_id, finding_id, at);

CREATE TABLE exceptions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('FINDING','RULE','PATH_PREFIX')),
  scope_value TEXT NOT NULL,                     -- finding id | rule id | path prefix on that asset
  reason TEXT NOT NULL,
  approver_user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRED','REVOKED')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_exceptions_org ON exceptions(org_id, asset_id, status);

CREATE TABLE exception_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  exception_id TEXT NOT NULL REFERENCES exceptions(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,                            -- CREATED|UPDATED|REVOKED|EXPIRED
  note TEXT,
  at TEXT NOT NULL
);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('EXECUTIVE','TECHNICAL')),
  format TEXT NOT NULL CHECK (format IN ('PDF','CSV')),
  filters TEXT NOT NULL DEFAULT '{}',
  r2_key TEXT NOT NULL,                          -- orgs/<org_id>/reports/<id>.<ext>
  bytes INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE source_digests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  day TEXT NOT NULL,                             -- YYYY-MM-DD (UTC)
  body TEXT NOT NULL,                            -- JSON summary
  created_at TEXT NOT NULL,
  UNIQUE (org_id, day)
);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT,                                   -- NULL only for pre-org auth events
  actor TEXT NOT NULL,                           -- 'user:<id>' | 'token:<prefix>' | 'system'
  actor_label TEXT,                              -- display name/email at time of action (no secrets)
  action TEXT NOT NULL,                          -- e.g. member.invite, import.create, report.download
  object_type TEXT,
  object_id TEXT,
  meta TEXT NOT NULL DEFAULT '{}',               -- redacted, no tokens/JWT/raw bodies
  at TEXT NOT NULL
);
CREATE INDEX idx_audit_org ON audit_log(org_id, at);
