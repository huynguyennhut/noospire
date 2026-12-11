-- Durable Telegram export/delivery. No stored chat IDs, credentials, or evidence in task rows.
CREATE TABLE telegram_report_jobs (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_ref TEXT NOT NULL REFERENCES telegram_chats(chat_ref) ON DELETE CASCADE,
  message_id INTEGER,
  request TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK(status IN ('QUEUED','RUNNING','SENT','FAILED')),
  stage TEXT NOT NULL DEFAULT 'QUEUED',
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until TEXT,
  available_at TEXT NOT NULL,
  artifact TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_tg_reports_pending ON telegram_report_jobs(status, available_at, lease_until);
-- Runner heartbeats previously discarded message/percent; keep bounded, redacted telemetry.
ALTER TABLE scan_jobs ADD COLUMN progress TEXT;
