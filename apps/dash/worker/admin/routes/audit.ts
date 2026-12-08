// OWNER: admin-api agent (docs/WORKPLAN2.md). Platform audit trail (docs/ADMIN_API.md § Audit).
import { Hono } from 'hono';
import { HttpError } from '../../lib/errors';
import { pageParams, parseJson } from '../../lib/util';
import type { AdminEnv } from '../lib';

const r = new Hono<AdminEnv>();
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

r.get('/', async (c) => {
  const db = c.env.DB;
  const q = (k: string) => c.req.query(k);
  const { page, size, offset } = pageParams(q, 50);
  const where: string[] = [];
  const binds: unknown[] = [];
  const action = q('action')?.trim();
  if (action) {
    if (!/^[a-z_.]{1,64}$/.test(action)) throw new HttpError(422, 'validation', 'Invalid action');
    // `org.` (trailing dot) matches the whole family.
    if (action.endsWith('.')) { where.push('action LIKE ?'); binds.push(`${action}%`); } else { where.push('action = ?'); binds.push(action); }
  }
  const orgId = q('org_id')?.trim();
  if (orgId) { where.push('org_id = ?'); binds.push(orgId); }
  const adminId = q('admin')?.trim();
  if (adminId) { where.push('admin_user_id = ?'); binds.push(adminId); }
  for (const [k, op] of [['from', '>='], ['to', '<=']] as const) {
    const v = q(k)?.trim();
    if (!v) continue;
    if (!ISO.test(v)) throw new HttpError(422, 'validation', `${k} must be an ISO date`);
    // A bare date for `to` covers the whole day.
    where.push(`at ${op} ?`); binds.push(k === 'to' && v.length === 10 ? `${v}T23:59:59.999Z` : v);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [total, rows] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM platform_audit ${w}`).bind(...binds),
    db.prepare(`SELECT id, admin_user_id, admin_label, action, org_id, object_type, object_id, meta, at
                  FROM platform_audit ${w} ORDER BY at DESC LIMIT ? OFFSET ?`).bind(...binds, size, offset),
  ]);
  const items = (rows.results as { meta: string }[]).map((e) => ({ ...e, meta: parseJson(e.meta, {}) }));
  return c.json({ items, page, size, total: (total.results[0] as { n: number }).n });
});

export default r;
