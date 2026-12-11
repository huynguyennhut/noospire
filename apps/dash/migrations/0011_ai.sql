-- S6 AI layer (owner: AI agent). Explanations grounded only in stored evidence.
-- Additive only: three new tables, no changes to existing ones. The per-org monthly token budget
-- lives in organizations.limits JSON (`ai_tokens_per_month`, default in worker/lib/types.ts).

-- Org BYO Claude key: AES-GCM ciphertext (lib/crypto, DATA_KEY, AAD = `ai_key:<org_id>`).
-- Write-only: the API returns only `key_hint` (last 4 chars), never the ciphertext or the key.
CREATE TABLE ai_settings (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  key_ciphertext TEXT,
  key_hint TEXT,
  key_set_by TEXT,
  key_set_at TEXT,
  byo_use_gateway INTEGER NOT NULL DEFAULT 0,      -- BYO key goes to the official API unless the org opts in
  org_enabled INTEGER NOT NULL DEFAULT 1,          -- org OWNER/ADMIN switch
  platform_disabled INTEGER NOT NULL DEFAULT 0,    -- platform admin switch
  updated_at TEXT NOT NULL
);

-- Cached structured answers. One row per (org, kind, object, input hash, locale, model):
-- the input hash covers the redacted finding + evidence (or run diff) sent to the model, so any
-- evidence change produces a new row. `cited` holds the server-validated ids.
CREATE TABLE ai_cache (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('EXPLAIN','RUN_SUMMARY')),
  object_id TEXT NOT NULL,               -- finding id (EXPLAIN) | scan run id (RUN_SUMMARY)
  project_id TEXT,
  asset_id TEXT,
  input_hash TEXT NOT NULL,
  locale TEXT NOT NULL CHECK (locale IN ('vi','en')),
  model TEXT NOT NULL,
  answer TEXT NOT NULL,                  -- JSON (validated structured output)
  cited TEXT NOT NULL DEFAULT '[]',
  meta TEXT NOT NULL DEFAULT '{}',       -- JSON (e.g. compare_to run id, diff counts)
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, kind, object_id, input_hash, locale, model)
);
CREATE INDEX idx_ai_cache_obj ON ai_cache(org_id, kind, object_id, locale, created_at);

-- Metering: one row per upstream call (cache hits are not recorded). Used for the monthly
-- budget, the per-user rate limit and the admin usage panel.
CREATE TABLE ai_usage (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT,
  feature TEXT NOT NULL CHECK (feature IN ('EXPLAIN','RUN_SUMMARY','ASK')),
  model TEXT NOT NULL,
  key_source TEXT NOT NULL CHECK (key_source IN ('ORG','PLATFORM')),
  provider TEXT NOT NULL DEFAULT 'anthropic' CHECK (provider IN ('anthropic','gateway')),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,                 -- OK | REFUSAL | MAX_TOKENS | BAD_OUTPUT | CITATION_REJECTED | UPSTREAM_ERROR
  created_at TEXT NOT NULL
);
CREATE INDEX idx_ai_usage_org ON ai_usage(org_id, created_at);
CREATE INDEX idx_ai_usage_user ON ai_usage(user_id, created_at);
