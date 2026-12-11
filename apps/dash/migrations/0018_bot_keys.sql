-- 0018 — Multiple bot keys per business (organization) and a per-user bot request log.
-- bot_keys replaces the single-row org_bot_access (rows are copied; the old table is kept read-only for rollback).
-- The bot is ON for an org while at least one key is activated and not revoked. A chat records the key its user
-- activated (bot_key_id) so requests can be attributed to a key.
CREATE TABLE bot_keys (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  issued_by TEXT,
  issued_at TEXT NOT NULL,
  note TEXT,
  activated_at TEXT,
  activated_by TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  revoked_by TEXT
);
CREATE INDEX idx_bot_keys_org ON bot_keys(org_id, revoked_at);
INSERT INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_by, issued_at, note, activated_at, activated_by, revoked_at, revoked_by)
  SELECT 'bk_' || key_prefix, org_id, 'Key 1', key_hash, key_prefix, issued_by, issued_at, note, activated_at, activated_by, revoked_at, revoked_by
    FROM org_bot_access;

ALTER TABLE telegram_chats ADD COLUMN bot_key_id TEXT;
UPDATE telegram_chats SET bot_key_id = (SELECT 'bk_' || a.key_prefix FROM org_bot_access a
  WHERE a.org_id = telegram_chats.active_org_id AND a.activated_by = telegram_chats.user_id AND a.revoked_at IS NULL);

ALTER TABLE tg_updates ADD COLUMN chat_ref TEXT;
ALTER TABLE tg_updates ADD COLUMN user_id TEXT;
ALTER TABLE tg_updates ADD COLUMN org_id TEXT;
ALTER TABLE tg_updates ADD COLUMN bot_key_id TEXT;
ALTER TABLE tg_updates ADD COLUMN outcome TEXT;
CREATE INDEX idx_tg_updates_org ON tg_updates(org_id, received_at);
CREATE INDEX idx_tg_updates_user ON tg_updates(user_id, received_at);
