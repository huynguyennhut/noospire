// OWNER: orchestrator. Admin scan jobs: list with filters, retry DEAD/FAILED, cancel. Metadata only (no findings/evidence).
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { redact } from '../../lib/redact';
import { now, pageParams, parseJson } from '../../lib/util';
import { rollUpRun, type JobRow } from '../../lib/orchestrator';
import { platformAuditStmt, requireStepUp, requireSuperadmin, type AdminEnv, type PlatformAction } from '../lib';

const r = new Hono<AdminEnv>();
const act = (a: string) => a as PlatformAction;

r.get('/', async (c) => {
  const { page, size, offset } = pageParams((k) => c.req.query(k));
  const where: string[] = ['1=1'];
  const binds: unknown[] = [];
  const f = (col: string, q: string, re: RegExp) => { const v = c.req.query(q); if (v && re.test(v)) { where.push(`${col} = ?`); binds.push(v); } };
  f('j.status', 'status', /^[A-Z]{4,10}$/);
  f('j.engine_id', 'engine_id', /^[a-z0-9_]{3,40}$/);
  f('j.org_id', 'org_id', /^[a-z]+_[a-z0-9]+$/);
  f('j.execution', 'execution', /^(WORKER|RUNNER)$/);
  f('j.run_id', 'run_id', /^run_[a-z0-9]+$/);
  const w = where.join(' AND ');
  const db = c.env.DB;
  const [items, total] = await db.batch([
    db.prepare(`SELECT j.*, o.name AS org_name, r.profile_id, r.status AS run_status, rn.name AS runner_name
                  FROM scan_jobs j JOIN scan_runs r ON r.id = j.run_id JOIN organizations o ON o.id = j.org_id LEFT JOIN runners rn ON rn.id = j.leased_by
                 WHERE ${w} ORDER BY j.created_at DESC, j.id LIMIT ? OFFSET ?`).bind(...binds, size, offset),
    db.prepare(`SELECT COUNT(*) AS n FROM scan_jobs j WHERE ${w}`).bind(...binds),
  ]);
  type Row = JobRow & { org_name: string; profile_id: string; run_status: string; runner_name: string | null };
  return c.json({
    items: (items.results as Row[]).map((j) => ({
      id: j.id, run_id: j.run_id, org: { id: j.org_id, name: j.org_name }, profile_id: j.profile_id, run_status: j.run_status, engine_id: j.engine_id,
      execution: j.execution, status: j.status, attempts: j.attempts, max_attempts: j.max_attempts, target: parseJson<{ host?: string }>(j.input, {}).host ?? null,
      leased_by: j.leased_by === 'worker' ? 'worker' : j.runner_name ?? j.leased_by, lease_expires_at: j.lease_expires_at, available_at: j.available_at,
      error: redact(j.error, 300), created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at,
    })),
    page, size, total: (total.results[0] as { n: number }).n,
  });
});

const Reason = z.object({ reason: z.string().trim().min(5).max(500) });

r.post('/:id/retry', async (c) => {
  requireSuperadmin(c);
  requireStepUp(c);
  const b = parseWith(Reason, await readJsonBody(c.req, 8 * 1024));
  const j = await c.env.DB.prepare('SELECT j.*, r.status AS run_status FROM scan_jobs j JOIN scan_runs r ON r.id = j.run_id WHERE j.id = ?')
    .bind(c.req.param('id')).first<JobRow & { run_status: string }>();
  if (!j) throw notFound();
  if (j.status !== 'DEAD' && j.status !== 'FAILED') throw new HttpError(409, 'conflict', 'Only DEAD or FAILED jobs can be retried');
  if (j.run_status === 'CANCELLED') throw new HttpError(409, 'conflict', 'The scan was cancelled');
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE scan_jobs SET status = 'QUEUED', attempts = 0, available_at = ?, finished_at = NULL, leased_by = NULL, lease_expires_at = NULL,
                       error = NULL WHERE id = ? AND status IN ('DEAD','FAILED')`).bind(t, j.id),
    // Re-open the run so roll-up can finish it again.
    c.env.DB.prepare(`UPDATE scan_runs SET status = 'RUNNING', finished_at = NULL WHERE id = ? AND status IN ('SUCCEEDED','PARTIAL','FAILED')`).bind(j.run_id),
    platformAuditStmt(c.env.DB, { admin: c.get('admin'), action: act('job.retry'), orgId: j.org_id, objectType: 'scan_job', objectId: j.id, meta: { reason: b.reason, engine_id: j.engine_id } }),
  ]);
  await rollUpRun(c.env.DB, j.run_id);
  return c.json({ id: j.id, status: 'QUEUED' });
});

r.post('/:id/cancel', async (c) => {
  requireSuperadmin(c);
  requireStepUp(c);
  const b = parseWith(Reason, await readJsonBody(c.req, 8 * 1024));
  const j = await c.env.DB.prepare('SELECT * FROM scan_jobs WHERE id = ?').bind(c.req.param('id')).first<JobRow>();
  if (!j) throw notFound();
  if (j.status !== 'QUEUED' && j.status !== 'LEASED') throw new HttpError(409, 'conflict', 'Only queued or leased jobs can be cancelled');
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE scan_jobs SET status = 'CANCELLED', finished_at = ?, lease_expires_at = NULL, error = 'cancelled_by_platform'
                       WHERE id = ? AND status IN ('QUEUED','LEASED')`).bind(now(), j.id),
    platformAuditStmt(c.env.DB, { admin: c.get('admin'), action: act('job.cancel'), orgId: j.org_id, objectType: 'scan_job', objectId: j.id, meta: { reason: b.reason, engine_id: j.engine_id } }, true),
  ]);
  await rollUpRun(c.env.DB, j.run_id);
  return c.json({ id: j.id, status: 'CANCELLED' });
});

export default r;
