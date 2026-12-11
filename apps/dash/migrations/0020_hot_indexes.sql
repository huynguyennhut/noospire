-- 0020: indexes for the statements that read the most rows in production (D1 insights, 2026-12-10). Without them the
-- per-minute cron and the notification bell read 5.7 M rows/day and exhausted the D1 daily quota (every request 500).
CREATE INDEX IF NOT EXISTS idx_intel_adv_created ON intel_advisories(created_at);
CREATE INDEX IF NOT EXISTS idx_tg_cb_watch ON tg_callbacks(action, used_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(org_id, last_scan_run_id);
