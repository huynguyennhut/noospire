// OWNER: admin-api agent (docs/WORKPLAN2.md). Users + platform admins (docs/ADMIN_API.md § Users).
// Never selects password hashes or session tokens. Disabling a user deletes every tenant (sessions)
// and admin (admin_sessions) session row in the same D1 batch.
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { now, pageParams } from '../../lib/util';
import { platformAuditStmt, requireStepUp, requireSuperadmin, type AdminCtx, type AdminEnv, type AdminRole } from '../lib';

const r = new Hono<AdminEnv>();

const OptReason = z.object({ reason: z.string().trim().max(1000).optional() }).strict();
const DisableBody = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();
const GrantBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(['SUPERADMIN', 'SUPPORT']),
  reason: z.string().trim().max(1000).optional(),
}).strict();

/** Active (not disabled) SUPERADMINs other than `exceptUserId`. */
async function otherActiveSuperadmins(db: D1Database, exceptUserId: string): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_admins p JOIN users u ON u.id = p.user_id
      WHERE p.role = 'SUPERADMIN' AND u.disabled_at IS NULL AND p.user_id != ?`,
  ).bind(exceptUserId).first<{ n: number }>();
  return row?.n ?? 0;
}

async function loadUser(db: D1Database, userId: string) {
  const u = await db.prepare(
    `SELECT u.id, u.email, u.name, u.disabled_at, p.role AS admin_role
       FROM users u LEFT JOIN platform_admins p ON p.user_id = u.id WHERE u.id = ?`,
  ).bind(userId).first<{ id: string; email: string; name: string; disabled_at: string | null; admin_role: AdminRole | null }>();
  if (!u) throw notFound();
  return u;
}

async function optionalReason(c: AdminCtx): Promise<string | null> {
  return parseWith(OptReason, await readJsonBody(c.req, 8 * 1024)).reason || null;
}

/* ---------------- Platform admins (registered before /:id) ---------------- */
r.get('/admins', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT p.user_id, u.email, u.name, p.role, p.created_at, u.disabled_at
       FROM platform_admins p JOIN users u ON u.id = p.user_id ORDER BY p.created_at`,
  ).all();
  return c.json({ items: rows.results });
});

r.post('/admins', async (c) => {
  requireSuperadmin(c); requireStepUp(c); // identity: step-up seam
  const admin = c.get('admin');
  const body = parseWith(GrantBody, await readJsonBody(c.req, 8 * 1024));
  const db = c.env.DB;
  const u = await db.prepare(
    `SELECT u.id, u.disabled_at, p.role FROM users u LEFT JOIN platform_admins p ON p.user_id = u.id WHERE u.email = ?`,
  ).bind(body.email).first<{ id: string; disabled_at: string | null; role: AdminRole | null }>();
  if (!u) throw new HttpError(404, 'user_not_found', 'No user with that email (platform admins must be existing users)');
  if (u.disabled_at) throw new HttpError(409, 'user_disabled', 'User is disabled');
  if (u.id === admin.id) throw new HttpError(409, 'cannot_modify_self', 'You cannot change your own platform role');
  if (u.role === body.role) throw new HttpError(409, 'already_admin', 'User already has this platform role');
  if (u.role === 'SUPERADMIN' && body.role !== 'SUPERADMIN' && (await otherActiveSuperadmins(db, u.id)) === 0) {
    throw new HttpError(409, 'last_superadmin', 'Cannot demote the last SUPERADMIN');
  }
  const t = now();
  await db.batch([
    db.prepare(`INSERT INTO platform_admins (user_id, role, created_at) VALUES (?,?,?)
                ON CONFLICT(user_id) DO UPDATE SET role = excluded.role`).bind(u.id, body.role, t),
    platformAuditStmt(db, { admin, action: 'admin.grant', objectType: 'user', objectId: u.id,
      meta: { from: u.role, to: body.role, reason: body.reason || null } }),
  ]);
  return c.json({ user_id: u.id, role: body.role }, u.role ? 200 : 201);
});

r.delete('/admins/:userId', async (c) => {
  requireSuperadmin(c); requireStepUp(c); // identity: step-up seam
  const admin = c.get('admin');
  const userId = c.req.param('userId');
  const reason = await optionalReason(c);
  const db = c.env.DB;
  if (userId === admin.id) throw new HttpError(409, 'cannot_modify_self', 'You cannot revoke your own platform role');
  const p = await db.prepare('SELECT role FROM platform_admins WHERE user_id = ?').bind(userId).first<{ role: AdminRole }>();
  if (!p) throw notFound();
  if (p.role === 'SUPERADMIN' && (await otherActiveSuperadmins(db, userId)) === 0) {
    throw new HttpError(409, 'last_superadmin', 'Cannot revoke the last SUPERADMIN');
  }
  await db.batch([
    db.prepare('DELETE FROM platform_admins WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').bind(userId),
    platformAuditStmt(db, { admin, action: 'admin.revoke', objectType: 'user', objectId: userId, meta: { from: p.role, reason } }),
  ]);
  return c.json({ ok: true });
});

