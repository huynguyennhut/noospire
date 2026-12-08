// OWNER: core agent. Members & invites (mounted at /api/orgs/:orgId/members; session + org resolved).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx, Role } from '../lib/types';
import { ROLES } from '../lib/types';
import { HttpError, conflict, forbidden, notFound, parseWith, readJsonBody } from '../lib/errors';
import { requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { addDays, id, now, parseJson, randomToken, sha256Hex } from '../lib/util';
import { enforceQuota } from '../lib/quotas';

const r = new Hono<AppEnv>();
const INVITE_DAYS = 7;

const ProjectIds = z.array(z.string().min(1).max(64)).max(200).nullable();

/** 422 unless every id is a project of this org. */
async function checkProjects(c: Ctx, ids: string[] | null | undefined): Promise<void> {
  if (!ids || !ids.length) return;
  const uniq = [...new Set(ids)];
  const row = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM projects WHERE org_id = ? AND id IN (${uniq.map(() => '?').join(',')})`,
  ).bind(c.get('org').orgId, ...uniq).first<{ n: number }>();
  if ((row?.n ?? 0) !== uniq.length) {
    throw new HttpError(422, 'validation', 'Unknown project id', [{ path: ['project_ids'], message: 'unknown_project' }]);
  }
}

const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'member.read');
  const { results } = await c.env.DB.prepare(
    `SELECT m.user_id, u.name, u.email, m.role, m.project_ids, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = ? ORDER BY u.name`,
  ).bind(org.orgId).all<{ project_ids: string | null }>();
  return c.json(results.map((m) => ({ ...m, project_ids: m.project_ids === null ? null : parseJson<string[]>(m.project_ids, []) })));
});

const InviteBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(ROLES as [Role, ...Role[]]),
  project_ids: ProjectIds.optional().default(null),
});

r.post('/invites', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'member.manage');
  const body = parseWith(InviteBody, await readJsonBody(c.req));
  if (body.role === 'OWNER' && org.role !== 'OWNER') throw forbidden('Only an OWNER can grant OWNER');
  if (body.role === 'OWNER' && body.project_ids) throw new HttpError(422, 'validation', 'OWNER cannot be project-scoped', [{ path: ['project_ids'], message: 'owner_all_projects' }]);
  await checkProjects(c, body.project_ids);
  const db = c.env.DB;
  const existing = await db.prepare(
    'SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email = ?',
  ).bind(org.orgId, body.email).first();
  if (existing) throw conflict('User is already a member');
  const t = now();
  // Quota: members + pending invites (a re-invite of the same email supersedes its old invite, so it is not counted twice).
  const seats = await db.prepare(
    `SELECT (SELECT COUNT(*) FROM memberships WHERE org_id = ?1) +
            (SELECT COUNT(*) FROM invites WHERE org_id = ?1 AND accepted_at IS NULL AND expires_at > ?2 AND email <> ?3) AS n`,
  ).bind(org.orgId, t, body.email).first<{ n: number }>();
  enforceQuota('quota_members', org.limits.max_members, seats?.n ?? 0);
  const token = randomToken(40);
  const inviteId = id('inv');
  const expires = addDays(t, INVITE_DAYS);
  await db.batch([
    // Superseded pending invites for the same email are expired.
    db.prepare('UPDATE invites SET expires_at = ? WHERE org_id = ? AND email = ? AND accepted_at IS NULL AND expires_at > ?').bind(t, org.orgId, body.email, t),
    db.prepare('INSERT INTO invites (id, org_id, email, role, project_ids, token_hash, invited_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(inviteId, org.orgId, body.email, body.role, body.project_ids ? JSON.stringify(body.project_ids) : null, await sha256Hex(token), c.get('user').id, t, expires),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'member.invite', objectType: 'invite', objectId: inviteId, meta: { role: body.role, project_scoped: !!body.project_ids } }),
  ]);
  const origin = new URL(c.req.url).origin;
  return c.json({ invite: { id: inviteId, email: body.email, role: body.role, expires_at: expires }, accept_url: `${origin}/invite/${token}` }, 201);
});

r.get('/invites', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'member.read');
  const { results } = await c.env.DB.prepare(
    `SELECT i.id, i.email, i.role, i.project_ids, i.created_at, i.expires_at, i.invited_by, u.name AS invited_by_name
       FROM invites i LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.org_id = ? AND i.accepted_at IS NULL AND i.expires_at > ? ORDER BY i.created_at DESC`,
  ).bind(org.orgId, now()).all<{ project_ids: string | null }>();
  return c.json(results.map((i) => ({ ...i, project_ids: i.project_ids === null ? null : parseJson<string[]>(i.project_ids, []) })));
});

r.delete('/invites/:inviteId', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'member.manage');
  const t = now();
  const db = c.env.DB;
  const res = await db.prepare('UPDATE invites SET expires_at = ? WHERE id = ? AND org_id = ? AND accepted_at IS NULL AND expires_at > ?')
    .bind(t, c.req.param('inviteId'), org.orgId, t).run();
  if (!res.meta.changes) throw notFound();
  await auditStmt(db, { orgId: org.orgId, ...who(c), action: 'member.invite_revoke', objectType: 'invite', objectId: c.req.param('inviteId') }).run();
  return c.body(null, 204);
});

async function loadMember(c: Ctx, userId: string) {
  const m = await c.env.DB.prepare('SELECT role, project_ids FROM memberships WHERE org_id = ? AND user_id = ?')
    .bind(c.get('org').orgId, userId).first<{ role: Role; project_ids: string | null }>();
  if (!m) throw notFound();
  return m;
}

async function ownerCount(c: Ctx): Promise<number> {
  const row = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM memberships WHERE org_id = ? AND role = 'OWNER'`).bind(c.get('org').orgId).first<{ n: number }>();
  return row?.n ?? 0;
}

