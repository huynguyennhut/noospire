-- 0017 — Platform operations: runtime platform settings (AI key, mail provider) editable by a SUPERADMIN,
-- manual ownership-verification requests (tenant asks → SUPERADMIN approves as ADMIN_ATTESTATION), and bot
-- broadcasts from the admin plane. Secrets are AES-GCM encrypted with DATA_KEY (AAD `platform:<key>`), write-only.
CREATE TABLE platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  ciphertext TEXT,
  hint TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE ownership_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL,
  hostname TEXT NOT NULL,
  requested_by TEXT NOT NULL REFERENCES users(id),
  contact TEXT,
  reference TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  verification_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_ownreq_status ON ownership_requests(status, created_at);
CREATE INDEX idx_ownreq_org ON ownership_requests(org_id, created_at);
CREATE UNIQUE INDEX idx_ownreq_pending ON ownership_requests(org_id, asset_id) WHERE status = 'PENDING';

CREATE TABLE bot_broadcasts (
  id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  target TEXT NOT NULL,
  text TEXT NOT NULL,
  chats INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_bot_broadcasts_at ON bot_broadcasts(created_at);

-- Bot request log for the admin plane: what kind of update it was and how long the Worker took (no message text).
ALTER TABLE tg_updates ADD COLUMN kind TEXT;
ALTER TABLE tg_updates ADD COLUMN ms INTEGER;
ALTER TABLE tg_updates ADD COLUMN ok INTEGER;
