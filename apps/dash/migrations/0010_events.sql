-- Shared event bus (integrator seam). Producers (scans, intel, AI, monitors, ownership) append rows;
-- the notification module (0012) fans them out to channels and the in-app notification center.
CREATE TABLE notification_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                  -- e.g. finding.new, finding.resolved, scan.completed, intel.match, asset.discovered, ownership.lapsed, cert.expiring, recheck.requested
  severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('CRITICAL','HIGH','MEDIUM','LOW','INFO')),
  title TEXT NOT NULL,                 -- short, already localized (vi) — en in data.title_en
  body TEXT,
  object_type TEXT,
  object_id TEXT,
  asset_id TEXT,
  data TEXT NOT NULL DEFAULT '{}',     -- JSON, redacted, small (≤ 8 KiB)
  dedupe_key TEXT,                     -- same (org, dedupe_key) within 24 h is dropped
  created_at TEXT NOT NULL,
  dispatched_at TEXT                   -- set by the notification dispatcher
);
CREATE INDEX idx_nev_org ON notification_events(org_id, created_at DESC);
CREATE INDEX idx_nev_pending ON notification_events(dispatched_at, created_at);
CREATE INDEX idx_nev_dedupe ON notification_events(org_id, dedupe_key, created_at);
