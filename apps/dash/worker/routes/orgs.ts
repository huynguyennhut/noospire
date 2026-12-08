// OWNER: core agent (round 1), tenant agent (round 2: lifecycle status, PENDING orgs, plan/limits/usage on /me). Org list/create (session, mounted at /api/orgs) and /:orgId/me(+settings).
// Note: index.ts mounts this router before the `/api/orgs/:orgId/*` middleware, so the
// /:orgId/... handlers here apply requireSession + requireOrg themselves.
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx, OrgSettings, OrgStatus } from '../lib/types';
import { SEVERITIES } from '../lib/types';
import { HttpError, parseWith, readJsonBody } from '../lib/errors';
import { requireOrg, requireSession, assertEmailVerified } from '../lib/auth';
import { permissionsFor, requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { id, now, parseJson, randomToken, slugify } from '../lib/util';
import { DEFAULT_CRITICALITY_LEVELS } from '../lib/priority';
import { orgUsage } from '../lib/quotas';

const r = new Hono<AppEnv>();

// '/api/orgs' is session-guarded in index.ts (exact path); guard again for '/api/orgs/' variants without re-querying.
const ensureSession: MiddlewareHandler<AppEnv> = async (c, next) => (c.get('user') ? next() : requireSession(c, next));

export const DEFAULT_SETTINGS: OrgSettings = {
  criticality_levels: DEFAULT_CRITICALITY_LEVELS,
  auditor_can_export: false,
  default_due_days: { CRITICAL: 7, HIGH: 30, MEDIUM: 90, LOW: 180 },
};

r.get('/', ensureSession, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.name, o.slug, m.role, o.industry, o.is_demo, o.status, o.status_reason FROM memberships m JOIN organizations o ON o.id = m.org_id
      WHERE m.user_id = ? ORDER BY o.name`,
  ).bind(c.get('user').id).all<{ is_demo: number }>();
  return c.json(results.map((o) => ({ ...o, is_demo: !!o.is_demo })));
});

export interface NewOrgInput {
  name: string;
  industry?: string | null;
  status: OrgStatus;
  profile?: Record<string, string>;
  user: { id: string; name: string };
}

/** Unique slug for a new org name. */
export async function freeSlug(db: D1Database, name: string): Promise<string> {
  let slug = slugify(name);
  for (let i = 0; i < 5; i++) {
    if (!(await db.prepare('SELECT 1 FROM organizations WHERE slug = ?').bind(slug).first())) break;
    slug = `${slugify(name).slice(0, 42)}-${randomToken(5)}`;
  }
  return slug;
}

/** Statements creating org + OWNER membership + default project + audit rows (run them in one batch). */
export async function newOrgStatements(db: D1Database, inp: NewOrgInput) {
  const slug = await freeSlug(db, inp.name);
  const t = now();
  const orgId = id('org');
  const projectId = id('prj');
  const actor = `user:${inp.user.id}`;
  const stmts = [
    db.prepare('INSERT INTO organizations (id, name, slug, industry, settings, created_at, status, profile) VALUES (?,?,?,?,?,?,?,?)')
      .bind(orgId, inp.name, slug, inp.industry ?? null, JSON.stringify(DEFAULT_SETTINGS), t, inp.status, JSON.stringify(inp.profile ?? {})),
    db.prepare(`INSERT INTO memberships (org_id, user_id, role, project_ids, created_at) VALUES (?,?, 'OWNER', NULL, ?)`)
      .bind(orgId, inp.user.id, t),
    db.prepare(`INSERT INTO projects (id, org_id, name, key, created_at) VALUES (?,?, 'Chung', 'default', ?)`)
      .bind(projectId, orgId, t),
    auditStmt(db, { orgId, actor, actorLabel: inp.user.name, action: 'org.create', objectType: 'org', objectId: orgId, meta: { slug, status: inp.status } }),
    auditStmt(db, { orgId, actor, actorLabel: inp.user.name, action: 'project.create', objectType: 'project', objectId: projectId, meta: { key: 'default' } }),
  ];
  return { orgId, projectId, slug, stmts };
}

const CreateOrg = z.object({ name: z.string().trim().min(2).max(100), industry: z.string().trim().max(100).optional() });

r.post('/', ensureSession, async (c) => {
  await assertEmailVerified(c);
  const body = parseWith(CreateOrg, await readJsonBody(c.req));
  const user = c.get('user');
  const db = c.env.DB;
  // Additional orgs also need platform approval, unless the creator is a platform operator.
  const isPlatformAdmin = !!(await db.prepare('SELECT 1 FROM platform_admins WHERE user_id = ?').bind(user.id).first());
  const status: OrgStatus = isPlatformAdmin ? 'ACTIVE' : 'PENDING';
  const { orgId, projectId, slug, stmts } = await newOrgStatements(db, { name: body.name, industry: body.industry, status, user });
  await db.batch(stmts);
  return c.json({ id: orgId, name: body.name, slug, industry: body.industry ?? null, role: 'OWNER', is_demo: false, status, status_reason: null, default_project_id: projectId }, 201);
});

async function orgMe(c: Ctx) {
  const org = c.get('org');
  const row = await c.env.DB.prepare(
    `SELECT o.id, o.name, o.slug, o.industry, o.retention_days, o.settings, o.is_demo, o.data_steward_user_id, u.name AS steward_name,
            o.status, o.status_reason, o.reviewed_at, o.created_at, o.profile
       FROM organizations o LEFT JOIN users u ON u.id = o.data_steward_user_id WHERE o.id = ?`,
  ).bind(org.orgId).first<{ id: string; name: string; slug: string; industry: string | null; retention_days: number; settings: string; is_demo: number; data_steward_user_id: string | null; steward_name: string | null;
    status: OrgStatus; status_reason: string | null; reviewed_at: string | null; created_at: string; profile: string }>();
  if (!row) throw new HttpError(404, 'not_found', 'Not found');
  const usage = await orgUsage(c.env.DB, org.orgId);
  return {
    org: {
      id: row.id, name: row.name, slug: row.slug, industry: row.industry, retention_days: row.retention_days,
      is_demo: !!row.is_demo,
      data_steward: row.data_steward_user_id ? { id: row.data_steward_user_id, name: row.steward_name } : null,
      settings: { ...DEFAULT_SETTINGS, ...parseJson<OrgSettings>(row.settings, {}) },
      status: row.status,
      status_reason: row.status_reason,
      reviewed_at: row.reviewed_at,
      created_at: row.created_at,
      profile: parseJson<Record<string, string>>(row.profile, {}),
    },
    status: row.status,
    status_reason: row.status_reason,
    plan: org.plan,
    limits: org.limits,
    usage,
    role: org.role,
    project_ids: org.projectIds,
    permissions: permissionsFor(org),
  };
}

r.get('/:orgId/me', requireSession, requireOrg, async (c) => c.json(await orgMe(c)));

const SettingsPatch = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  industry: z.string().trim().max(100).nullable().optional(),
  retention_days: z.number().int().min(30).max(3650).optional(),
  data_steward_user_id: z.string().max(64).nullable().optional(),
  settings: z.object({
    criticality_levels: z.array(z.object({
      key: z.string().regex(/^[A-Z0-9_]{1,20}$/),
      label: z.string().trim().min(1).max(40),
      weight: z.number().min(0.1).max(10),
    })).min(1).max(10).refine((l) => new Set(l.map((x) => x.key)).size === l.length, 'duplicate keys').optional(),
    auditor_can_export: z.boolean().optional(),
    asset_groups_label: z.string().trim().max(40).optional(),
    default_due_days: z.object(Object.fromEntries(SEVERITIES.map((s) => [s, z.number().int().min(1).max(3650).optional()]))).strict().optional(),
  }).strict().optional(),
}).strict();

r.patch('/:orgId/me/settings', requireSession, requireOrg, async (c) => {
  const org = c.get('org');
  requirePerm(org, 'org.manage');
  const body = parseWith(SettingsPatch, await readJsonBody(c.req));
  const db = c.env.DB;
  const cur = await db.prepare('SELECT name, industry, retention_days, data_steward_user_id, settings FROM organizations WHERE id = ?')
    .bind(org.orgId).first<{ name: string; industry: string | null; retention_days: number; data_steward_user_id: string | null; settings: string }>();
  if (!cur) throw new HttpError(404, 'not_found', 'Not found');
  if (body.data_steward_user_id) {
    const m = await db.prepare('SELECT 1 FROM memberships WHERE org_id = ? AND user_id = ?').bind(org.orgId, body.data_steward_user_id).first();
    if (!m) throw new HttpError(422, 'validation', 'Data steward must be a member', [{ path: ['data_steward_user_id'], message: 'not_a_member' }]);
  }
  const user = c.get('user');
  const actor = `user:${user.id}`;
  const settings = { ...parseJson<OrgSettings>(cur.settings, {}), ...(body.settings ?? {}) };
  const next = {
    name: body.name ?? cur.name,
    industry: body.industry !== undefined ? body.industry : cur.industry,
    retention_days: body.retention_days ?? cur.retention_days,
    steward: body.data_steward_user_id !== undefined ? body.data_steward_user_id : cur.data_steward_user_id,
  };
  const stmts: D1PreparedStatement[] = [
    db.prepare('UPDATE organizations SET name = ?, industry = ?, retention_days = ?, data_steward_user_id = ?, settings = ? WHERE id = ?')
      .bind(next.name, next.industry, next.retention_days, next.steward, JSON.stringify(settings), org.orgId),
  ];
  const changed = Object.keys(body).filter((k) => k !== 'retention_days' && k !== 'data_steward_user_id');
  if (changed.length) {
    stmts.push(auditStmt(db, { orgId: org.orgId, actor, actorLabel: user.name, action: 'org.update', objectType: 'org', objectId: org.orgId, meta: { fields: changed, settings_keys: Object.keys(body.settings ?? {}) } }));
  }
  if (body.retention_days !== undefined && body.retention_days !== cur.retention_days) {
    stmts.push(auditStmt(db, { orgId: org.orgId, actor, actorLabel: user.name, action: 'org.retention_set', objectType: 'org', objectId: org.orgId, meta: { from: cur.retention_days, to: body.retention_days } }));
  }
  if (body.data_steward_user_id !== undefined && body.data_steward_user_id !== cur.data_steward_user_id) {
    stmts.push(auditStmt(db, { orgId: org.orgId, actor, actorLabel: user.name, action: 'org.steward_set', objectType: 'org', objectId: org.orgId, meta: { steward_user_id: body.data_steward_user_id } }));
  }
  await db.batch(stmts);
  // Refresh context settings for the response.
  c.set('org', { ...org, settings });
  return c.json(await orgMe(c));
});

export default r;