/* ---------------- Users ---------------- */
r.get('/', async (c) => {
  const db = c.env.DB;
  const q = (k: string) => c.req.query(k);
  const { page, size, offset } = pageParams(q);
  const where: string[] = [];
  const binds: unknown[] = [];
  const search = q('q')?.trim().slice(0, 100);
  if (search) { where.push('(u.email LIKE ? OR u.name LIKE ?)'); binds.push(`%${search}%`, `%${search}%`); }
  const dis = q('disabled');
  if (dis === 'true' || dis === '1') where.push('u.disabled_at IS NOT NULL');
  else if (dis === 'false' || dis === '0') where.push('u.disabled_at IS NULL');
  else if (dis) throw new HttpError(422, 'validation', 'disabled must be true|false');
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const [total, rows] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM users u ${w}`).bind(...binds),
    db.prepare(`SELECT u.id, u.name, u.email, u.created_at, u.disabled_at, p.role AS platform_role,
        CASE WHEN u.email_verify_required = 1 AND u.email_verified_at IS NULL THEN 1 ELSE 0 END AS email_unverified,
        (SELECT MAX(x) FROM (SELECT MAX(last_seen_at) AS x FROM sessions WHERE user_id = u.id
                             UNION ALL SELECT MAX(last_seen_at) FROM admin_sessions WHERE user_id = u.id)) AS last_seen_at
      FROM users u LEFT JOIN platform_admins p ON p.user_id = u.id ${w}
      ORDER BY u.created_at DESC LIMIT ? OFFSET ?`).bind(...binds, size, offset),
  ]);
  const users = rows.results as { id: string; platform_role: AdminRole | null }[];
  const orgsByUser = new Map<string, { id: string; name: string; role: string }[]>();
  if (users.length) {
    const ms = await db.prepare(
      `SELECT m.user_id, o.id, o.name, m.role FROM memberships m JOIN organizations o ON o.id = m.org_id
        WHERE m.user_id IN (${users.map(() => '?').join(',')}) ORDER BY o.name`,
    ).bind(...users.map((u) => u.id)).all<{ user_id: string; id: string; name: string; role: string }>();
    for (const m of ms.results) {
      const list = orgsByUser.get(m.user_id) ?? [];
      list.push({ id: m.id, name: m.name, role: m.role });
      orgsByUser.set(m.user_id, list);
    }
  }
  const items = users.map(({ platform_role, ...u }) => ({
    ...u, orgs: orgsByUser.get(u.id) ?? [], is_platform_admin: !!platform_role, platform_role,
  }));
  return c.json({ items, page, size, total: (total.results[0] as { n: number }).n });
});

r.post('/:id/disable', async (c) => {
  requireSuperadmin(c); requireStepUp(c); // identity: step-up seam
  const admin = c.get('admin');
  const { reason } = parseWith(DisableBody, await readJsonBody(c.req, 8 * 1024));
  const db = c.env.DB;
  const u = await loadUser(db, c.req.param('id'));
  if (u.id === admin.id) throw new HttpError(409, 'cannot_disable_self', 'You cannot disable your own account');
  if (u.disabled_at) throw new HttpError(409, 'already_disabled', 'User is already disabled');
  if (u.admin_role === 'SUPERADMIN' && (await otherActiveSuperadmins(db, u.id)) === 0) {
    throw new HttpError(409, 'last_superadmin', 'Cannot disable the last SUPERADMIN');
  }
  const t = now();
  const [, tenant, adm] = await db.batch([
    db.prepare('UPDATE users SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL').bind(t, u.id),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').bind(u.id),
    platformAuditStmt(db, { admin, action: 'user.disable', objectType: 'user', objectId: u.id, meta: { reason } }),
  ]);
  return c.json({ id: u.id, disabled_at: t, revoked: { tenant: tenant.meta.changes, admin: adm.meta.changes } });
});

r.post('/:id/enable', async (c) => {
  requireSuperadmin(c);
  const admin = c.get('admin');
  const reason = await optionalReason(c);
  const db = c.env.DB;
  const u = await loadUser(db, c.req.param('id'));
  if (!u.disabled_at) throw new HttpError(409, 'not_disabled', 'User is not disabled');
  await db.batch([
    db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(u.id),
    platformAuditStmt(db, { admin, action: 'user.enable', objectType: 'user', objectId: u.id, meta: { reason } }),
  ]);
  return c.json({ id: u.id, disabled_at: null });
});

// Manual email confirmation for operators while no mail provider is configured (or a user lost
// the mail). SUPERADMIN + step-up, reason required, audited.
r.post('/:id/verify-email', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const admin = c.get('admin');
  const reason = await optionalReason(c);
  if (!reason || reason.trim().length < 5) throw new HttpError(422, 'validation', 'reason (≥ 5 chars) required');
  const db = c.env.DB;
  const u = await loadUser(db, c.req.param('id'));
  const row = await db.prepare('SELECT email_verified_at FROM users WHERE id = ?').bind(u.id).first<{ email_verified_at: string | null }>();
  if (row?.email_verified_at) throw new HttpError(409, 'already_verified', 'Email is already verified');
  const at = new Date().toISOString();
  await db.batch([
    db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?').bind(at, u.id),
    db.prepare("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = 'VERIFY_EMAIL' AND used_at IS NULL").bind(at, u.id),
    platformAuditStmt(db, { admin, action: 'user.email_verify', objectType: 'user', objectId: u.id, meta: { reason, manual: true } }),
  ]);
  return c.json({ id: u.id, email_verified_at: at });
});

r.post('/:id/revoke-sessions', async (c) => {
  requireSuperadmin(c);
  const admin = c.get('admin');
  const reason = await optionalReason(c);
  const db = c.env.DB;
  const u = await loadUser(db, c.req.param('id'));
  const [tenant, adm] = await db.batch([
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').bind(u.id),
    platformAuditStmt(db, { admin, action: 'user.sessions_revoke', objectType: 'user', objectId: u.id, meta: { reason } }),
  ]);
  return c.json({ id: u.id, revoked: { tenant: tenant.meta.changes, admin: adm.meta.changes } });
});

export default r;
