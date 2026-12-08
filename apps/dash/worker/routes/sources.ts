// OWNER: ingest agent. Sources (data feeds) and their ingestion tokens.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx, OrgContext } from '../lib/types';
import { HttpError, notFound } from '../lib/errors';
import { projectFilter, requirePerm, requireProject } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { mintSourceToken } from '../lib/auth';
import { addHours, id as newId, now, parseJson } from '../lib/util';

const r = new Hono<AppEnv>();

export interface SourceRow {
  id: string; org_id: string; project_id: string | null; name: string; kind: 'MANUAL' | 'SARIF' | 'JSON';
  expected_interval_hours: number | null; health: 'NEVER' | 'OK' | 'LATE' | 'ERROR';
  last_success_at: string | null; last_error_at: string | null; last_error: string | null; created_at: string; archived_at: string | null;
}
interface TokenRow { id: string; source_id: string; prefix: string; project_ids: string; created_at: string; last_used_at: string | null; revoked_at: string | null; replaced_by: string | null }

const actorLabel = (c: Ctx) => c.get('user').name;
const actor = (c: Ctx) => `user:${c.get('user').id}`;

async function body<T extends z.ZodTypeAny>(c: Ctx, schema: T): Promise<z.infer<T>> {
  const cl = Number(c.req.header('content-length') || 0);
  if (cl > 64 * 1024) throw new HttpError(413, 'too_large', 'Body too large');
  let raw: unknown;
  try { raw = await c.req.json(); } catch { throw new HttpError(422, 'validation', 'Body must be JSON'); }
  const p = schema.safeParse(raw);
  if (!p.success) throw new HttpError(422, 'validation', 'Invalid input', p.error.issues);
  return p.data;
}

/** Source visible to the member (project-scoped members only see their projects' sources and org-wide ones). */
export async function loadSource(c: Ctx, sourceId: string): Promise<SourceRow> {
  const org = c.get('org');
  const s = await c.env.DB.prepare('SELECT * FROM sources WHERE id = ? AND org_id = ?').bind(sourceId, org.orgId).first<SourceRow>();
  if (!s) throw notFound();
  if (s.project_id && org.projectIds !== null && !org.projectIds.includes(s.project_id)) throw notFound();
  return s;
}

async function requireOrgProject(c: Ctx, org: OrgContext, projectId: string): Promise<void> {
  const p = await c.env.DB.prepare('SELECT id FROM projects WHERE id = ? AND org_id = ? AND archived_at IS NULL').bind(projectId, org.orgId).first();
  if (!p) throw notFound();
  requireProject(org, projectId);
}

function tokenView(t: TokenRow) {
  return { id: t.id, prefix: t.prefix, project_ids: parseJson<string[]>(t.project_ids, []), created_at: t.created_at,
    last_used_at: t.last_used_at, revoked_at: t.revoked_at, replaced_by: t.replaced_by };
}

function sourceView(s: SourceRow, tokens: TokenRow[]) {
  return {
    id: s.id, name: s.name, kind: s.kind, project_id: s.project_id, expected_interval_hours: s.expected_interval_hours,
    health: s.health, last_success_at: s.last_success_at, last_error_at: s.last_error_at, last_error: s.last_error,
    created_at: s.created_at, archived_at: s.archived_at, tokens: tokens.filter((t) => t.source_id === s.id).map(tokenView),
  };
}

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.read');
  const pf = projectFilter(org, 'project_id');
  const includeArchived = c.req.query('archived') === '1';
  const rs = await c.env.DB.prepare(
    `SELECT * FROM sources WHERE org_id = ? AND (project_id IS NULL OR ${pf.sql}) ${includeArchived ? '' : 'AND archived_at IS NULL'}
      ORDER BY created_at`,
  ).bind(org.orgId, ...pf.binds).all<SourceRow>();
  const tokens = await c.env.DB.prepare(
    'SELECT id, source_id, prefix, project_ids, created_at, last_used_at, revoked_at, replaced_by FROM source_tokens WHERE org_id = ? ORDER BY created_at',
  ).bind(org.orgId).all<TokenRow>();
  return c.json(rs.results.map((s) => sourceView(s, tokens.results)));
});

