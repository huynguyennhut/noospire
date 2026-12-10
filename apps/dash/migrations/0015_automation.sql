-- 0015 — scan batches ("scan all"), org-wide automatic scanning on an interval, security-news auto check.
-- Additive only. A batch never bypasses the per-run gates: the cron pump calls orchestrator.createRun for each asset
-- (ownership, scope, consent, tier, concurrency, daily quota), so a batch just queues assets and drains them in order.

CREATE TABLE scan_batches (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL','SCHEDULE')),
  profile_id TEXT NOT NULL,
  engines TEXT,                         -- JSON string[] subset of the profile's engines; NULL = whole profile
  consent TEXT,                         -- JSON {text_version, accepted_by, accepted_at} for L1 profiles
  pending TEXT NOT NULL DEFAULT '[]',   -- JSON asset ids still to queue, in order
  items TEXT NOT NULL DEFAULT '[]',     -- JSON [{asset_id, run_id?, code?}]
  total INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','RUNNING','DONE','STOPPED','CANCELLED')),
  stop_reason TEXT,
  notify_chat_ref TEXT,                 -- Telegram chat to report to (telegram_chats.chat_ref); NULL = none
  notify_message_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_scan_batches_org ON scan_batches(org_id, created_at);
CREATE INDEX idx_scan_batches_active ON scan_batches(status);

CREATE TABLE org_automation (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  scan_enabled INTEGER NOT NULL DEFAULT 0,
  interval_hours INTEGER NOT NULL DEFAULT 6 CHECK (interval_hours IN (3,6,12,24,168)),
  profile_id TEXT NOT NULL DEFAULT 'QUICK',
  engines TEXT,
  consent TEXT,
  next_scan_at TEXT,
  last_batch_id TEXT,
  last_status TEXT,                     -- STARTED | batch_active | <error code>
  news_enabled INTEGER NOT NULL DEFAULT 0,
  news_last_at TEXT,                    -- advisories created after this were already announced
  news_min_cvss REAL,                   -- NULL = every new KEV entry; matched ones are always announced
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_org_automation_due ON org_automation(scan_enabled, next_scan_at);
