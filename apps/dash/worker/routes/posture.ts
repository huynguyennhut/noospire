// OWNER: intel agent (S4). Posture index (docs/product/POSTURE_INDEX.md), mounted at /api/orgs/:orgId/posture.
//   GET /                   org index over the member's projects (posture.read) — "not proof of security"
//   GET /assets/:assetId    one asset
//   GET /history[?days=90]  daily snapshots (org-wide; hidden from project-scoped members)
//   GET /prefs · PUT /prefs per-user Simple/Advanced mode
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/types';
import { notFound, parseWith, readJsonBody } from '../lib/errors';
import { requirePerm, requireProject } from '../lib/rbac';
import { auditStmt, type AuditAction } from '../lib/audit';
import { assetPosture, orgPosture, LABEL, METHOD_VERSION } from '../lib/posture';
import { now, parseJson } from '../lib/util';

const r = new Hono<AppEnv>();
const perm = (a: string) => a as Parameters<typeof requirePerm>[1];

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, perm('posture.read'));
  return c.json({ scope: org.projectIds === null ? 'org' : 'projects', ...(await orgPosture(c.env.DB, org)) });
});

r.get('/assets/:assetId', async (c) => {
  const org = c.get('org');
  requirePerm(org, perm('posture.read'));
  const a = await c.env.DB.prepare('SELECT id, project_id FROM assets WHERE id = ? AND org_id = ? AND archived_at IS NULL').bind(c.req.param('assetId'), org.orgId)
    .first<{ id: string; project_id: string }>();
  if (!a) throw notFound();
  requireProject(org, a.project_id);
  return c.json(await assetPosture(c.env.DB, org, a.id));
});

r.get('/history', async (c) => {
  const org = c.get('org');
  requirePerm(org, perm('posture.read'));
  if (org.projectIds !== null) return c.json({ items: [], reason: 'project_scoped', method_version: METHOD_VERSION, label: LABEL });
  const days = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 90) || 90));
  const from = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const rows = (await c.env.DB.prepare('SELECT day, method_version, aggregate, band, coverage, body FROM posture_snapshots WHERE org_id = ? AND day >= ? ORDER BY day')
    .bind(org.orgId, from).all<{ day: string; method_version: string; aggregate: number | null; band: string | null; coverage: number | null; body: string }>()).results;
  let prev: string | null = null;
  const items = rows.map((x) => {
    const body = parseJson<{ categories?: Record<string, { finding_ids?: string[]; status?: string }> }>(x.body, {});
    const ids = new Set(Object.values(body.categories ?? {}).flatMap((cat) => cat.finding_ids ?? []));
    const out = { day: x.day, method_version: x.method_version, method_changed: prev !== null && prev !== x.method_version, aggregate: x.aggregate, band: x.band,
      coverage: x.coverage, finding_count: ids.size, assessed: Object.entries(body.categories ?? {}).filter(([, v]) => v.status === 'ASSESSED').map(([k]) => k) };
    prev = x.method_version;
    return out;
  });
  return c.json({ items, method_version: METHOD_VERSION, label: LABEL });
});

r.get('/prefs', async (c) => {
  const row = await c.env.DB.prepare('SELECT ui_mode FROM user_preferences WHERE user_id = ?').bind(c.get('user').id).first<{ ui_mode: string }>();
  return c.json({ ui_mode: row?.ui_mode ?? 'SIMPLE' });
});

const Prefs = z.object({ ui_mode: z.enum(['SIMPLE', 'ADVANCED']) });
r.put('/prefs', async (c) => {
  const b = parseWith(Prefs, await readJsonBody(c.req, 4 * 1024));
  const user = c.get('user');
  const org = c.get('org');
  const db = c.env.DB;
  await db.batch([
    db.prepare(`INSERT INTO user_preferences (user_id, ui_mode, updated_at) VALUES (?,?,?)
                ON CONFLICT (user_id) DO UPDATE SET ui_mode = excluded.ui_mode, updated_at = excluded.updated_at`).bind(user.id, b.ui_mode, now()),
    auditStmt(db, { orgId: org.orgId, actor: `user:${user.id}`, actorLabel: user.name, action: 'user.preference' as AuditAction, objectType: 'user', objectId: user.id,
      meta: { ui_mode: b.ui_mode } }),
  ]);
  return c.json({ ui_mode: b.ui_mode });
});

export default r;
