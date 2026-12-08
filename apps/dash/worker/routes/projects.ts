// OWNER: core agent. Projects & org-defined asset groups (mounted at /api/orgs/:orgId/projects).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx } from '../lib/types';
import { OPEN_STATUSES } from '../lib/types';
import { conflict, notFound, parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm, requireProject } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { id, now } from '../lib/util';
import { enforceQuota } from '../lib/quotas';

async function activeProjects(c: Ctx): Promise<number> {
  const row = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE org_id = ? AND archived_at IS NULL').bind(c.get('org').orgId).first<{ n: number }>();
  return row?.n ?? 0;
}

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });
const OPEN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'project.read');
  const pf = projectFilter(org, 'p.id');
  const archived = c.req.query('include_archived') === '1' ? '' : 'AND p.archived_at IS NULL';
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.name, p.key, p.description, p.created_at, p.archived_at,
            (SELECT COUNT(*) FROM assets a WHERE a.org_id = p.org_id AND a.project_id = p.id AND a.archived_at IS NULL) AS asset_count,
            (SELECT COUNT(*) FROM findings f WHERE f.org_id = p.org_id AND f.project_id = p.id AND f.status IN (${OPEN})) AS open_findings
       FROM projects p WHERE p.org_id = ? AND ${pf.sql} ${archived} ORDER BY p.created_at`,
  ).bind(org.orgId, ...pf.binds).all();
  return c.json(results);
});

const CreateProject = z.object({
  name: z.string().trim().min(1).max(100),
  key: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  description: z.string().trim().max(500).optional(),
}).strict();

r.post('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'project.manage');
  const body = parseWith(CreateProject, await readJsonBody(c.req));
  const db = c.env.DB;
  if (await db.prepare('SELECT 1 FROM projects WHERE org_id = ? AND key = ?').bind(org.orgId, body.key).first()) {
    throw conflict('Project key already exists');
  }
  enforceQuota('quota_projects', org.limits.max_projects, await activeProjects(c));
  const pid = id('prj');
  const t = now();
  await db.batch([
    db.prepare('INSERT INTO projects (id, org_id, name, key, description, created_at) VALUES (?,?,?,?,?,?)')
      .bind(pid, org.orgId, body.name, body.key, body.description ?? null, t),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'project.create', objectType: 'project', objectId: pid, meta: { key: body.key } }),
  ]);
  return c.json({ id: pid, name: body.name, key: body.key, description: body.description ?? null, created_at: t, archived_at: null }, 201);
});

r.get('/groups', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const { results } = await c.env.DB.prepare(
    `SELECT g.id, g.name, (SELECT COUNT(*) FROM assets a WHERE a.org_id = g.org_id AND a.group_id = g.id AND a.archived_at IS NULL) AS asset_count
       FROM asset_groups g WHERE g.org_id = ? ORDER BY g.name`,
  ).bind(org.orgId).all();
  return c.json(results);
});

r.post('/groups', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.write');
  const body = parseWith(z.object({ name: z.string().trim().min(1).max(60) }).strict(), await readJsonBody(c.req));
  const db = c.env.DB;
  if (await db.prepare('SELECT 1 FROM asset_groups WHERE org_id = ? AND name = ?').bind(org.orgId, body.name).first()) {
    throw conflict('Group already exists');
  }
  const gid = id('grp');
  await db.batch([
    db.prepare('INSERT INTO asset_groups (id, org_id, name) VALUES (?,?,?)').bind(gid, org.orgId, body.name),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'asset_group.create', objectType: 'asset_group', objectId: gid }),
  ]);
  return c.json({ id: gid, name: body.name }, 201);
});

const PatchProject = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  archived: z.boolean().optional(),
}).strict();

r.patch('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'project.manage');
  const pid = c.req.param('id');
  requireProject(org, pid);
  const body = parseWith(PatchProject, await readJsonBody(c.req));
  const db = c.env.DB;
  const cur = await db.prepare('SELECT id, name, key, description, created_at, archived_at FROM projects WHERE id = ? AND org_id = ?')
    .bind(pid, org.orgId).first<{ id: string; name: string; key: string; description: string | null; created_at: string; archived_at: string | null }>();
  if (!cur) throw notFound();
  if (body.archived === false && cur.archived_at) enforceQuota('quota_projects', org.limits.max_projects, await activeProjects(c));
  const next = {
    ...cur,
    name: body.name ?? cur.name,
    description: body.description !== undefined ? body.description : cur.description,
    archived_at: body.archived === undefined ? cur.archived_at : body.archived ? (cur.archived_at ?? now()) : null,
  };
  await db.batch([
    db.prepare('UPDATE projects SET name = ?, description = ?, archived_at = ? WHERE id = ? AND org_id = ?')
      .bind(next.name, next.description, next.archived_at, pid, org.orgId),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'project.update', objectType: 'project', objectId: pid, meta: { fields: Object.keys(body) } }),
  ]);
  return c.json(next);
});

export default r;
