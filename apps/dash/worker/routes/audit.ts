// OWNER: core agent. Audit log read (mounted at /api/orgs/:orgId/audit). Meta is redacted at write time.
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types';
import { requirePerm } from '../lib/rbac';
import { pageParams, parseJson } from '../lib/util';

const r = new Hono<AppEnv>();

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'audit.read');
  const q = (k: string) => c.req.query(k) || undefined;
  const where = ['org_id = ?'];
  const binds: (string | number)[] = [org.orgId];
  const action = q('action');
  if (action) {
    // `finding.` (trailing dot) or `finding.*` → prefix match; otherwise exact.
    if (action.endsWith('.') || action.endsWith('.*')) { where.push('action LIKE ?'); binds.push(`${action.replace(/\*$/, '').replace(/[%_]/g, '')}%`); }
    else { where.push('action = ?'); binds.push(action.slice(0, 64)); }
  }
  if (q('actor')) { where.push('actor = ?'); binds.push(q('actor')!.slice(0, 100)); }
  if (q('object_type')) { where.push('object_type = ?'); binds.push(q('object_type')!.slice(0, 64)); }
  if (q('object_id')) { where.push('object_id = ?'); binds.push(q('object_id')!.slice(0, 64)); }
  if (q('from')) { where.push('at >= ?'); binds.push(q('from')!.slice(0, 40)); }
  if (q('to')) { where.push('at <= ?'); binds.push(q('to')!.slice(0, 40)); }
  const { page, size, offset } = pageParams(q, 50);
  const w = where.join(' AND ');
  const [items, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT id, actor, actor_label, action, object_type, object_id, meta, at FROM audit_log WHERE ${w} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`)
      .bind(...binds, size, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE ${w}`).bind(...binds),
  ]);
  return c.json({
    items: (items.results as { meta: string }[]).map((e) => ({ ...e, meta: parseJson<Record<string, unknown>>(e.meta, {}) })),
    page, size, total: (total.results[0] as { n: number }).n,
  });
});

export default r;
