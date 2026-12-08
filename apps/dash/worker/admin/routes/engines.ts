// OWNER: orchestrator. Admin engine registry: list/detail (manifest + versions), enable/disable (SUPERADMIN + step-up).
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { now, parseJson } from '../../lib/util';
import { manifestOf, syncWorkerEngines, type RegistryRow } from '../../lib/orchestrator';
import { platformAuditStmt, requireStepUp, requireSuperadmin, type AdminEnv, type PlatformAction } from '../lib';

const r = new Hono<AdminEnv>();
const act = (a: string) => a as PlatformAction;

r.get('/', async (c) => {
  await syncWorkerEngines(c.env.DB);
  const db = c.env.DB;
  const [rows, usage] = await db.batch([
    db.prepare('SELECT * FROM engine_registry ORDER BY execution, tier, id'),
    db.prepare(`SELECT engine_id, status, COUNT(*) AS n FROM scan_jobs WHERE created_at >= datetime('now','-7 days') GROUP BY engine_id, status`),
  ]);
  const u = usage.results as { engine_id: string; status: string; n: number }[];
  return c.json((rows.results as RegistryRow[]).map((e) => ({
    id: e.id, name: e.name, category: e.category, tier: e.tier, execution: e.execution, enabled: e.enabled === 1, health: e.health,
    health_checked_at: e.health_checked_at, current_version: e.current_version, updated_at: e.updated_at, risk: manifestOf(e).risk ?? null,
    jobs_7d: Object.fromEntries(u.filter((x) => x.engine_id === e.id).map((x) => [x.status, x.n])),
  })));
});

r.get('/:id', async (c) => {
  const db = c.env.DB;
  const e = await db.prepare('SELECT * FROM engine_registry WHERE id = ?').bind(c.req.param('id')).first<RegistryRow>();
  if (!e) throw notFound();
  const versions = await db.prepare('SELECT version, registered_at, manifest FROM engine_versions WHERE engine_id = ? ORDER BY registered_at DESC LIMIT 50')
    .bind(e.id).all<{ version: string; registered_at: string; manifest: string }>();
  return c.json({
    id: e.id, name: e.name, category: e.category, tier: e.tier, execution: e.execution, enabled: e.enabled === 1, health: e.health,
    health_checked_at: e.health_checked_at, current_version: e.current_version, updated_at: e.updated_at, manifest: manifestOf(e),
    versions: versions.results.map((v) => ({ version: v.version, registered_at: v.registered_at, manifest: parseJson(v.manifest, {}) })),
  });
});

const Reason = z.object({ reason: z.string().trim().min(5).max(500) });
for (const [path, enabled] of [['enable', 1], ['disable', 0]] as const) {
  r.post(`/:id/${path}`, async (c) => {
    requireSuperadmin(c);
    requireStepUp(c);
    const b = parseWith(Reason, await readJsonBody(c.req, 8 * 1024));
    const id = c.req.param('id');
    const e = await c.env.DB.prepare('SELECT id, enabled, manifest, execution FROM engine_registry WHERE id = ?').bind(id).first<RegistryRow>();
    if (!e) throw notFound();
    if (enabled && manifestOf(e).destructive) throw new HttpError(409, 'engine_destructive', 'Destructive engines cannot be enabled');
    if (e.enabled === enabled) throw new HttpError(409, 'conflict', `Engine is already ${enabled ? 'enabled' : 'disabled'}`);
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE engine_registry SET enabled = ?, updated_at = ? WHERE id = ? AND enabled <> ?').bind(enabled, now(), id, enabled),
      platformAuditStmt(c.env.DB, { admin: c.get('admin'), action: act(`engine.${path}`), objectType: 'engine', objectId: id, meta: { reason: b.reason } }, true),
    ]);
    return c.json({ id, enabled: enabled === 1 });
  });
}

export default r;