const PatchMember = z.object({ role: z.enum(ROLES as [Role, ...Role[]]).optional(), project_ids: ProjectIds.optional() }).strict();

r.patch('/:userId', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'member.manage');
  const userId = c.req.param('userId');
  const body = parseWith(PatchMember, await readJsonBody(c.req));
  const cur = await loadMember(c, userId);
  if (org.role !== 'OWNER' && (cur.role === 'OWNER' || body.role === 'OWNER')) throw forbidden('Only an OWNER can grant or change OWNER');
  const role = body.role ?? cur.role;
  const projectIds = body.project_ids !== undefined ? body.project_ids : parseJson<string[] | null>(cur.project_ids, null);
  if (role === 'OWNER' && projectIds) throw new HttpError(422, 'validation', 'OWNER cannot be project-scoped', [{ path: ['project_ids'], message: 'owner_all_projects' }]);
  if (cur.role === 'OWNER' && role !== 'OWNER' && (await ownerCount(c)) <= 1) {
    throw new HttpError(409, 'last_owner', 'Cannot demote the last OWNER');
  }
  await checkProjects(c, body.project_ids);
  const db = c.env.DB;
  const res = await db.batch([
    // Guard in SQL too: the update only applies if an OWNER remains (race-safe).
    db.prepare(
      `UPDATE memberships SET role = ?, project_ids = ? WHERE org_id = ? AND user_id = ?
         AND (role <> 'OWNER' OR ? = 'OWNER' OR (SELECT COUNT(*) FROM memberships WHERE org_id = ? AND role = 'OWNER') > 1)`,
    ).bind(role, projectIds ? JSON.stringify(projectIds) : null, org.orgId, userId, role, org.orgId),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'member.role_change', objectType: 'user', objectId: userId, meta: { from: cur.role, to: role, project_ids: projectIds } }),
  ]);
  if (!res[0].meta.changes) throw new HttpError(409, 'last_owner', 'Cannot demote the last OWNER');
  return c.json({ user_id: userId, role, project_ids: projectIds });
});

r.delete('/:userId', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'member.manage');
  const userId = c.req.param('userId');
  const cur = await loadMember(c, userId);
  if (cur.role === 'OWNER' && org.role !== 'OWNER') throw forbidden('Only an OWNER can remove an OWNER');
  if (cur.role === 'OWNER' && (await ownerCount(c)) <= 1) throw new HttpError(409, 'last_owner', 'Cannot remove the last OWNER');
  const db = c.env.DB;
  const res = await db.batch([
    db.prepare(
      `DELETE FROM memberships WHERE org_id = ? AND user_id = ?
         AND (role <> 'OWNER' OR (SELECT COUNT(*) FROM memberships WHERE org_id = ? AND role = 'OWNER') > 1)`,
    ).bind(org.orgId, userId, org.orgId),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'member.remove', objectType: 'user', objectId: userId, meta: { role: cur.role } }),
  ]);
  if (!res[0].meta.changes) throw new HttpError(409, 'last_owner', 'Cannot remove the last OWNER');
  return c.body(null, 204);
});

export default r;
