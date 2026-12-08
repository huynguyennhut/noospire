// OWNER: core agent. Risk exceptions + review queue (mounted at /api/orgs/:orgId/exceptions).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx } from '../lib/types';
import { OPEN_STATUSES } from '../lib/types';
import { HttpError, notFound, parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { addDays, id, now, pageParams } from '../lib/util';
import { releaseCoveredFindings, scopeMatchSql } from '../lib/exceptions-core';
import { queryFindings } from './findings';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });
const OPEN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');

const EX_COLS = `e.id, e.asset_id, a.name AS asset_name, a.project_id, e.scope_type, e.scope_value, e.reason, e.approver_user_id,
  ua.name AS approver_name, e.expires_at, e.status, e.created_by, uc.name AS created_by_name, e.created_at, e.updated_at`;
const EX_FROM = `FROM exceptions e JOIN assets a ON a.id = e.asset_id AND a.org_id = e.org_id
  LEFT JOIN users ua ON ua.id = e.approver_user_id LEFT JOIN users uc ON uc.id = e.created_by`;

interface ExRow { id: string; asset_id: string; project_id: string; scope_type: string; scope_value: string; status: string; expires_at: string }

async function loadException(c: Ctx, exId: string) {
  const org = c.get('org');
  const pf = projectFilter(org, 'a.project_id');
  const row = await c.env.DB.prepare(`SELECT ${EX_COLS} ${EX_FROM} WHERE e.id = ? AND e.org_id = ? AND ${pf.sql}`)
    .bind(exId, org.orgId, ...pf.binds).first<ExRow>();
  if (!row) throw notFound();
  return row;
}

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'exception.read');
  const pf = projectFilter(org, 'a.project_id');
  const where = ['e.org_id = ?', pf.sql];
  const binds: (string | number)[] = [org.orgId, ...pf.binds];
  const status = c.req.query('status');
  if (status) {
    if (!['ACTIVE', 'EXPIRED', 'REVOKED'].includes(status)) throw new HttpError(422, 'validation', 'Invalid status', [{ path: ['status'], message: 'invalid' }]);
    where.push('e.status = ?'); binds.push(status);
  }
  const assetId = c.req.query('asset_id');
  if (assetId) { where.push('e.asset_id = ?'); binds.push(assetId); }
  const { page, size, offset } = pageParams((k) => c.req.query(k));
  const w = where.join(' AND ');
  const [items, total] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT ${EX_COLS},
         (SELECT COUNT(*) FROM findings f WHERE f.org_id = e.org_id AND f.asset_id = e.asset_id AND ${scopeMatchSql('e', 'f')}) AS covered_findings
         ${EX_FROM} WHERE ${w} ORDER BY e.status = 'ACTIVE' DESC, e.expires_at ASC LIMIT ? OFFSET ?`,
    ).bind(...binds, size, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n ${EX_FROM} WHERE ${w}`).bind(...binds),
  ]);
  return c.json({ items: items.results, page, size, total: (total.results[0] as { n: number }).n });
});

r.get('/review-queue', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  const { page, size, offset } = pageParams((k) => c.req.query(k));
  const res = await queryFindings(c, { where: ['f.needs_review = 1'], binds: [], sort: 'priority', limit: size, offset });
  return c.json({ ...res, page, size });
});

const futureIso = z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s)), 'invalid_date').transform((s) => new Date(s).toISOString())
  .refine((s) => s > now(), 'must_be_future').refine((s) => s <= addDays(now(), 366), 'max_one_year');

const CreateException = z.object({
  asset_id: z.string().min(1).max(64),
  scope_type: z.enum(['FINDING', 'RULE', 'PATH_PREFIX']),
  scope_value: z.string().trim().min(1).max(500),
  reason: z.string().trim().min(10).max(2000),
  approver_user_id: z.string().min(1).max(64),
  expires_at: futureIso,
}).strict();