r.get('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.read');
  const s = await loadSource(c, c.req.param('id'));
  const tokens = await c.env.DB.prepare(
    'SELECT id, source_id, prefix, project_ids, created_at, last_used_at, revoked_at, replaced_by FROM source_tokens WHERE org_id = ? AND source_id = ? ORDER BY created_at',
  ).bind(org.orgId, s.id).all<TokenRow>();
  return c.json(sourceView(s, tokens.results));
});

const CreateSource = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['MANUAL', 'SARIF', 'JSON']),
  project_id: z.string().min(1).max(64).nullish(),
  expected_interval_hours: z.number().int().min(1).max(8760).nullish(),
});

r.post('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.manage');
  const b = await body(c, CreateSource);
  if (b.project_id) await requireOrgProject(c, org, b.project_id);
  else if (org.projectIds !== null) throw new HttpError(422, 'validation', 'project_id is required for project-scoped members');
  const s: SourceRow = {
    id: newId('src'), org_id: org.orgId, project_id: b.project_id ?? null, name: b.name, kind: b.kind,
    expected_interval_hours: b.expected_interval_hours ?? null, health: 'NEVER', last_success_at: null, last_error_at: null,
    last_error: null, created_at: now(), archived_at: null,
  };
  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO sources (id, org_id, project_id, name, kind, expected_interval_hours, health, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).bind(s.id, s.org_id, s.project_id, s.name, s.kind, s.expected_interval_hours, s.health, s.created_at),
    auditStmt(c.env.DB, { orgId: org.orgId, actor: actor(c), actorLabel: actorLabel(c), action: 'source.create', objectType: 'source', objectId: s.id,
      meta: { name: s.name, kind: s.kind, project_id: s.project_id, expected_interval_hours: s.expected_interval_hours } }),
  ]);
  return c.json(sourceView(s, []), 201);
});

const PatchSource = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  project_id: z.string().min(1).max(64).nullable().optional(),
  expected_interval_hours: z.number().int().min(1).max(8760).nullable().optional(),
  archived: z.boolean().optional(),
}).refine((v) => Object.keys(v).length > 0, 'Nothing to update');

r.patch('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.manage');
  const s = await loadSource(c, c.req.param('id'));
  const b = await body(c, PatchSource);
  if (b.project_id) await requireOrgProject(c, org, b.project_id);
  if (b.project_id === null && org.projectIds !== null) throw new HttpError(422, 'validation', 'project_id is required for project-scoped members');
  const next = { ...s };
  if (b.name !== undefined) next.name = b.name;
  if (b.project_id !== undefined) next.project_id = b.project_id;
  if (b.expected_interval_hours !== undefined) next.expected_interval_hours = b.expected_interval_hours;
  if (b.archived !== undefined) next.archived_at = b.archived ? (s.archived_at ?? now()) : null;
  // A LATE source whose expectation no longer applies goes back to OK (NEVER/ERROR only change on import).
  if (next.health === 'LATE' && next.last_success_at &&
      (next.expected_interval_hours === null || addHours(next.last_success_at, next.expected_interval_hours) >= now())) next.health = 'OK';
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE sources SET name = ?, project_id = ?, expected_interval_hours = ?, archived_at = ?, health = ? WHERE id = ? AND org_id = ?')
      .bind(next.name, next.project_id, next.expected_interval_hours, next.archived_at, next.health, s.id, org.orgId),
    auditStmt(c.env.DB, { orgId: org.orgId, actor: actor(c), actorLabel: actorLabel(c), action: 'source.update', objectType: 'source', objectId: s.id,
      meta: { changes: Object.keys(b) } }),
  ]);
  const tokens = await c.env.DB.prepare(
    'SELECT id, source_id, prefix, project_ids, created_at, last_used_at, revoked_at, replaced_by FROM source_tokens WHERE org_id = ? AND source_id = ?',
  ).bind(org.orgId, s.id).all<TokenRow>();
  return c.json(sourceView(next, tokens.results));
});

/* ---------- tokens ---------- */

const CreateToken = z.object({ project_ids: z.array(z.string().min(1).max(64)).min(1).max(50) });

