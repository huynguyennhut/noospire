// OWNER: core agent. Findings list/detail/patch (mounted at /api/orgs/:orgId/findings).
// Manual finding creation lives in routes/imports.ts (ingest agent).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx, FindingStatus, OrgContext, Role } from '../lib/types';
import { OPEN_STATUSES, SEVERITIES } from '../lib/types';
import { HttpError, forbidden, notFound, parseWith, readJsonBody } from '../lib/errors';
import { can, projectFilter, requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { redact } from '../lib/redact';
import { id, now, pageParams, parseJson } from '../lib/util';
import { computePriority, overdueDays, prioritySql } from '../lib/priority';
import { activeExceptionFor } from '../lib/exceptions-core';
import { bugReportMarkdown, gatherBugReport } from '../lib/bugreport';
import { buildBugReportPdf } from '../lib/pdf';

const r = new Hono<AppEnv>();

export const ALL_STATUSES: FindingStatus[] = ['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION', 'RESOLVED', 'FALSE_POSITIVE', 'RISK_ACCEPTED'];
export const CLOSED_STATUSES: FindingStatus[] = ['RESOLVED', 'FALSE_POSITIVE', 'RISK_ACCEPTED'];
const inList = (xs: readonly string[]) => xs.map((s) => `'${s}'`).join(',');

export interface FindingRow {
  id: string; org_id: string; project_id: string; asset_id: string; source_id: string; fingerprint: string;
  title: string; rule_id: string | null; location: string | null; severity: string; cve: string | null; cvss: number | null;
  kev: number; intel_source: string | null; intel_updated_at: string | null; evidence?: string | null; recommendation?: string | null;
  status: string; assignee_user_id: string | null; due_at: string | null; needs_review: number; review_reason: string | null;
  first_seen_at: string; last_seen_at: string; last_import_id: string | null; created_at: string; updated_at: string;
  asset_name: string; asset_type: string; asset_criticality: string; asset_exposure: string; assignee_name: string | null;
}

const LIST_COLS = `f.id, f.project_id, f.asset_id, f.source_id, f.fingerprint, f.title, f.rule_id, f.location, f.severity, f.cve, f.cvss,
  f.kev, f.intel_source, f.intel_updated_at, f.status, f.assignee_user_id, f.due_at, f.needs_review, f.review_reason,
  f.first_seen_at, f.last_seen_at, f.last_import_id, f.created_at, f.updated_at,
  a.name AS asset_name, a.type AS asset_type, a.criticality AS asset_criticality, a.exposure AS asset_exposure, u.name AS assignee_name`;
const FROM = `FROM findings f JOIN assets a ON a.id = f.asset_id AND a.org_id = f.org_id LEFT JOIN users u ON u.id = f.assignee_user_id`;

export function shapeFinding(f: FindingRow, org: OrgContext, nowIso: string) {
  const { asset_name, asset_type, asset_criticality, asset_exposure, assignee_name, org_id: _o, ...rest } = f;
  return {
    ...rest,
    kev: !!f.kev,
    needs_review: !!f.needs_review,
    overdue: overdueDays(f.due_at, f.status, nowIso) !== null,
    assignee: f.assignee_user_id ? { id: f.assignee_user_id, name: assignee_name } : null,
    asset: { id: f.asset_id, name: asset_name, type: asset_type, criticality: asset_criticality, exposure: asset_exposure },
    priority: computePriority(f, org.settings, nowIso),
  };
}

export interface FindingQuery {
  where: string[]; binds: (string | number)[]; sort?: string; limit: number; offset: number;
}

/** Org + project-scoped finding query (items + total). Extra WHERE clauses must use aliases f/a. */
export async function queryFindings(c: Ctx, q: FindingQuery) {
  const org = c.get('org');
  const t = now();
  const pf = projectFilter(org, 'f.project_id');
  const where = ['f.org_id = ?', pf.sql, ...q.where].join(' AND ');
  const binds = [org.orgId, ...pf.binds, ...q.binds];
  const prio = prioritySql(org.settings, t);
  const sevRank = `CASE f.severity ${SEVERITIES.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ')} ELSE 9 END`;
  const order = {
    priority: 'priority_score DESC, f.last_seen_at DESC',
    due: 'f.due_at IS NULL, f.due_at ASC, priority_score DESC',
    severity: `${sevRank} ASC, priority_score DESC`,
    last_seen: 'f.last_seen_at DESC',
  }[q.sort ?? 'priority'] ?? 'priority_score DESC';
  const [items, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${LIST_COLS}, ${prio.sql} AS priority_score ${FROM} WHERE ${where} ORDER BY ${order}, f.id LIMIT ? OFFSET ?`)
      .bind(...prio.binds, ...binds, q.limit, q.offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${where}`).bind(...binds),
  ]);
  return {
    items: (items.results as unknown as (FindingRow & { priority_score: number })[]).map(({ priority_score: _p, ...f }) => shapeFinding(f, org, t)),
    total: (total.results[0] as { n: number }).n,
  };
}

