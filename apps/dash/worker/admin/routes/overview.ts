// OWNER: admin-api agent (docs/WORKPLAN2.md). Platform overview (docs/ADMIN_API.md § Overview).
// Aggregates only: counts and metadata, never finding text/evidence.
import { Hono } from 'hono';
import type { AdminEnv } from '../lib';
import { now, parseJson } from '../../lib/util';
import { OPEN_STATUSES, SEVERITIES } from '../../lib/types';
import { sourceState, type SourceState } from '../../lib/report-data';

const r = new Hono<AdminEnv>();

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const DAY = 86_400_000;
const OPEN_IN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');

r.get('/', async (c) => {
  const db = c.env.DB;
  const t = now();
  const d1 = ago(DAY), d7 = ago(7 * DAY);
  const [orgs, users, assets, sev, imp, srcs, reports, pending, job] = await db.batch([
    db.prepare('SELECT status, COUNT(*) AS n FROM organizations GROUP BY status'),
    db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN disabled_at IS NOT NULL THEN 1 ELSE 0 END) AS disabled FROM users'),
    db.prepare('SELECT COUNT(*) AS n FROM assets WHERE archived_at IS NULL'),
    db.prepare(`SELECT severity, COUNT(*) AS n FROM findings WHERE status IN (${OPEN_IN}) GROUP BY severity`),
    db.prepare(`SELECT
        SUM(CASE WHEN received_at > ?1 AND status = 'SUCCEEDED' THEN 1 ELSE 0 END) AS s24,
        SUM(CASE WHEN received_at > ?1 AND status = 'FAILED' THEN 1 ELSE 0 END) AS f24,
        SUM(CASE WHEN status = 'SUCCEEDED' THEN 1 ELSE 0 END) AS s7,
        SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS f7
      FROM imports WHERE received_at > ?2`).bind(d1, d7),
    db.prepare('SELECT health, last_success_at, last_error_at, expected_interval_hours FROM sources WHERE archived_at IS NULL'),
    db.prepare('SELECT COUNT(*) AS n FROM reports WHERE created_at > ?').bind(d7),
    db.prepare(`SELECT id, name, created_at, profile FROM organizations WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT 20`),
    db.prepare('SELECT started_at, finished_at, ok, summary FROM job_runs ORDER BY started_at DESC LIMIT 1'),
  ]);

  const by_status: Record<string, number> = { PENDING: 0, ACTIVE: 0, SUSPENDED: 0, REJECTED: 0 };
  for (const o of orgs.results as { status: string; n: number }[]) by_status[o.status] = o.n;
  const u = (users.results[0] ?? {}) as { total?: number; disabled?: number };
  const open: Record<string, number> = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  for (const s of sev.results as { severity: string; n: number }[]) open[s.severity] = s.n;
  const i = (imp.results[0] ?? {}) as Record<string, number | null>;
  const sources: Record<SourceState, number> = { never: 0, error: 0, stale: 0, fresh: 0 };
  for (const s of srcs.results as Parameters<typeof sourceState>[0][]) sources[sourceState(s, t)]++;
  const j = job.results[0] as { started_at: string; finished_at: string | null; ok: number; summary: string } | undefined;

  return c.json({
    orgs: { total: Object.values(by_status).reduce((a, b) => a + b, 0), by_status },
    users: { total: u.total ?? 0, disabled: u.disabled ?? 0 },
    assets_total: (assets.results[0] as { n: number }).n,
    findings_open_by_severity: open,
    imports: {
      last_24h: { succeeded: i.s24 ?? 0, failed: i.f24 ?? 0 },
      last_7d: { succeeded: i.s7 ?? 0, failed: i.f7 ?? 0 },
    },
    sources,
    reports_last_7d: (reports.results[0] as { n: number }).n,
    pending_queue: (pending.results as { id: string; name: string; created_at: string; profile: string }[])
      .map((p) => ({ id: p.id, name: p.name, created_at: p.created_at, profile: parseJson(p.profile, {}) })),
    jobs: j ? { last_run_at: j.finished_at ?? j.started_at, ok: !!j.ok, summary: parseJson(j.summary, {}) } : { last_run_at: null, ok: null, summary: null },
    generated_at: t,
  });
});

export default r;
