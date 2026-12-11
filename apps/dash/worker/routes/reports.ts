// OWNER: reports agent (round 1), tenant agent (round 2: per-day export quota). Report export (PDF/CSV → private R2) and authorized download.
import { getReport } from '../lib/report-store';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, OrgContext } from '../lib/types';
import { SEVERITIES } from '../lib/types';
import { can, requirePerm } from '../lib/rbac';
import { HttpError, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { parseJson } from '../lib/util';
import { ENVIRONMENTS, type ReportFilters } from '../lib/report-data';
import { createReport } from '../lib/report-create';

const r = new Hono<AppEnv>();

const MAX_BODY = 16 * 1024;

const Body = z.object({
  kind: z.enum(['EXECUTIVE', 'TECHNICAL']),
  format: z.enum(['PDF', 'CSV']),
  /** Technical PDF with personal data readable (owner/administrator only). */
  sensitive: z.boolean().default(false),
  /** Passwords, tokens and cookies too; only when the platform administrator allowed it for this organization. */
  secrets: z.boolean().default(false),
  filters: z.object({
    project_id: z.string().min(1).max(64).optional(),
    asset_id: z.string().min(1).max(64).optional(),
    run_id: z.string().min(1).max(64).optional(),
    environment: z.enum(ENVIRONMENTS as [string, ...string[]]).optional(),
    from: z.string().min(1).max(40).optional(),
    to: z.string().min(1).max(40).optional(),
    severity: z.union([
      z.enum(SEVERITIES as [string, ...string[]]),
      z.array(z.enum(SEVERITIES as [string, ...string[]])).max(5),
    ]).optional(),
  }).strict().default({}),
}).strict();

const CONTENT_TYPE = { PDF: 'application/pdf', CSV: 'text/csv; charset=utf-8' } as const;
const EXT = { PDF: 'pdf', CSV: 'csv' } as const;

interface ReportRow {
  id: string; org_id: string; kind: 'EXECUTIVE' | 'TECHNICAL'; format: 'PDF' | 'CSV'; filters: string;
  r2_key: string; bytes: number; created_by: string; created_at: string; created_by_name?: string | null;
}

/** Stored filters also record the project scope the report was generated under. */
interface StoredFilters extends ReportFilters { scope_project_ids?: string[] | null; sensitive?: boolean; secrets?: boolean }

/** A project-scoped member may only see reports generated within their own project scope. */
function withinScope(org: OrgContext, row: ReportRow): boolean {
  if (org.projectIds === null) return true;
  const f = parseJson<StoredFilters>(row.filters, {});
  const scope = f.project_id ? [f.project_id] : f.scope_project_ids;
  return Array.isArray(scope) && scope.every((p) => org.projectIds!.includes(p));
}

function mayDownload(org: OrgContext, row: ReportRow, userId: string): boolean {
  const stored = parseJson<StoredFilters>(row.filters, {});
  if (stored.sensitive && !can(org, 'org.manage')) return false;
  if (stored.secrets && !org.limits.evidence_unmasked) return false;
  return can(org, 'report.export') || (can(org, 'report.read') && row.created_by === userId);
}

r.post('/', async (c) => {
  const org = c.get('org');
  const user = c.get('user');
  requirePerm(org, 'report.export');
  const len = Number(c.req.header('content-length') || 0);
  if (len > MAX_BODY) throw new HttpError(413, 'too_large', 'Body too large');
  const raw = await c.req.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'too_large', 'Body too large');
  const parsed = Body.safeParse(parseJson<unknown>(raw, null));
  if (!parsed.success) throw new HttpError(422, 'validation', 'Invalid body', parsed.error.issues);
  const { kind, format } = parsed.data;
  const pf = parsed.data.filters;
  const filters: ReportFilters = {
    project_id: pf.project_id,
    asset_id: pf.asset_id,
    run_id: pf.run_id,
    environment: pf.environment as ReportFilters['environment'],
    from: pf.from,
    to: pf.to,
    severity: pf.severity ? ([] as string[]).concat(pf.severity) as ReportFilters['severity'] : undefined,
  };
  return c.json(await createReport(c.env, org, user, kind, format, filters, { sensitive: parsed.data.sensitive, secrets: parsed.data.secrets }), 201);
});

r.get('/', async (c) => {
  const org = c.get('org');
  const user = c.get('user');
  if (!can(org, 'report.read') && !can(org, 'report.export')) throw new HttpError(403, 'forbidden', 'Missing permission: report.read');
  const page = Math.max(1, Number(c.req.query('page')) || 1);
  const size = Math.min(100, Math.max(1, Number(c.req.query('size')) || 25));
  const all = can(org, 'report.export');
  const where = all ? 'r.org_id = ?' : 'r.org_id = ? AND r.created_by = ?';
  const binds = all ? [org.orgId] : [org.orgId, user.id];
  const { results } = await c.env.DB.prepare(
    `SELECT r.id, r.org_id, r.kind, r.format, r.filters, r.r2_key, r.bytes, r.created_by, r.created_at, u.name AS created_by_name
       FROM reports r LEFT JOIN users u ON u.id = r.created_by
      WHERE ${where} ORDER BY r.created_at DESC LIMIT 1000`,
  ).bind(...binds).all<ReportRow>();
  const visible = results.filter((row) => withinScope(org, row));
  const items = visible.slice((page - 1) * size, page * size).map((row) => {
    const { scope_project_ids: _s, sensitive, secrets, ...filters } = parseJson<StoredFilters>(row.filters, {});
    return {
      id: row.id, kind: row.kind, format: row.format, filters, sensitive: !!sensitive, secrets: !!secrets, bytes: row.bytes,
      created_by: { id: row.created_by, name: row.created_by_name ?? null }, created_at: row.created_at,
      can_download: mayDownload(org, row, user.id),
    };
  });
  return c.json({ items, page, size, total: visible.length });
});

r.get('/:id/download', async (c) => {
  // requireOrg (index.ts) re-reads the membership + role from D1 on this very request.
  const org = c.get('org');
  const user = c.get('user');
  const row = await c.env.DB.prepare(
    'SELECT id, org_id, kind, format, filters, r2_key, bytes, created_by, created_at FROM reports WHERE id = ? AND org_id = ?',
  ).bind(c.req.param('id'), org.orgId).first<ReportRow>();
  if (!row || row.org_id !== org.orgId || !withinScope(org, row)) throw notFound();
  if (!mayDownload(org, row, user.id)) throw new HttpError(403, 'forbidden', 'Missing permission: report.export');
  const prefix = `orgs/${org.orgId}/reports/`;
  if (!row.r2_key.startsWith(prefix) || row.r2_key.slice(prefix.length) !== `${row.id}.${EXT[row.format]}`) throw notFound();
  const obj = await getReport(c.env, row.r2_key, org.orgId);
  if (!obj) throw notFound();

  await audit(c.env.DB, {
    orgId: org.orgId, actor: `user:${user.id}`, actorLabel: user.email, action: 'report.download',
    objectType: 'report', objectId: row.id, meta: { kind: row.kind, format: row.format, bytes: obj.size },
  });
  const filename = `noospire-${row.kind.toLowerCase()}-${row.created_at.slice(0, 10)}-${row.id}.${EXT[row.format]}`;
  return new Response(obj.body, {
    headers: {
      'Content-Type': CONTENT_TYPE[row.format],
      'Content-Length': String(obj.size),
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
});

export default r;