const ListQuery = z.object({
  status: z.string().max(200).optional(),
  severity: z.string().max(100).optional(),
  project_id: z.string().max(64).optional(),
  asset_id: z.string().max(64).optional(),
  source_id: z.string().max(64).optional(),
  assignee: z.string().max(64).optional(),
  overdue: z.enum(['0', '1']).optional(),
  needs_review: z.enum(['0', '1']).optional(),
  q: z.string().max(200).optional(),
  sort: z.enum(['priority', 'due', 'severity', 'last_seen']).optional(),
}).passthrough();

const likeEscape = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  const q = parseWith(ListQuery, c.req.query());
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (q.status) {
    let statuses: string[];
    if (q.status === 'open') statuses = OPEN_STATUSES;
    else if (q.status === 'closed') statuses = CLOSED_STATUSES;
    else {
      statuses = q.status.split(',').map((s) => s.trim().toUpperCase());
      if (statuses.some((s) => !(ALL_STATUSES as string[]).includes(s))) throw new HttpError(422, 'validation', 'Invalid status', [{ path: ['status'], message: 'invalid' }]);
    }
    where.push(`f.status IN (${inList(statuses)})`);
  }
  if (q.severity) {
    const sev = q.severity.split(',').map((s) => s.trim().toUpperCase());
    if (sev.some((s) => !(SEVERITIES as string[]).includes(s))) throw new HttpError(422, 'validation', 'Invalid severity', [{ path: ['severity'], message: 'invalid' }]);
    where.push(`f.severity IN (${inList(sev)})`);
  }
  if (q.project_id) { where.push('f.project_id = ?'); binds.push(q.project_id); }
  if (q.asset_id) { where.push('f.asset_id = ?'); binds.push(q.asset_id); }
  if (q.source_id) { where.push('f.source_id = ?'); binds.push(q.source_id); }
  if (q.assignee === 'me') { where.push('f.assignee_user_id = ?'); binds.push(c.get('user').id); }
  else if (q.assignee === 'none') where.push('f.assignee_user_id IS NULL');
  else if (q.assignee) { where.push('f.assignee_user_id = ?'); binds.push(q.assignee); }
  if (q.overdue === '1') { where.push(`f.due_at IS NOT NULL AND f.due_at < ? AND f.status IN (${inList(OPEN_STATUSES)})`); binds.push(now()); }
  if (q.needs_review === '1') where.push('f.needs_review = 1');
  if (q.q) {
    where.push(`(f.title LIKE ? ESCAPE '\\' OR f.rule_id LIKE ? ESCAPE '\\' OR f.cve LIKE ? ESCAPE '\\' OR f.location LIKE ? ESCAPE '\\' OR a.name LIKE ? ESCAPE '\\')`);
    const l = likeEscape(q.q);
    binds.push(l, l, l, l, l);
  }
  const { page, size, offset } = pageParams((k) => c.req.query(k));
  const res = await queryFindings(c, { where, binds, sort: q.sort, limit: size, offset });
  return c.json({ ...res, page, size });
});