r.post('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'exception.manage');
  const body = parseWith(CreateException, await readJsonBody(c.req));
  const db = c.env.DB;
  const pf = projectFilter(org, 'project_id');
  const asset = await db.prepare(`SELECT id, project_id FROM assets WHERE id = ? AND org_id = ? AND ${pf.sql}`)
    .bind(body.asset_id, org.orgId, ...pf.binds).first<{ id: string; project_id: string }>();
  if (!asset) throw notFound();
  const approver = await db.prepare(`SELECT role FROM memberships WHERE org_id = ? AND user_id = ? AND role IN ('OWNER','ADMIN')`)
    .bind(org.orgId, body.approver_user_id).first();
  if (!approver) throw new HttpError(422, 'validation', 'Approver must be an OWNER or ADMIN of this organization', [{ path: ['approver_user_id'], message: 'invalid_approver' }]);
  if (body.scope_type === 'FINDING') {
    const f = await db.prepare('SELECT 1 FROM findings WHERE id = ? AND org_id = ? AND asset_id = ?').bind(body.scope_value, org.orgId, asset.id).first();
    if (!f) throw new HttpError(422, 'validation', 'Finding not on this asset', [{ path: ['scope_value'], message: 'finding_not_on_asset' }]);
  }
  const t = now();
  const exId = id('exc');
  const user = c.get('user');
  const actor = `user:${user.id}`;
  // Covered OPEN findings on this asset only.
  const { results: covered } = await db.prepare(
    `SELECT f.id, f.status FROM findings f, (SELECT ? AS scope_type, ? AS scope_value) e
      WHERE f.org_id = ? AND f.asset_id = ? AND f.status IN (${OPEN}) AND ${scopeMatchSql('e', 'f')}`,
  ).bind(body.scope_type, body.scope_value, org.orgId, asset.id).all<{ id: string; status: string }>();
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO exceptions (id, org_id, asset_id, scope_type, scope_value, reason, approver_user_id, expires_at, status, created_by, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?, 'ACTIVE', ?,?,?)`)
      .bind(exId, org.orgId, asset.id, body.scope_type, body.scope_value, body.reason, body.approver_user_id, body.expires_at, user.id, t, t),
    db.prepare(`INSERT INTO exception_events (id, org_id, exception_id, actor, kind, note, at) VALUES (?,?,?,?, 'CREATED', ?, ?)`)
      .bind(id('xev'), org.orgId, exId, actor, `findings_covered:${covered.length}`, t),
  ];
  for (const f of covered) {
    stmts.push(
      db.prepare(`UPDATE findings SET status = 'RISK_ACCEPTED', needs_review = 0, review_reason = NULL, updated_at = ? WHERE id = ? AND org_id = ?`)
        .bind(t, f.id, org.orgId),
      db.prepare(`INSERT INTO finding_events (id, org_id, finding_id, actor, kind, from_value, to_value, note, at) VALUES (?,?,?,?, 'EXCEPTION', ?, 'RISK_ACCEPTED', ?, ?)`)
        .bind(id('fev'), org.orgId, f.id, actor, f.status, `exception:${exId}`, t),
    );
  }
  stmts.push(auditStmt(db, { orgId: org.orgId, actor, actorLabel: user.name, action: 'exception.create', objectType: 'exception', objectId: exId,
    meta: { asset_id: asset.id, scope_type: body.scope_type, expires_at: body.expires_at, findings_covered: covered.length } }));
  await db.batch(stmts);
  return c.json({ ...(await loadException(c, exId)), findings_covered: covered.length }, 201);
});

const PatchException = z.object({
  reason: z.string().trim().min(10).max(2000).optional(),
  expires_at: futureIso.optional(),
}).strict().refine((b) => Object.keys(b).length > 0, 'empty_patch');

r.patch('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'exception.manage');
  const ex = await loadException(c, c.req.param('id'));
  if (ex.status !== 'ACTIVE') throw new HttpError(409, 'conflict', 'Only ACTIVE exceptions can be changed');
  const body = parseWith(PatchException, await readJsonBody(c.req));
  const db = c.env.DB;
  const t = now();
  const { actor, actorLabel } = who(c);
  await db.batch([
    db.prepare(`UPDATE exceptions SET reason = COALESCE(?, reason), expires_at = COALESCE(?, expires_at), updated_at = ? WHERE id = ? AND org_id = ? AND status = 'ACTIVE'`)
      .bind(body.reason ?? null, body.expires_at ?? null, t, ex.id, org.orgId),
    db.prepare(`INSERT INTO exception_events (id, org_id, exception_id, actor, kind, note, at) VALUES (?,?,?,?, 'UPDATED', ?, ?)`)
      .bind(id('xev'), org.orgId, ex.id, actor, `fields:${Object.keys(body).join(',')}`, t),
    auditStmt(db, { orgId: org.orgId, actor, actorLabel, action: 'exception.update', objectType: 'exception', objectId: ex.id,
      meta: { fields: Object.keys(body), expires_at: body.expires_at ?? ex.expires_at } }),
  ]);
  return c.json(await loadException(c, ex.id));
});

r.post('/:id/revoke', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'exception.manage');
  const ex = await loadException(c, c.req.param('id'));
  if (ex.status !== 'ACTIVE') throw new HttpError(409, 'conflict', 'Only ACTIVE exceptions can be revoked');
  const db = c.env.DB;
  const t = now();
  const { actor, actorLabel } = who(c);
  const upd = await db.prepare(`UPDATE exceptions SET status = 'REVOKED', updated_at = ? WHERE id = ? AND org_id = ? AND status = 'ACTIVE'`)
    .bind(t, ex.id, org.orgId).run();
  if (!upd.meta.changes) throw new HttpError(409, 'conflict', 'Only ACTIVE exceptions can be revoked');
  const rel = await releaseCoveredFindings(db, { id: ex.id, org_id: org.orgId, asset_id: ex.asset_id }, 'exception_revoked', actor, t);
  await db.batch([
    db.prepare(`INSERT INTO exception_events (id, org_id, exception_id, actor, kind, note, at) VALUES (?,?,?,?, 'REVOKED', ?, ?)`)
      .bind(id('xev'), org.orgId, ex.id, actor, `findings_flagged:${rel.count}`, t),
    ...rel.stmts,
    auditStmt(db, { orgId: org.orgId, actor, actorLabel, action: 'exception.revoke', objectType: 'exception', objectId: ex.id, meta: { findings_flagged: rel.count } }),
  ]);
  return c.json({ ...(await loadException(c, ex.id)), findings_flagged: rel.count });
});

export default r;