async function checkTokenProjects(c: Ctx, s: SourceRow, projectIds: string[]): Promise<string[]> {
  const org = c.get('org');
  const ids = [...new Set(projectIds)];
  for (const p of ids) await requireOrgProject(c, org, p);
  if (s.project_id && ids.some((p) => p !== s.project_id)) {
    throw new HttpError(422, 'validation', 'Token projects must match the source project');
  }
  return ids;
}

r.post('/:id/tokens', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.manage');
  const s = await loadSource(c, c.req.param('id'));
  if (s.archived_at) throw new HttpError(409, 'conflict', 'Source is archived');
  const b = await body(c, CreateToken);
  const projectIds = await checkTokenProjects(c, s, b.project_ids);
  const minted = await mintSourceToken();
  const tid = newId('tok');
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO source_tokens (id, org_id, source_id, prefix, secret_hash, project_ids, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .bind(tid, org.orgId, s.id, minted.prefix, minted.hash, JSON.stringify(projectIds), c.get('user').id, t),
    auditStmt(c.env.DB, { orgId: org.orgId, actor: actor(c), actorLabel: actorLabel(c), action: 'token.create', objectType: 'source_token', objectId: tid,
      meta: { source_id: s.id, prefix: minted.prefix, project_ids: projectIds } }),
  ]);
  return c.json({ id: tid, token: minted.token, prefix: minted.prefix, project_ids: projectIds, created_at: t }, 201);
});

async function loadToken(c: Ctx, sourceId: string, tokenId: string): Promise<TokenRow> {
  const t = await c.env.DB.prepare(
    'SELECT id, source_id, prefix, project_ids, created_at, last_used_at, revoked_at, replaced_by FROM source_tokens WHERE id = ? AND source_id = ? AND org_id = ?',
  ).bind(tokenId, sourceId, c.get('org').orgId).first<TokenRow>();
  if (!t) throw notFound();
  return t;
}

r.post('/:id/tokens/:tokenId/rotate', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.manage');
  const s = await loadSource(c, c.req.param('id'));
  if (s.archived_at) throw new HttpError(409, 'conflict', 'Source is archived');
  const old = await loadToken(c, s.id, c.req.param('tokenId'));
  if (old.revoked_at) throw new HttpError(409, 'conflict', 'Token already revoked');
  const minted = await mintSourceToken();
  const tid = newId('tok');
  const t = now();
  const res = await c.env.DB.batch([
    c.env.DB.prepare('UPDATE source_tokens SET revoked_at = ?, replaced_by = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL')
      .bind(t, tid, old.id, org.orgId),
    c.env.DB.prepare(
      `INSERT INTO source_tokens (id, org_id, source_id, prefix, secret_hash, project_ids, created_by, created_at)
       SELECT ?,?,?,?,?,?,?,? WHERE changes() > 0`,
    ).bind(tid, org.orgId, s.id, minted.prefix, minted.hash, old.project_ids, c.get('user').id, t),
    auditStmt(c.env.DB, { orgId: org.orgId, actor: actor(c), actorLabel: actorLabel(c), action: 'token.rotate', objectType: 'source_token', objectId: old.id,
      meta: { source_id: s.id, old_prefix: old.prefix, new_prefix: minted.prefix, replacement_id: tid } }),
  ]);
  if (!res[1].meta.changes) throw new HttpError(409, 'conflict', 'Token already revoked');
  return c.json({ id: tid, token: minted.token, prefix: minted.prefix, project_ids: parseJson<string[]>(old.project_ids, []), created_at: t, replaces: old.id }, 201);
});

r.post('/:id/tokens/:tokenId/revoke', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.manage');
  const s = await loadSource(c, c.req.param('id'));
  const tok = await loadToken(c, s.id, c.req.param('tokenId'));
  if (tok.revoked_at) return c.json(tokenView(tok));
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE source_tokens SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL').bind(t, tok.id, org.orgId),
    auditStmt(c.env.DB, { orgId: org.orgId, actor: actor(c), actorLabel: actorLabel(c), action: 'token.revoke', objectType: 'source_token', objectId: tok.id,
      meta: { source_id: s.id, prefix: tok.prefix } }),
  ]);
  return c.json(tokenView({ ...tok, revoked_at: t }));
});

export default r;
