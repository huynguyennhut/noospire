-- D1 read budget (the free plan's daily limit was hit on 2026-12-10): hourly uptime totals instead of raw samples,
-- and an index for "findings created since".
DROP TABLE IF EXISTS uptime_samples;
CREATE TABLE uptime_hours (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  hour TEXT NOT NULL,               -- 2026-12-10T07 (UTC)
  n INTEGER NOT NULL,
  up INTEGER NOT NULL,
  ms INTEGER NOT NULL,              -- sum of response times of the checks that were up
  last_at TEXT NOT NULL,
  last_up INTEGER NOT NULL,
  last_status INTEGER NOT NULL,     -- HTTP status, 0 = no answer
  last_ms INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (org_id, hour, asset_id)
);
CREATE INDEX IF NOT EXISTS idx_findings_created ON findings(org_id, created_at);
