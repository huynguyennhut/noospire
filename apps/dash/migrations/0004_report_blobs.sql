-- Fallback report storage for accounts without R2: bytes split into ≤ 512 KiB chunks
-- (D1 caps a row at ~2 MB). Keyed by the same object key as R2 would use.
CREATE TABLE report_blobs (
  key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  org_id TEXT NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (key, seq)
);
CREATE INDEX idx_report_blobs_org ON report_blobs(org_id);