/** Full finding detail, or 404 when not in this org / the member's projects. */
export async function findingDetail(c: Ctx, findingId: string) {
  const org = c.get('org');
  const t = now();
  const pf = projectFilter(org, 'f.project_id');
  const f = await c.env.DB.prepare(
    `SELECT f.*, a.name AS asset_name, a.type AS asset_type, a.criticality AS asset_criticality, a.exposure AS asset_exposure,
            u.name AS assignee_name, s.name AS source_name, s.kind AS source_kind
       ${FROM} LEFT JOIN sources s ON s.id = f.source_id AND s.org_id = f.org_id
      WHERE f.id = ? AND f.org_id = ? AND ${pf.sql}`,
  ).bind(findingId, org.orgId, ...pf.binds).first<FindingRow & { source_name: string | null; source_kind: string | null }>();
  if (!f) throw notFound();
  const { results: events } = await c.env.DB.prepare(
    `SELECT e.id, e.actor, e.kind, e.from_value, e.to_value, e.note, e.import_id, e.at, u.name AS actor_name
       FROM finding_events e LEFT JOIN users u ON e.actor = 'user:' || u.id
      WHERE e.org_id = ? AND e.finding_id = ? ORDER BY e.at, e.id`,
  ).bind(org.orgId, f.id).all();
  const exRef = await activeExceptionFor(c.env.DB, org.orgId, f.asset_id, { findingId: f.id, ruleId: f.rule_id, location: f.location }, t);
  const exception = exRef
    ? await c.env.DB.prepare(
      `SELECT e.id, e.scope_type, e.scope_value, e.reason, e.expires_at, e.status, e.approver_user_id, u.name AS approver_name
         FROM exceptions e LEFT JOIN users u ON u.id = e.approver_user_id WHERE e.id = ? AND e.org_id = ?`,
    ).bind(exRef.id, org.orgId).first()
    : null;
  const { source_name, source_kind, ...row } = f;
  return {
    ...shapeFinding(row, org, t),
    evidence: f.evidence ?? null,
    recommendation: f.recommendation ?? null,
    source: { id: f.source_id, name: source_name, kind: source_kind },
    events,
    exception,
  };
}

r.get('/:id', async (c) => {
  requirePerm(c.get('org'), 'finding.read');
  return c.json(await findingDetail(c, c.req.param('id')));
});

const isoDate = z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s)), 'invalid_date').transform((s) => new Date(s).toISOString());

const PatchFinding = z.object({
  status: z.enum(ALL_STATUSES as [FindingStatus, ...FindingStatus[]]).optional(),
  assignee_user_id: z.string().max(64).nullable().optional(),
  due_at: isoDate.nullable().optional(),
  note: z.string().trim().max(2000).optional(),
}).strict().refine((b) => Object.keys(b).length > 0, 'empty_patch');

