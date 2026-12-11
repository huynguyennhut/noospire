-- 0016 — Telegram update de-duplication. Telegram re-delivers an update when the webhook answers slowly (e.g. an AI
-- answer); each update_id is processed once. Rows older than 2 days are purged by the engine cron.
CREATE TABLE tg_updates (
  update_id INTEGER PRIMARY KEY,
  received_at TEXT NOT NULL
);
CREATE INDEX idx_tg_updates_at ON tg_updates(received_at);
