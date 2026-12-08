// OWNER: ingest agent (round 1), tenant agent (round 2: plan import cap via readLimitedBody default, manualSource export). Import history + session uploads (SARIF / JSON) + manual finding create.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx, OrgContext, Severity } from '../lib/types';
import { SEVERITIES } from '../lib/types';
import { HttpError, notFound } from '../lib/errors';
import { requirePerm, requireProject } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { id as newId, now, randomToken, sha256Hex } from '../lib/util';
import {
  fromDocItem, idempotencyKeyOf, importView, ingest, parseJsonBody, readLimitedBody, resolveAsset, IngestRejected,
  type ImportRow, type IngestOutcome,
} from '../lib/ingest-core';
import { parseSarif } from '../lib/sarif';
import { FindingsDocSchema, MAX_FINDINGS_PER_IMPORT } from '../lib/schema';
import { loadSource, type SourceRow } from './sources';

const r = new Hono<AppEnv>();

const userActor = (c: Ctx) => `user:${c.get('user').id}`;

/** SQL restricting imports to those touching the member's projects (null projectIds = all). */
function importScope(org: OrgContext): { sql: string; binds: string[] } {
  if (org.projectIds === null) return { sql: '1=1', binds: [] };
  if (org.projectIds.length === 0) return { sql: '1=0', binds: [] };
  const ph = org.projectIds.map(() => '?').join(',');
  return {
    sql: `(EXISTS (SELECT 1 FROM json_each(i.asset_ids) j JOIN assets a ON a.id = j.value AND a.org_id = i.org_id WHERE a.project_id IN (${ph}))
           OR s.project_id IN (${ph}))`,
    binds: [...org.projectIds, ...org.projectIds],
  };
}

