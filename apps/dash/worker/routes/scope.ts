// OWNER: assets agent (round 3). Scope approval queue (mounted at /api/orgs/:orgId/scope).
// Discovered names wait in PENDING_APPROVAL; nothing is assessed until a person moves them IN_SCOPE.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx } from '../lib/types';
import { notFound, parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { now, pageParams } from '../lib/util';
import { runStmts } from '../lib/ownership';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });

r.get('/pending', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const pf = projectFilter(org, 'a.project_id');
  const where = [`a.org_id = ?`, `a.scope_status = 'PENDING_APPROVAL'`, `a.archived_at IS NULL`, pf.sql];
  const binds: (string | number)[] = [org.orgId, ...pf.binds];
  const parent = c.req.query('parent_asset_id');
  if (parent) { where.push('a.parent_asset_id = ?'); binds.push(parent.slice(0, 64)); }
  const project = c.req.query('project_id');
  if (project) { where.push('a.project_id = ?'); binds.push(project.slice(0, 64)); }
  const { page, size, offset } = pageParams((k) => c.req.query(k), 100);
  const w = where.join(' AND ');
  const [items, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT a.id, a.project_id, a.name, a.type, a.identifier, a.exposure, a.verification_status, a.scope_status, a.parent_asset_id,
                             a.discovered_by, a.discovered_at, a.created_at, p.name AS parent_name, p.identifier AS parent_identifier
                        FROM assets a LEFT JOIN assets p ON p.id = a.parent_asset_id AND p.org_id = a.org_id
                       WHERE ${w} ORDER BY a.parent_asset_id, a.identifier LIMIT ? OFFSET ?`).bind(...binds, size, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM assets a WHERE ${w}`).bind(...binds),
  ]);
  return c.json({ items: items.results, page, size, total: (total.results[0] as { n: number }).n });
});

const Decide = z.object({
  asset_ids: z.array(z.string().min(1).max(64)).min(1).max(500),
  decision: z.enum(['IN_SCOPE', 'OUT_OF_SCOPE']),
  note: z.string().trim().max(500).optional(),
}).strict();

r.post('/decide', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scope.approve');
  const body = parseWith(Decide, await readJsonBody(c.req));
  const ids = [...new Set(body.asset_ids)];
  const db = c.env.DB;
  const pf = projectFilter(org, 'project_id');
  const found = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT id, scope_status FROM assets WHERE org_id = ? AND archived_at IS NULL AND ${pf.sql}
                                           AND id IN (${chunk.map(() => '?').join(',')})`).bind(org.orgId, ...pf.binds, ...chunk).all<{ id: string; scope_status: string }>();
    for (const x of results) found.set(x.id, x.scope_status);
  }
  // All-or-nothing: an id the member cannot see is "not found" (no partial decisions, no existence leak).
  if (found.size !== ids.length) throw notFound();
  const t = now();
  const uid = c.get('user').id;
  const changed = ids.filter((x) => found.get(x) !== body.decision);
  const stmts: D1PreparedStatement[] = changed.map((x) => db.prepare(
    'UPDATE assets SET scope_status = ?, scope_decided_by = ?, scope_decided_at = ?, updated_at = ? WHERE id = ? AND org_id = ?',
  ).bind(body.decision, uid, t, t, x, org.orgId));
  stmts.push(auditStmt(db, { orgId: org.orgId, ...who(c), action: 'scope.decide', objectType: 'asset', objectId: ids.length === 1 ? ids[0] : undefined,
    meta: { decision: body.decision, count: changed.length, asset_ids: changed.slice(0, 50), note: body.note ?? null } }));
  await runStmts(db, stmts);
  return c.json({ updated: changed.length, unchanged: ids.length - changed.length, decision: body.decision });
});

export default r;
