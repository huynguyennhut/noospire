// Shared export service for HTTP and durable Telegram report delivery.
import type { Env, OrgContext, SessionUser } from './types';
import { requirePerm, requireProject } from './rbac';
import { HttpError, notFound } from './errors';
import { audit } from './audit';
import { id, now } from './util';
import { gatherReportData, buildCsv, type ReportFilters, type ReportKind } from './report-data';
import { buildPdf } from './pdf';
import { decryptString } from './crypto';
import { redactValue } from './redact';
import { putReport, deleteReports } from './report-store';
import { enforceQuota, utcDayStart } from './quotas';
const MAX_PDF_FINDINGS = 1500;
const CONTENT_TYPE = { PDF: 'application/pdf', CSV: 'text/csv; charset=utf-8' } as const;
const EXT = { PDF: 'pdf', CSV: 'csv' } as const;
type StoredFilters = ReportFilters & { scope_project_ids: string[] | null; sensitive?: boolean; secrets?: boolean };
export async function createReport(env: Env, org: OrgContext, user: SessionUser, kind: ReportKind, format: 'PDF' | 'CSV', filters: ReportFilters,
  options: { reportId?: string; sensitive?: boolean; secrets?: boolean; progress?: (stage: string) => Promise<void> } = {}) {
  requirePerm(org, 'report.export');
  if (options.secrets && !org.limits.evidence_unmasked) throw new HttpError(403, 'forbidden', 'The platform administrator has not allowed unmasked evidence');
  if (options.secrets) options = { ...options, sensitive: true };
  if (options.sensitive) {
    requirePerm(org, 'org.manage');
    if (kind !== 'TECHNICAL' || format !== 'PDF') throw new HttpError(422, 'validation', 'Real data is only available in the technical PDF');
  }
  if (filters.project_id) {
    requireProject(org, filters.project_id);
    const p = await env.DB.prepare('SELECT 1 AS ok FROM projects WHERE id = ? AND org_id = ?').bind(filters.project_id, org.orgId).first();
    if (!p) throw notFound();
  }

  const createdAt = now();
  // Resolve exact object scope before export, including retries after project grants change.
  for (const [table, objectId] of [['assets', filters.asset_id], ['scan_runs', filters.run_id]] as const) {
    if (!objectId) continue;
    const obj = await env.DB.prepare(`SELECT project_id${table === 'scan_runs' ? ', asset_id' : ''} FROM ${table} WHERE id = ? AND org_id = ?`)
      .bind(objectId, org.orgId).first<{ project_id: string; asset_id?: string }>();
    if (!obj) throw notFound();
    requireProject(org, obj.project_id);
    if (filters.project_id && filters.project_id !== obj.project_id) throw notFound();
    if (obj.asset_id && filters.asset_id && obj.asset_id !== filters.asset_id) throw notFound();
    filters = { ...filters, project_id: obj.project_id, ...(obj.asset_id ? { asset_id: obj.asset_id } : {}) };
  }
  if (options.reportId) {
    const prior = await env.DB.prepare('SELECT id, kind, format, bytes, created_at FROM reports WHERE id = ? AND org_id = ? AND created_by = ?')
      .bind(options.reportId, org.orgId, user.id).first<{ id: string; kind: string; format: string; bytes: number; created_at: string }>();
    if (prior) return prior;
  }
  if (filters.run_id) {
    const run = await env.DB.prepare('SELECT created_at, finished_at FROM scan_runs WHERE id = ? AND org_id = ?')
      .bind(filters.run_id, org.orgId).first<{ created_at: string; finished_at: string | null }>();
    if (!run?.finished_at) throw new HttpError(409, 'conflict', 'Scan has not finished');
    filters = { ...filters, from: run.created_at, to: run.finished_at };
  }
  const today = await env.DB.prepare('SELECT COUNT(*) AS n FROM reports WHERE org_id = ? AND created_at >= ?')
    .bind(org.orgId, utcDayStart(createdAt)).first<{ n: number }>();
  enforceQuota('quota_reports', org.limits.max_reports_per_day, today?.n ?? 0);
  await options.progress?.('COLLECTING');
  const data = await gatherReportData(env.DB, org, kind, filters, {
    nowIso: createdAt, maxFindings: format === 'PDF' ? MAX_PDF_FINDINGS : undefined,
    secrets: options.secrets,
    reveal: options.sensitive ? async (x) => {
      const full = await decryptString(env, x, `evidence:${org.orgId}`);
      return options.secrets ? full : JSON.stringify(redactValue(JSON.parse(full), 0, true)); // the switch may have been on when it was stored
    } : undefined,
  });
  await options.progress?.('RENDERING');
  const bytes = format === 'PDF' ? await buildPdf(data) : buildCsv(data);

  const reportId = options.reportId ?? id('rpt');
  await options.progress?.('STORING');
  const key = `orgs/${org.orgId}/reports/${reportId}.${EXT[format]}`;
  await putReport(env, key, org.orgId, bytes, {
    contentType: CONTENT_TYPE[format],
    custom: { org_id: org.orgId, report_id: reportId, kind, format },
  });
  const stored: StoredFilters = { ...data.filters, scope_project_ids: org.projectIds, ...(options.sensitive ? { sensitive: true } : {}), ...(options.secrets ? { secrets: true } : {}) };
  try {
    await env.DB.prepare(
      'INSERT INTO reports (id, org_id, kind, format, filters, r2_key, bytes, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ).bind(reportId, org.orgId, kind, format, JSON.stringify(stored), key, bytes.byteLength, user.id, createdAt).run();
  } catch (e) {
    await deleteReports(env, [key]);
    throw e;
  }
  await audit(env.DB, {
    orgId: org.orgId, actor: `user:${user.id}`, actorLabel: user.email, action: 'report.export',
    objectType: 'report', objectId: reportId,
    meta: { kind, format, filters: data.filters, sensitive: !!options.sensitive, unmasked: !!options.secrets, bytes: bytes.byteLength },
  });
  return { id: reportId, kind, format, bytes: bytes.byteLength, created_at: createdAt };
}
