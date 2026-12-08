-- Round 3 (assets agent): small additions on top of 0005 for ownership/discovery/OpenAPI.
-- Ownership lookups by asset (panel, revoke-on-identifier-change, recompute).
CREATE INDEX IF NOT EXISTS idx_ownv_asset ON ownership_verifications(org_id, asset_id, status);
-- OpenAPI re-imports report "updated"; keep when an endpoint last changed.
ALTER TABLE api_endpoints ADD COLUMN updated_at TEXT;
-- Assets list filters on ownership state; discovered children per parent are covered by idx_assets_parent.
CREATE INDEX IF NOT EXISTS idx_assets_verif ON assets(org_id, verification_status);
