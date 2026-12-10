-- 0022: the every-minute sweep for finished-but-still-open runs (lib/orchestrator.ts closeOrphanRuns).
CREATE INDEX IF NOT EXISTS idx_scan_runs_open ON scan_runs(status, created_at);
