-- S4: security intelligence, technology inventory, remediation workflow, posture index (owner: intel agent).
-- Global (not per-tenant): intel_feeds, intel_advisories, intel_advisory_products.
-- Per-tenant (org_id on every row, always filtered by it): asset_technologies, intel_matches,
-- remediation_tasks (+ findings, notes), posture_snapshots. Per-user: user_preferences.

-- ---------- Technology inventory (filled by the post-ingest hook in lib/techinv.ts) ----------
CREATE TABLE asset_technologies (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  product TEXT NOT NULL,                 -- canonical key (lib/techinv.ts CATALOG) or slug of the observed name
  name TEXT NOT NULL,                    -- display name
  version TEXT,                          -- ONLY when explicitly observed; never guessed
  ecosystem TEXT,                        -- OSV ecosystem (npm, PyPI, Packagist, Maven…) when the product maps to a package
  package TEXT,
  source_engine TEXT NOT NULL,           -- http_config | nuclei_safe | zap_baseline | …
  source_kind TEXT NOT NULL,             -- header:server | header:x-powered-by | header:x-generator | meta:generator | cookie | nuclei | zap
  evidence TEXT,                         -- short redacted observed string (≤ 200), e.g. "Server: nginx/1.18.0"
  evidence_ref TEXT,                     -- scan_run id the observation came from
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (org_id, asset_id, source_engine, source_kind, product)
);
CREATE INDEX idx_tech_org ON asset_technologies(org_id, asset_id);
CREATE INDEX idx_tech_product ON asset_technologies(product);

-- ---------- Feeds (global) ----------
CREATE TABLE intel_feeds (
  id TEXT PRIMARY KEY CHECK (id IN ('kev','epss','osv','nvd','match')),
  etag TEXT,
  last_modified TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_status TEXT CHECK (last_status IN ('OK','NOT_MODIFIED','ERROR','SKIPPED')),
  last_error TEXT,
  items_total INTEGER NOT NULL DEFAULT 0,
  items_changed INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}'
);
INSERT INTO intel_feeds (id) VALUES ('kev'), ('epss'), ('osv'), ('nvd'), ('match');

-- One row per vulnerability. id = CVE id when the source gives one, else the OSV id (GHSA-…, PYSEC-…).
CREATE TABLE intel_advisories (
  id TEXT PRIMARY KEY,
  cve TEXT,
  aliases TEXT NOT NULL DEFAULT '[]',
  sources TEXT NOT NULL DEFAULT '[]',    -- e.g. ["KEV","NVD","OSV","EPSS"]
  title TEXT,
  summary TEXT,
  vendor TEXT,                           -- as published (KEV vendorProject)
  product_name TEXT,                     -- as published (KEV product)
  affected TEXT NOT NULL DEFAULT '[]',   -- JSON [{product, ecosystem?, package?, ranges:[{gte?,gt?,lt?,lte?,eq?}]}]
  kev INTEGER NOT NULL DEFAULT 0,
  kev_date_added TEXT,
  kev_due_date TEXT,
  kev_ransomware INTEGER NOT NULL DEFAULT 0,
  kev_action TEXT,
  epss REAL,
  epss_percentile REAL,
  epss_date TEXT,
  cvss REAL,
  published_at TEXT,
  modified_at TEXT,
  nvd_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_adv_cve ON intel_advisories(cve);
CREATE INDEX idx_adv_kev ON intel_advisories(kev, kev_date_added);

-- Product keys an advisory concerns (lookup index for matching).
CREATE TABLE intel_advisory_products (
  advisory_id TEXT NOT NULL REFERENCES intel_advisories(id) ON DELETE CASCADE,
  product TEXT NOT NULL,
  PRIMARY KEY (advisory_id, product)
);
CREATE INDEX idx_advprod_product ON intel_advisory_products(product);

-- Per-org matches (advisory × asset technology). Never shared across orgs.
CREATE TABLE intel_matches (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  advisory_id TEXT NOT NULL,
  product TEXT NOT NULL,
  tech_id TEXT,
  observed_version TEXT,
  match_type TEXT NOT NULL CHECK (match_type IN ('VERSION','PRODUCT')),
  confidence TEXT NOT NULL CHECK (confidence IN ('LOW','MEDIUM','HIGH')),
  finding_id TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (org_id, asset_id, advisory_id)
);
CREATE INDEX idx_match_org ON intel_matches(org_id, asset_id);
CREATE INDEX idx_match_adv ON intel_matches(advisory_id);

-- ---------- Remediation workflow ----------
CREATE TABLE remediation_tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  asset_id TEXT,
  kind TEXT NOT NULL DEFAULT 'REMEDIATION' CHECK (kind IN ('REMEDIATION','CHECK_REQUEST')),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','RECHECK_PENDING','DONE','CANCELLED')),
  assignee_user_id TEXT REFERENCES users(id),
  created_by TEXT NOT NULL,
  due_at TEXT,
  recheck_run_id TEXT,
  recheck_finding_id TEXT,
  recheck_engine_id TEXT,
  recheck_requested_by TEXT,
  recheck_requested_at TEXT,
  recheck_result TEXT CHECK (recheck_result IN ('FIXED','STILL_PRESENT','INCONCLUSIVE','FAILED')),
  recheck_finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX idx_tasks_org ON remediation_tasks(org_id, status);
CREATE INDEX idx_tasks_assignee ON remediation_tasks(org_id, assignee_user_id);
CREATE INDEX idx_tasks_recheck ON remediation_tasks(recheck_run_id) WHERE recheck_run_id IS NOT NULL AND recheck_result IS NULL;

CREATE TABLE remediation_task_findings (
  task_id TEXT NOT NULL REFERENCES remediation_tasks(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  PRIMARY KEY (task_id, finding_id)
);
CREATE INDEX idx_task_findings ON remediation_task_findings(org_id, finding_id);

CREATE TABLE remediation_task_notes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES remediation_tasks(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  author TEXT NOT NULL,                  -- 'user:<id>' | 'system'
  body TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX idx_task_notes ON remediation_task_notes(org_id, task_id, at);

-- ---------- Posture index (docs/product/POSTURE_INDEX.md) ----------
-- Immutable daily snapshot per org (INSERT OR IGNORE on UNIQUE(org_id, day)).
CREATE TABLE posture_snapshots (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  method_version TEXT NOT NULL,
  aggregate REAL,                        -- NULL = insufficient coverage
  band TEXT,
  coverage REAL,                         -- assessed weight / applicable weight
  body TEXT NOT NULL,                    -- {weights, categories{score,coverage,finding_ids,run_ids}, assets{id: aggregate}}
  computed_at TEXT NOT NULL,
  UNIQUE (org_id, day)
);

-- ---------- Per-user UI preference (Simple / Advanced) ----------
CREATE TABLE user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ui_mode TEXT NOT NULL DEFAULT 'SIMPLE' CHECK (ui_mode IN ('SIMPLE','ADVANCED')),
  updated_at TEXT NOT NULL
);