export function outcomeBody(o: IngestOutcome) {
  return { import_id: o.import.import_id, status: o.import.status, counts: o.import.counts, asset_ids: o.import.asset_ids, replayed: o.replayed };
}

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.read');
  const page = Math.max(1, Number(c.req.query('page')) || 1);
  const size = Math.min(100, Math.max(1, Number(c.req.query('size')) || 25));
  const where = ['i.org_id = ?'];
  const binds: unknown[] = [org.orgId];
  const sourceId = c.req.query('source_id');
  if (sourceId) { where.push('i.source_id = ?'); binds.push(sourceId); }
  const status = c.req.query('status');
  if (status) {
    if (!['PROCESSING', 'SUCCEEDED', 'FAILED'].includes(status)) throw new HttpError(422, 'validation', 'Invalid status');
    where.push('i.status = ?'); binds.push(status);
  }
  const scope = importScope(org);
  where.push(scope.sql); binds.push(...scope.binds);
  const from = `FROM imports i JOIN sources s ON s.id = i.source_id AND s.org_id = i.org_id WHERE ${where.join(' AND ')}`;
  const total = await c.env.DB.prepare(`SELECT COUNT(*) AS n ${from}`).bind(...binds).first<{ n: number }>();
  const rs = await c.env.DB.prepare(`SELECT i.*, s.name AS source_name, s.kind AS source_kind ${from} ORDER BY i.received_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, size, (page - 1) * size).all<ImportRow & { source_name: string; source_kind: string }>();
  return c.json({
    items: rs.results.map((row) => ({ ...importView(row), source: { id: row.source_id, name: row.source_name, kind: row.source_kind } })),
    page, size, total: total?.n ?? 0,
  });
});

r.get('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'source.read');
  const scope = importScope(org);
  const row = await c.env.DB.prepare(
    `SELECT i.*, s.name AS source_name, s.kind AS source_kind FROM imports i JOIN sources s ON s.id = i.source_id AND s.org_id = i.org_id
      WHERE i.id = ? AND i.org_id = ? AND ${scope.sql}`,
  ).bind(c.req.param('id'), org.orgId, ...scope.binds).first<ImportRow & { source_name: string; source_kind: string }>();
  if (!row) throw notFound();
  const v = importView(row);
  const assets = v.asset_ids.length
    ? (await c.env.DB.prepare(`SELECT id, name, identifier, project_id FROM assets WHERE org_id = ? AND id IN (${v.asset_ids.map(() => '?').join(',')})`)
        .bind(org.orgId, ...v.asset_ids).all<{ id: string; name: string; identifier: string; project_id: string }>()).results
        .filter((a) => org.projectIds === null || org.projectIds.includes(a.project_id))
    : [];
  return c.json({ ...v, source: { id: row.source_id, name: row.source_name, kind: row.source_kind }, assets });
});

/* ---------- session uploads ---------- */

async function uploadSource(c: Ctx): Promise<SourceRow> {
  const sid = c.req.query('source_id');
  if (!sid) throw new HttpError(422, 'validation', 'source_id query parameter is required');
  const s = await loadSource(c, sid);
  if (s.archived_at) throw new HttpError(409, 'conflict', 'Source is archived');
  return s;
}

/** Asset in the member's projects (and the source's project, when the source is project-bound). */
async function sessionAsset(c: Ctx, s: SourceRow, ref: string, project?: string | null) {
  const org = c.get('org');
  let allowed = org.projectIds;
  if (s.project_id) allowed = allowed === null || allowed.includes(s.project_id) ? [s.project_id] : [];
  return resolveAsset(c.env.DB, org.orgId, ref, allowed, project);
}

r.post('/sarif', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'ingest.write');
  const s = await uploadSource(c);
  const assetRef = c.req.query('asset_id');
  if (!assetRef) throw new HttpError(422, 'validation', 'asset_id query parameter is required');
  const key = idempotencyKeyOf(c)!;
  const target = await sessionAsset(c, s, assetRef); // 404 before reading the body
  const body = await readLimitedBody(c);
  const out = await ingest({
    db: c.env.DB, orgId: org.orgId, sourceId: s.id, actor: userActor(c), actorLabel: c.get('user').name, format: 'SARIF',
    idempotencyKey: key, bodySha256: body.sha256, bytes: body.bytes, settings: org.settings,
    prepare: () => {
      const parsed = parseSarif(parseJsonBody(body.text));
      return { ...target, findings: parsed.findings, skipped: parsed.skipped };
    },
  });
  return c.json(outcomeBody(out), out.replayed ? 200 : 202);
});

r.post('/json', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'ingest.write');
  const s = await uploadSource(c);
  const key = idempotencyKeyOf(c)!;
  const body = await readLimitedBody(c);
  const out = await ingest({
    db: c.env.DB, orgId: org.orgId, sourceId: s.id, actor: userActor(c), actorLabel: c.get('user').name, format: 'JSON',
    idempotencyKey: key, bodySha256: body.sha256, bytes: body.bytes, settings: org.settings,
    prepare: async () => {
      const raw = parseJsonBody(body.text);
      tooMany(raw);
      const doc = FindingsDocSchema.parse(raw);
      const target = await sessionAsset(c, s, doc.asset, doc.project);
      return { ...target, findings: doc.findings.map(fromDocItem) };
    },
  });
  return c.json(outcomeBody(out), out.replayed ? 200 : 202);
});

export function tooMany(raw: unknown): void {
  const n = raw && typeof raw === 'object' && Array.isArray((raw as { findings?: unknown }).findings) ? (raw as { findings: unknown[] }).findings.length : 0;
  if (n > MAX_FINDINGS_PER_IMPORT) throw new IngestRejected(413, 'too_many_findings', `At most ${MAX_FINDINGS_PER_IMPORT} findings per import (got ${n})`);
}

/* ---------- manual create ---------- */

const ManualFinding = z.object({
  source_id: z.string().min(1).max(64).nullish(),
  asset_id: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(500),
  severity: z.enum(SEVERITIES as [Severity, ...Severity[]]),
  rule_id: z.string().trim().max(256).nullish(),
  location: z.string().trim().max(2000).nullish(),
  cve: z.string().trim().regex(/^CVE-\d{4}-\d{4,}$/i).nullish(),
  evidence: z.string().max(20000).nullish(),
  recommendation: z.string().max(8000).nullish(),
  assignee_user_id: z.string().min(1).max(64).nullish(),
  due_at: z.string().datetime({ offset: true }).nullish(),
});

export async function manualSource(c: Ctx): Promise<SourceRow> {
  const org = c.get('org');
  const existing = await c.env.DB.prepare(
    `SELECT * FROM sources WHERE org_id = ? AND kind = 'MANUAL' AND project_id IS NULL AND archived_at IS NULL ORDER BY created_at LIMIT 1`,
  ).bind(org.orgId).first<SourceRow>();
  if (existing) return existing;
  const s: SourceRow = {
    id: newId('src'), org_id: org.orgId, project_id: null, name: 'Thủ công', kind: 'MANUAL', expected_interval_hours: null,
    health: 'NEVER', last_success_at: null, last_error_at: null, last_error: null, created_at: now(), archived_at: null,
  };
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO sources (id, org_id, project_id, name, kind, health, created_at) VALUES (?,?,?,?,?,?,?)')
      .bind(s.id, s.org_id, null, s.name, s.kind, s.health, s.created_at),
    auditStmt(c.env.DB, { orgId: org.orgId, actor: userActor(c), actorLabel: c.get('user').name, action: 'source.create', objectType: 'source', objectId: s.id,
      meta: { name: s.name, kind: s.kind, auto: true } }),
  ]);
  return s;
}

r.post('/manual', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.write');
  const body = await readLimitedBody(c, 64 * 1024);
  let raw: unknown;
  try { raw = JSON.parse(body.text); } catch { throw new HttpError(422, 'validation', 'Body must be JSON'); }
  const p = ManualFinding.safeParse(raw);
  if (!p.success) throw new HttpError(422, 'validation', 'Invalid input', p.error.issues);
  const b = p.data;

  const asset = await c.env.DB.prepare('SELECT id, project_id FROM assets WHERE id = ? AND org_id = ? AND archived_at IS NULL')
    .bind(b.asset_id, org.orgId).first<{ id: string; project_id: string }>();
  if (!asset) throw notFound();
  requireProject(org, asset.project_id);

  const s = b.source_id ? await loadSource(c, b.source_id) : await manualSource(c);
  if (s.archived_at) throw new HttpError(409, 'conflict', 'Source is archived');
  if (s.project_id && s.project_id !== asset.project_id) throw notFound();

  if (b.assignee_user_id) {
    const m = await c.env.DB.prepare('SELECT project_ids FROM memberships WHERE org_id = ? AND user_id = ?')
      .bind(org.orgId, b.assignee_user_id).first<{ project_ids: string | null }>();
    const pids = m ? (m.project_ids === null ? null : (JSON.parse(m.project_ids) as string[])) : undefined;
    if (pids === undefined || (pids !== null && !pids.includes(asset.project_id))) {
      throw new HttpError(422, 'validation', 'Assignee is not a member with access to this project');
    }
  }

  const key = idempotencyKeyOf(c, false) ?? `manual:${randomToken(24)}`;
  const out = await ingest({
    db: c.env.DB, orgId: org.orgId, sourceId: s.id, actor: userActor(c), actorLabel: c.get('user').name, format: 'MANUAL',
    idempotencyKey: key, bodySha256: await sha256Hex(body.text), bytes: body.bytes, settings: org.settings,
    manual: { assigneeUserId: b.assignee_user_id ?? null, dueAt: b.due_at ? new Date(b.due_at).toISOString() : null },
    prepare: () => ({
      assetId: asset.id, projectId: asset.project_id,
      findings: [{ ruleId: b.rule_id ?? null, title: b.title, severity: b.severity, location: b.location ?? null, cve: b.cve ?? null,
        evidence: b.evidence ?? null, recommendation: b.recommendation ?? null }],
    }),
  });
  const fid = out.findingIds[0];
  const finding = fid
    ? await c.env.DB.prepare('SELECT * FROM findings WHERE id = ? AND org_id = ?').bind(fid, org.orgId).first<Record<string, unknown>>()
    : null;
  if (!finding) throw notFound();
  const created = !out.replayed && out.import.counts.new > 0;
  return c.json({ ...finding, import_id: out.import.import_id, created }, created ? 201 : 200);
});

export default r;
