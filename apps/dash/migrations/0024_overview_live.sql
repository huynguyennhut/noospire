-- Live checks, security news, pin only while scanning, and Internet-exposure discovery in the deep profiles.
CREATE TABLE uptime_samples (
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  up INTEGER NOT NULL,
  status INTEGER NOT NULL,          -- HTTP status, 0 = no answer
  latency_ms INTEGER NOT NULL,
  error TEXT,
  PRIMARY KEY (asset_id, at)
);
CREATE INDEX idx_uptime_org ON uptime_samples(org_id, at);

CREATE TABLE intel_news (
  url TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  published_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX idx_intel_news_at ON intel_news(published_at);

-- The status card is pinned only while a scan runs; existing cards are pinned now.
ALTER TABLE tg_status_cards ADD COLUMN pinned INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tg_status_cards ADD COLUMN batch_id TEXT;

UPDATE scan_profiles SET engines = json_insert(engines, '$[#]', 'ct_discovery')
 WHERE id IN ('STANDARD','ADVANCED') AND engines NOT LIKE '%ct_discovery%';
