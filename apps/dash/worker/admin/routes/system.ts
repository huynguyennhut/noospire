// OWNER: admin-api agent (docs/WORKPLAN2.md). System health (docs/ADMIN_API.md § System).
// Import errors are re-redacted on output (defence in depth) and truncated.
import { Hono } from 'hono';
import { parseJson } from '../../lib/util';
import { redact } from '../../lib/redact';
import type { AdminEnv } from '../lib';
import { dispatcherHealth } from './notifications'; // S5

const r = new Hono<AdminEnv>();

// Fixed allow-list (identifiers are never taken from input).
const TABLES = ['users', 'organizations', 'memberships', 'projects', 'assets', 'sources', 'source_tokens', 'imports',
  'findings', 'exceptions', 'reports', 'audit_log', 'sessions', 'admin_sessions', 'platform_admins', 'platform_audit', 'job_runs'] as const;

r.get('/', async (c) => {
  const db = c.env.DB;
  const [jobs, counts, failing, late] = await db.batch([
    db.prepare('SELECT id, job, started_at, finished_at, ok, summary FROM job_runs ORDER BY started_at DESC LIMIT 20'),
    db.prepare(`SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(', ')}`),
    db.prepare(`SELECT i.id, o.id AS org_id, o.name AS org_name, s.id AS source_id, s.name AS source_name, i.error, i.received_at
                  FROM imports i JOIN organizations o ON o.id = i.org_id JOIN sources s ON s.id = i.source_id
                 WHERE i.status = 'FAILED' ORDER BY i.received_at DESC LIMIT 20`),
    db.prepare(`SELECT o.id AS org_id, o.name AS org_name, s.id AS source_id, s.name AS source_name, s.last_success_at, s.expected_interval_hours
                  FROM sources s JOIN organizations o ON o.id = s.org_id
                 WHERE s.archived_at IS NULL AND s.expected_interval_hours IS NOT NULL AND o.status = 'ACTIVE'
                   AND (s.last_success_at IS NULL OR (julianday('now') - julianday(s.last_success_at)) * 24 > s.expected_interval_hours)
                 ORDER BY s.last_success_at IS NOT NULL, s.last_success_at ASC LIMIT 50`),
  ]);
  type Fail = { id: string; org_id: string; org_name: string; source_id: string; source_name: string; error: string | null; received_at: string };
  type Late = { org_id: string; org_name: string; source_id: string; source_name: string; last_success_at: string | null; expected_interval_hours: number };
  return c.json({
    env: c.env.APP_ENV,
    jobs: (jobs.results as { ok: number; summary: string }[]).map((j) => ({ ...j, ok: !!j.ok, summary: parseJson(j.summary, {}) })),
    d1: counts.results[0] ?? {},
    failing_imports: (failing.results as Fail[]).map((f) => ({
      id: f.id, org: { id: f.org_id, name: f.org_name }, source: { id: f.source_id, name: f.source_name },
      error: redact(f.error, 500), at: f.received_at,
    })),
    late_sources: (late.results as Late[]).map((l) => ({
      org: { id: l.org_id, name: l.org_name }, source: { id: l.source_id, name: l.source_name },
      last_success_at: l.last_success_at, expected_interval_hours: l.expected_interval_hours,
    })),
    notifications: await dispatcherHealth(db).catch(() => null), // S5: read-only dispatcher health
  });
});

export default r;
