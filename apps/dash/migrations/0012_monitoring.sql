-- S5 continuous monitoring + notifications + integrations (owner: monitoring/notifications).
-- Consumes the shared event bus `notification_events` (0010, integrator-owned; unchanged here).
--
-- monitors            : per-asset schedule. kind SCAN runs a scan profile through the orchestrator (same
--                       ownership/scope/consent/quota/concurrency gates as a manual run); kind CT_DISCOVERY
--                       re-runs Certificate Transparency discovery weekly on a VERIFIED DOMAIN (new names land
--                       in the scope approval queue as PENDING_APPROVAL; never auto-approved).
-- notification_channels: EMAIL | TELEGRAM | WEBHOOK | SLACK | TEAMS | DISCORD, each with its own delivery rule
--                       (event kinds, minimum severity, IMMEDIATE vs daily DIGEST, optional quiet hours).
--                       Destination secrets (webhook URL, HMAC secret, Telegram chat id) are AES-GCM encrypted
--                       with DATA_KEY (lib/crypto.ts) and are write-only through the API.
-- notification_deliveries: one row per (channel, event); retries with backoff; DEAD after max attempts.
-- notification_reads  : in-app notification center read state (per user).
-- telegram_*          : chat linking codes, user-bound bot chats, per-chat rate limit.

CREATE TABLE monitors (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'SCAN' CHECK (kind IN ('SCAN','CT_DISCOVERY')),
  profile_id TEXT NOT NULL DEFAULT 'QUICK',
  cadence TEXT NOT NULL DEFAULT 'DAILY' CHECK (cadence IN ('DAILY','WEEKLY')),
  hour INTEGER NOT NULL DEFAULT 2 CHECK (hour BETWEEN 0 AND 23),         -- local hour in `timezone`
  weekday INTEGER CHECK (weekday BETWEEN 0 AND 6),                         -- WEEKLY only (0 = Sunday)
  timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  enabled INTEGER NOT NULL DEFAULT 1,
  consent TEXT,                                                            -- JSON {accepted_by, accepted_at, text_version} for L1 profiles
  next_run_at TEXT,
  last_run_at TEXT,
  last_run_id TEXT,
  last_status TEXT,                                                        -- QUEUED | run status | blocked reason code
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,                -- NULL = system (auto CT discovery)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, asset_id, kind)
);
CREATE INDEX idx_monitors_due ON monitors(enabled, next_run_at);
CREATE INDEX idx_monitors_org ON monitors(org_id, kind);

CREATE TABLE notification_channels (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('EMAIL','TELEGRAM','WEBHOOK','SLACK','TEAMS','DISCORD')),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('PENDING','ACTIVE','DISABLED')),
  config TEXT NOT NULL DEFAULT '{}',          -- non-secret display/config: {host, recipients, chat_title, locale}
  secret_enc TEXT,                            -- AES-GCM JSON {url?, secret?, chat_id?}; never returned
  -- delivery rule
  kinds TEXT NOT NULL DEFAULT '[]',           -- JSON array of event kinds; [] = all
  min_severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (min_severity IN ('CRITICAL','HIGH','MEDIUM','LOW','INFO')),
  mode TEXT NOT NULL DEFAULT 'IMMEDIATE' CHECK (mode IN ('IMMEDIATE','DIGEST')),
  digest_hour INTEGER NOT NULL DEFAULT 8 CHECK (digest_hour BETWEEN 0 AND 23),
  quiet_start INTEGER CHECK (quiet_start BETWEEN 0 AND 23),
  quiet_end INTEGER CHECK (quiet_end BETWEEN 0 AND 23),
  timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  -- health
  failure_count INTEGER NOT NULL DEFAULT 0,  -- consecutive failed attempts; reset on success
  last_error TEXT,
  last_success_at TEXT,
  last_digest_day TEXT,                       -- local YYYY-MM-DD of the last digest sent
  retry_after TEXT,                           -- digest retry backoff after a failed digest send
  disabled_reason TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_nch_org ON notification_channels(org_id, status);

CREATE TABLE notification_deliveries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  event_id TEXT,                              -- NULL for test sends
  status TEXT NOT NULL CHECK (status IN ('QUEUED','SENDING','DIGEST','SENT','DEAD','SUPPRESSED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE (channel_id, event_id)
);
CREATE INDEX idx_ndel_due ON notification_deliveries(status, next_attempt_at);
CREATE INDEX idx_ndel_channel ON notification_deliveries(channel_id, status);

CREATE TABLE notification_reads (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY (user_id, event_id)
);
-- "Mark all read" watermark per user and org.
CREATE TABLE notification_read_marks (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_before TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

-- One-time codes for `/start <code>` / `/link <code>`. kind USER binds the chat to a NoosPire user (bot commands +
-- personal notification channels); kind CHANNEL binds an org notification channel created in the dash.
CREATE TABLE telegram_link_codes (
  code_hash TEXT PRIMARY KEY,                 -- sha256(code)
  kind TEXT NOT NULL DEFAULT 'CHANNEL' CHECK (kind IN ('USER','CHANNEL')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  org_id TEXT REFERENCES organizations(id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES notification_channels(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX idx_tg_codes_channel ON telegram_link_codes(channel_id);
CREATE INDEX idx_tg_codes_user ON telegram_link_codes(user_id, kind);

-- A Telegram chat bound to one NoosPire user (private chats by default). Commands run as that user, with the
-- RBAC of their membership in active_org_id (re-resolved on every update). chat id encrypted with DATA_KEY.
CREATE TABLE telegram_chats (
  chat_ref TEXT PRIMARY KEY,                  -- sha256('tgchat:' || chat_id): lookup key only
  chat_id_enc TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'private',
  tg_user_ref TEXT,                           -- sha256('tguser:' || from.id) of the account that linked it
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_org_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  locale TEXT NOT NULL DEFAULT 'vi',
  linked_via TEXT NOT NULL DEFAULT 'code' CHECK (linked_via IN ('code','platform_admin')),
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX idx_tg_chats_user ON telegram_chats(user_id);

-- Per-chat fixed-window rate limit for bot updates (known and unknown chats).
CREATE TABLE telegram_rate (
  chat_ref TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);

-- Opaque inline-button tokens: callback_data is `t:<token>`; nothing forgeable travels in it. Every press re-resolves
-- the user's membership/RBAC. State-changing buttons are single-use with a short expiry.
CREATE TABLE tg_callbacks (
  token TEXT PRIMARY KEY,
  chat_ref TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  single_use INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX idx_tg_cb_exp ON tg_callbacks(expires_at);

-- Trend queries (open findings by severity over time) and change detection lookups.
CREATE INDEX IF NOT EXISTS idx_findings_trend ON findings(org_id, first_seen_at);
CREATE INDEX IF NOT EXISTS idx_fevents_status ON finding_events(org_id, kind, at);