r.patch('/:id', async (c) => {
  const org = c.get('org');
  const user = c.get('user');
  const canWrite = can(org, 'finding.write');
  if (!canWrite && !can(org, 'finding.work')) throw forbidden('Missing permission: finding.work');
  const body = parseWith(PatchFinding, await readJsonBody(c.req, 16 * 1024));
  const db = c.env.DB;
  const pf = projectFilter(org, 'project_id');
  const cur = await db.prepare(
    `SELECT id, project_id, status, assignee_user_id, due_at FROM findings WHERE id = ? AND org_id = ? AND ${pf.sql}`,
  ).bind(c.req.param('id'), org.orgId, ...pf.binds).first<{ id: string; project_id: string; status: FindingStatus; assignee_user_id: string | null; due_at: string | null }>();
  if (!cur) throw notFound();

  const note = body.note ? redact(body.note, 2000) : null;
  const statusChange = body.status !== undefined && body.status !== cur.status ? body.status : undefined;
  const assignChange = body.assignee_user_id !== undefined && body.assignee_user_id !== cur.assignee_user_id;
  const dueChange = body.due_at !== undefined && body.due_at !== cur.due_at;

  if (canWrite) {
    if (statusChange === 'FALSE_POSITIVE' || statusChange === 'RISK_ACCEPTED') {
      if (!note || note.length < 8) throw new HttpError(422, 'validation', 'A note (≥ 8 characters) is required', [{ path: ['note'], message: 'note_required' }]);
    }
    if (statusChange === 'RESOLVED') {
      requirePerm(org, 'finding.verify');
      if (cur.status !== 'PENDING_VERIFICATION') throw new HttpError(409, 'invalid_transition', 'RESOLVED only from PENDING_VERIFICATION');
    }
  } else {
    // ENGINEER (finding.work only): project scope already enforced above.
    if (body.due_at !== undefined) throw forbidden('Engineers cannot set due dates');
    if (statusChange) {
      if (statusChange !== 'IN_PROGRESS' && statusChange !== 'PENDING_VERIFICATION') throw forbidden('Engineers may only set IN_PROGRESS or PENDING_VERIFICATION');
      if (!(OPEN_STATUSES as string[]).includes(cur.status)) throw new HttpError(409, 'invalid_transition', 'Finding is closed');
    }
    if (assignChange) {
      const selfAssign = body.assignee_user_id === user.id;
      const selfUnassign = body.assignee_user_id === null && cur.assignee_user_id === user.id;
      if (!selfAssign && !selfUnassign) throw forbidden('Engineers may only assign findings to themselves');
    }
  }

  if (assignChange && body.assignee_user_id) {
    const m = await db.prepare('SELECT role, project_ids FROM memberships WHERE org_id = ? AND user_id = ?')
      .bind(org.orgId, body.assignee_user_id).first<{ role: Role; project_ids: string | null }>();
    const ok = m && m.role !== 'AUDITOR' && (m.project_ids === null || parseJson<string[]>(m.project_ids, []).includes(cur.project_id));
    if (!ok) throw new HttpError(422, 'validation', 'Assignee must be a member with access to this project', [{ path: ['assignee_user_id'], message: 'invalid_assignee' }]);
  }

  const t = now();
  const actor = `user:${user.id}`;
  const label = user.name;
  const sets: string[] = [];
  const setBinds: (string | number | null)[] = [];
  const stmts: D1PreparedStatement[] = [];
  const event = (kind: string, from: string | null, to: string | null, n: string | null) =>
    db.prepare('INSERT INTO finding_events (id, org_id, finding_id, actor, kind, from_value, to_value, note, at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(id('fev'), org.orgId, cur.id, actor, kind, from, to, n, t);
  const aud = (action: 'finding.status' | 'finding.assign' | 'finding.due' | 'finding.comment', meta: Record<string, unknown>) =>
    auditStmt(db, { orgId: org.orgId, actor, actorLabel: label, action, objectType: 'finding', objectId: cur.id, meta });

  if (statusChange) {
    sets.push('status = ?'); setBinds.push(statusChange);
    if (canWrite) sets.push('needs_review = 0', 'review_reason = NULL');
    stmts.push(event('STATUS', cur.status, statusChange, note), aud('finding.status', { from: cur.status, to: statusChange, with_note: !!note }));
  }
  if (assignChange) {
    sets.push('assignee_user_id = ?'); setBinds.push(body.assignee_user_id ?? null);
    stmts.push(event('ASSIGN', cur.assignee_user_id, body.assignee_user_id ?? null, null), aud('finding.assign', { from: cur.assignee_user_id, to: body.assignee_user_id ?? null }));
  }
  if (dueChange) {
    sets.push('due_at = ?'); setBinds.push(body.due_at ?? null);
    stmts.push(event('DUE', cur.due_at, body.due_at ?? null, null), aud('finding.due', { from: cur.due_at, to: body.due_at ?? null }));
  }
  if (note && !statusChange) {
    stmts.push(event('COMMENT', null, null, note), aud('finding.comment', {}));
  }
  if (sets.length) {
    stmts.unshift(db.prepare(`UPDATE findings SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND org_id = ?`)
      .bind(...setBinds, t, cur.id, org.orgId));
  }
  if (stmts.length) await db.batch(stmts);
  return c.json(await findingDetail(c, cur.id));
});

// 0015 — single-finding vulnerability report (English, disclosure format). ?format=pdf (default) | md
r.get('/:id/bug-report', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  const fmt = c.req.query('format') === 'md' ? 'md' : 'pdf';
  const o = await c.env.DB.prepare('SELECT name FROM organizations WHERE id = ?').bind(org.orgId).first<{ name: string }>();
  const rep = await gatherBugReport(c.env.DB, org, o?.name ?? '', c.req.param('id'));
  const u = c.get('user');
  await auditStmt(c.env.DB, { orgId: org.orgId, actor: `user:${u.id}`, actorLabel: u.name, action: 'report.export', objectType: 'finding', objectId: rep.finding.id,
    meta: { kind: 'BUG_REPORT', format: fmt } }).run();
  const name = `${rep.report_id}.${fmt}`;
  if (fmt === 'md') return new Response(bugReportMarkdown(rep), { headers: { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' } });
  const bytes = await buildBugReportPdf(rep);
  return new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' } });
});

export default r;
