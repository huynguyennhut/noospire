-- Platform-admin ownership attestation: a written/meeting authorization recorded by a SUPERADMIN
-- (step-up + reason + reference, audited), distinct from a technical proof. It is never re-checked
-- over DNS/HTTP; it expires at expires_at (≤ 365 days) or when revoked. Reports label it as attested.
-- No other table references ownership_verifications by FK (assets.verified_via is plain text).
CREATE TABLE ownership_verifications_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL,
  hostname TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('DNS_TXT','HTTP_FILE','HTML_META','ADMIN_ATTESTATION')),
  token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','FAILED','EXPIRED','REVOKED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_error TEXT,
  verified_at TEXT,
  recheck_due_at TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  attestation_ref TEXT,
  attestation_reason TEXT,
  attested_by TEXT,
  expires_at TEXT
);
INSERT INTO ownership_verifications_new (id, org_id, asset_id, hostname, method, token, status, attempts, last_checked_at, last_error,
  verified_at, recheck_due_at, created_by, created_at)
  SELECT id, org_id, asset_id, hostname, method, token, status, attempts, last_checked_at, last_error,
         verified_at, recheck_due_at, created_by, created_at FROM ownership_verifications;
DROP TABLE ownership_verifications;
ALTER TABLE ownership_verifications_new RENAME TO ownership_verifications;
CREATE INDEX idx_ownv_org ON ownership_verifications(org_id, hostname);
CREATE INDEX idx_ownv_due ON ownership_verifications(status, recheck_due_at);
CREATE INDEX idx_ownv_exp ON ownership_verifications(method, status, expires_at);
