-- 0014: unified sign-in (cross-plane SSO handoff), admin-issued Telegram bot access keys, ephemeral bot messages.
-- Additive only.

-- One-time handoff codes between the tenant dash and the admin plane (same `users` table). Only the sha256 of the
-- code is stored; a code is valid for 60 s and can be used once. `plane` = the plane that will consume it.
CREATE TABLE sso_handoffs (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plane TEXT NOT NULL CHECK (plane IN ('ADMIN','DASH')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX idx_sso_handoffs_user ON sso_handoffs(user_id, created_at);

-- Telegram bot access per organization: a platform admin issues a secret key (shown once, sha256 stored);
-- an org OWNER/ADMIN enters it in the dash to turn the interactive bot on. Revoking turns it off.
CREATE TABLE org_bot_access (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  issued_by TEXT,
  issued_at TEXT NOT NULL,
  note TEXT,
  activated_at TEXT,
  activated_by TEXT,
  revoked_at TEXT,
  revoked_by TEXT
);

-- Bot messages that must disappear (e.g. a runner token shown once): deleted by the cron after delete_at.
CREATE TABLE tg_ephemeral (
  id TEXT PRIMARY KEY,
  chat_ref TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  delete_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX idx_tg_ephemeral_due ON tg_ephemeral(deleted_at, delete_at);
