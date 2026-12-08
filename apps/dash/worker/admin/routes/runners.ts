// OWNER: orchestrator. Admin runners: list, create (token shown once; SUPERADMIN + step-up), disable/enable.
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { id as newId, now, parseJson } from '../../lib/util';
import { mintRunnerToken } from '../../routes/runner-api';
import { platformAuditStmt, requireStepUp, requireSuperadmin, type AdminEnv, type PlatformAction } from '../lib';

const r = new Hono<AdminEnv>();
const act = (a: string) => a as PlatformAction;
interface RunnerRow { id: string; name: string; token_prefix: string; engines: string; version: string | null; last_heartbeat_at: string | null; disabled_at: string | null; created_at: string }
const view = (x: RunnerRow) => ({
  id: x.id, name: x.name, token_prefix: x.token_prefix, engines: parseJson<string[]>(x.engines, []), version: x.version,
  last_heartbeat_at: x.last_heartbeat_at, disabled_at: x.disabled_at, created_at: x.created_at,
  online: !!x.last_heartbeat_at && Date.now() - new Date(x.last_heartbeat_at).getTime() < 5 * 60_000 && !x.disabled_at,
});

r.get('/', async (c) => {
  const rs = await c.env.DB.prepare(`SELECT r.id, r.name, r.token_prefix, r.engines, r.version, r.last_heartbeat_at, r.disabled_at, r.created_at,
      (SELECT COUNT(*) FROM scan_jobs j WHERE j.leased_by = r.id AND j.status = 'LEASED') AS leased
      FROM runners r ORDER BY r.created_at DESC`).all<RunnerRow & { leased: number }>();
  return c.json(rs.results.map((x) => ({ ...view(x), leased_jobs: x.leased })));
});

r.post('/', async (c) => {
  requireSuperadmin(c);
  requireStepUp(c);
  const b = parseWith(z.object({ name: z.string().trim().min(2).max(80) }), await readJsonBody(c.req, 8 * 1024));
  const { token, prefix, hash } = await mintRunnerToken();
  const id = newId('rnr');
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO runners (id, name, token_hash, token_prefix, engines, created_at) VALUES (?,?,?,?,?,?)').bind(id, b.name, hash, prefix, '[]', t),
    platformAuditStmt(c.env.DB, { admin: c.get('admin'), action: act('runner.create'), objectType: 'runner', objectId: id, meta: { name: b.name, prefix } }),
  ]);
  return c.json({ runner: view({ id, name: b.name, token_prefix: prefix, engines: '[]', version: null, last_heartbeat_at: null, disabled_at: null, created_at: t }), token }, 201);
});

for (const path of ['disable', 'enable'] as const) {
  r.post(`/:id/${path}`, async (c) => {
    requireSuperadmin(c);
    requireStepUp(c);
    const id = c.req.param('id');
    const ex = await c.env.DB.prepare('SELECT id, disabled_at FROM runners WHERE id = ?').bind(id).first<{ id: string; disabled_at: string | null }>();
    if (!ex) throw notFound();
    if ((path === 'disable') === !!ex.disabled_at) throw new HttpError(409, 'conflict', `Runner is already ${path}d`);
    const t = now();
    const stmts = [
      c.env.DB.prepare('UPDATE runners SET disabled_at = ? WHERE id = ?').bind(path === 'disable' ? t : null, id),
      platformAuditStmt(c.env.DB, { admin: c.get('admin'), action: act(`runner.${path}`), objectType: 'runner', objectId: id }),
    ];
    // A disabled runner's leases are released immediately (the jobs go back to the queue).
    if (path === 'disable') stmts.push(c.env.DB.prepare(`UPDATE scan_jobs SET status = 'QUEUED', leased_by = NULL, lease_expires_at = NULL, error = 'runner_disabled'
                                                          WHERE leased_by = ? AND status = 'LEASED'`).bind(id));
    await c.env.DB.batch(stmts);
    return c.json({ id, disabled_at: path === 'disable' ? t : null });
  });
}

export default r;
