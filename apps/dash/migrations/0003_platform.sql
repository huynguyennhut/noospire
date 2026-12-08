-- Platform control plane (admin worker) + org lifecycle, plans and quotas.

-- Org lifecycle: self-serve signups start PENDING and need platform approval.
ALTER TABLE organizations ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE'
  CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','REJECTED'));
ALTER TABLE organizations ADD COLUMN status_reason TEXT;
ALTER TABLE organizations ADD COLUMN reviewed_by TEXT REFERENCES users(id);
ALTER TABLE organizations ADD COLUMN reviewed_at TEXT;
-- Plan + limits: { max_assets, max_members, max_projects, max_import_mb, max_reports_per_day }
ALTER TABLE organizations ADD COLUMN plan TEXT NOT NULL DEFAULT 'STANDARD';
ALTER TABLE organizations ADD COLUMN limits TEXT NOT NULL DEFAULT '{}';
-- Signup profile: { contact_name, contact_phone, website, company_size, use_case } (no secrets)
ALTER TABLE organizations ADD COLUMN profile TEXT NOT NULL DEFAULT '{}';

-- Platform operators. Separate from org memberships; a platform admin is NOT a member of tenants.
CREATE TABLE platform_admins (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('SUPERADMIN','SUPPORT')),
  created_at TEXT NOT NULL
);

-- Admin sessions are distinct from tenant sessions (different cookie, shorter life).
CREATE TABLE admin_sessions (
  id TEXT PRIMARY KEY,                  -- sha256(token)
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX idx_admin_sessions_user ON admin_sessions(user_id);

-- Platform-level audit (approvals, suspensions, plan changes, user disable, session revocation…).
CREATE TABLE platform_audit (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT,                   -- NULL for system
  admin_label TEXT,
  action TEXT NOT NULL,
  org_id TEXT,
  object_type TEXT,
  object_id TEXT,
  meta TEXT NOT NULL DEFAULT '{}',      -- redacted
  at TEXT NOT NULL
);
CREATE INDEX idx_platform_audit_at ON platform_audit(at);
CREATE INDEX idx_platform_audit_org ON platform_audit(org_id, at);

-- Cron heartbeat so the admin plane can show scheduler health.
CREATE TABLE job_runs (
  id TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  ok INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_job_runs ON job_runs(job, started_at);
