-- Nightly deep scan (L1), one pinned status message per Telegram chat, CVSS vectors, reviewed engine proposals.
ALTER TABLE org_automation ADD COLUMN deep_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE org_automation ADD COLUMN deep_hour INTEGER NOT NULL DEFAULT 1;      -- local hour, Asia/Ho_Chi_Minh
ALTER TABLE org_automation ADD COLUMN deep_consent TEXT;                         -- JSON {text_version, accepted_by, accepted_at}
ALTER TABLE org_automation ADD COLUMN deep_next_at TEXT;
ALTER TABLE org_automation ADD COLUMN deep_last_status TEXT;
ALTER TABLE org_automation ADD COLUMN deep_last_batch_id TEXT;

CREATE TABLE tg_status_cards (
  chat_ref TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  message_id INTEGER,
  infra_state TEXT NOT NULL DEFAULT 'ok',  -- last state a message was sent about: ok | comma-separated broken parts
  bad_ticks INTEGER NOT NULL DEFAULT 0,    -- minutes the current infra problem has lasted
  alerts_since TEXT NOT NULL,              -- findings created after this are announced once
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chat_ref, org_id)
);

-- A new vulnerability that concerns an org → a proposed check. Nothing runs until a person approves it.
CREATE TABLE engine_proposals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  advisory_id TEXT NOT NULL,
  cve TEXT,
  title TEXT NOT NULL,
  product TEXT,
  assets TEXT NOT NULL DEFAULT '[]',       -- JSON array of affected asset ids
  status TEXT NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','APPROVED','REJECTED')),
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, advisory_id)
);
CREATE INDEX idx_engine_proposals_org ON engine_proposals(org_id, status, created_at);
