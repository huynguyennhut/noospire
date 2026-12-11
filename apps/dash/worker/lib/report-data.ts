import { orgPosture, type PostureResult } from './posture';
// OWNER: reports agent. Data gathering shared by GET /overview and report exports.
// Every query is tenant-filtered by org_id (from the session-resolved OrgContext) and by
// projectFilter() for project-scoped members. Evidence is redacted again before export.
import type { OrgContext, Severity } from './types';
import { OPEN_STATUSES, SEVERITIES, ASSET_TYPES } from './types';
import { projectFilter } from './rbac';
import { redact } from './redact';
import { badRequest } from './errors';
import { computePriority } from './priority';
import { aiNarrativesForReport, type AiNarrative } from './ai-report'; // AI (S6) hook
import { parseJson } from './util';
import { DEFAULT_DUE_DAYS } from './ingest-core';

export type Environment = 'production' | 'staging' | 'development' | 'other';
export const ENVIRONMENTS: Environment[] = ['production', 'staging', 'development', 'other'];

export interface ReportFilters {
  project_id?: string;
  asset_id?: string;
  run_id?: string;
  environment?: Environment;
  from?: string;
  to?: string;
  severity?: Severity[];
}

export type SourceState = 'never' | 'fresh' | 'stale' | 'error';

export interface SourceFreshness {
  id: string; name: string; kind: string; health: string;
  last_success_at: string | null; last_error_at: string | null;
  expected_interval_hours: number | null; state: SourceState;
}

export interface TrendPoint { day: string; new: number; resolved: number }

export interface Overview {
  assets: { total: number; by_type: Record<string, number>; by_environment: Record<string, number> };
  findings: { open_by_severity: Record<Severity, number>; overdue: number; needs_review: number };
  trend: TrendPoint[];
  sources: SourceFreshness[];
  coverage: { assets_without_data: number; assets_total: number };
  generated_at: string;
}

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OPEN_SQL = `(${OPEN_STATUSES.map((s) => `'${s}'`).join(',')})`;

/* ---------------- Filters / period ---------------- */

function parseBound(v: string, end: boolean): string {
  if (DATE_RE.test(v)) return `${v}T${end ? '23:59:59.999' : '00:00:00.000'}Z`;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw badRequest(`Invalid date: ${v.slice(0, 40)}`);
  return new Date(t).toISOString();
}

/** Resolves [from,to] (default: last 30 days ending now). Max 366 days. */
export function resolvePeriod(from: string | undefined, to: string | undefined, nowIso: string): { from: string; to: string } {
  const toIso = to ? parseBound(to, true) : nowIso;
  const fromIso = from ? parseBound(from, false) : new Date(Date.parse(toIso) - 29 * DAY_MS).toISOString().slice(0, 10) + 'T00:00:00.000Z';
  if (fromIso > toIso) throw badRequest('from must be before to');
  if (Date.parse(toIso) - Date.parse(fromIso) > 366 * DAY_MS) throw badRequest('Period is limited to 366 days');
  return { from: fromIso, to: toIso };
}

interface Frag { sql: string; binds: unknown[] }

function assetScope(org: OrgContext, f: ReportFilters, a = 'a'): Frag {
  const pf = projectFilter(org, `${a}.project_id`);
  const conds = [`${a}.org_id = ?`, `${a}.archived_at IS NULL`, pf.sql];
  const binds: unknown[] = [org.orgId, ...pf.binds];
  if (f.project_id) { conds.push(`${a}.project_id = ?`); binds.push(f.project_id); }
  if (f.asset_id) { conds.push(`${a}.id = ?`); binds.push(f.asset_id); }
  if (f.run_id) { conds.push(`EXISTS (SELECT 1 FROM scan_runs sr WHERE sr.id = ? AND sr.org_id = ${a}.org_id AND sr.asset_id = ${a}.id)`); binds.push(f.run_id); }
  if (f.environment) { conds.push(`${a}.environment = ?`); binds.push(f.environment); }
  return { sql: conds.join(' AND '), binds };
}

/** Findings f joined to assets a (same org). */
function findingScope(org: OrgContext, f: ReportFilters, withSeverity: boolean): Frag {
  const pf = projectFilter(org, 'f.project_id');
  const conds = ['f.org_id = ?', 'a.org_id = f.org_id', pf.sql];
  const binds: unknown[] = [org.orgId, ...pf.binds];
  if (f.project_id) { conds.push('f.project_id = ?'); binds.push(f.project_id); }
  if (f.asset_id) { conds.push('f.asset_id = ?'); binds.push(f.asset_id); }
  if (f.run_id) { conds.push('(f.last_scan_run_id = ? OR EXISTS (SELECT 1 FROM finding_evidence fe WHERE fe.org_id = f.org_id AND fe.finding_id = f.id AND fe.scan_run_id = ?))'); binds.push(f.run_id, f.run_id); }
  if (f.environment) { conds.push('a.environment = ?'); binds.push(f.environment); }
  if (withSeverity && f.severity?.length) {
    conds.push(`f.severity IN (${f.severity.map(() => '?').join(',')})`);
    binds.push(...f.severity);
  }
  return { sql: conds.join(' AND '), binds };
}

function sourceScope(org: OrgContext, f: ReportFilters): Frag {
  const pf = projectFilter(org, 's.project_id');
  const conds = ['s.org_id = ?', 's.archived_at IS NULL', `(s.project_id IS NULL OR ${pf.sql})`];
  const binds: unknown[] = [org.orgId, ...pf.binds];
  if (f.project_id) { conds.push('(s.project_id IS NULL OR s.project_id = ?)'); binds.push(f.project_id); }
  if (f.asset_id) {
    conds.push(`(EXISTS (SELECT 1 FROM findings sf WHERE sf.org_id = s.org_id AND sf.source_id = s.id AND sf.asset_id = ?) OR EXISTS (SELECT 1 FROM imports si, json_each(si.asset_ids) sa WHERE si.org_id = s.org_id AND si.source_id = s.id AND sa.value = ?))`);
    binds.push(f.asset_id, f.asset_id);
  }
  return { sql: conds.join(' AND '), binds };
}

// Sub-selects that run once per query, not once per asset (that read 70,000 rows a time). The org id is from the session.
const noData = (orgId: string) => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw badRequest('Invalid organization');
  return `NOT EXISTS (SELECT 1 FROM findings fx WHERE fx.org_id = a.org_id AND fx.asset_id = a.id)
  AND a.id NOT IN (SELECT j.value FROM imports i, json_each(i.asset_ids) j
                   WHERE i.org_id = '${orgId}' AND i.status = 'SUCCEEDED' AND j.value IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM scan_runs sr JOIN scan_jobs sj ON sj.run_id = sr.id AND sj.org_id = sr.org_id
                  WHERE sr.org_id = a.org_id AND sr.asset_id = a.id AND sj.status = 'SUCCEEDED')`;
};

/* ---------------- Source freshness ---------------- */

export function sourceState(s: { health: string; last_success_at: string | null; last_error_at: string | null; expected_interval_hours: number | null }, nowIso: string): SourceState {
  if (s.health === 'ERROR' || (s.last_error_at && (!s.last_success_at || s.last_error_at > s.last_success_at))) return 'error';
  if (!s.last_success_at) return 'never';
  if (s.expected_interval_hours && Date.parse(nowIso) - Date.parse(s.last_success_at) > s.expected_interval_hours * 3_600_000) return 'stale';
  return 'fresh';
}

async function loadSources(db: D1Database, org: OrgContext, f: ReportFilters, nowIso: string): Promise<SourceFreshness[]> {
  if (f.run_id) return []; // Run coverage comes from jobs, not unrelated import sources.
  const sc = sourceScope(org, f);
  const { results } = await db.prepare(
    `SELECT s.id, s.name, s.kind, s.health, s.last_success_at, s.last_error_at, s.expected_interval_hours
       FROM sources s WHERE ${sc.sql} ORDER BY s.name`,
  ).bind(...sc.binds).all<Omit<SourceFreshness, 'state'>>();
  return results.map((s) => ({ ...s, state: sourceState(s, nowIso) }));
}

/* ---------------- Overview ---------------- */

export async function computeOverview(db: D1Database, org: OrgContext, f: ReportFilters, nowIso: string): Promise<Overview> {
  const period = resolvePeriod(f.from, f.to, nowIso);
  const as = assetScope(org, f);
  const fs = findingScope(org, f, true); // severity only comes from report filters

  const [assetRows, sevRows, counts, trendRows, cov, sources] = await Promise.all([
    db.prepare(`SELECT a.type, a.environment, COUNT(*) AS n FROM assets a WHERE ${as.sql} GROUP BY a.type, a.environment`)
      .bind(...as.binds).all<{ type: string; environment: string; n: number }>(),
    db.prepare(`SELECT f.severity, COUNT(*) AS n FROM findings f JOIN assets a ON a.id = f.asset_id
                 WHERE ${fs.sql} AND f.status IN ${OPEN_SQL} GROUP BY f.severity`)
      .bind(...fs.binds).all<{ severity: Severity; n: number }>(),
    db.prepare(`SELECT
                  COALESCE(SUM(CASE WHEN f.status IN ${OPEN_SQL} AND f.due_at IS NOT NULL AND f.due_at < ? THEN 1 ELSE 0 END),0) AS overdue,
                  COALESCE(SUM(CASE WHEN f.needs_review = 1 THEN 1 ELSE 0 END),0) AS needs_review
                 FROM findings f JOIN assets a ON a.id = f.asset_id WHERE ${fs.sql}`)
      .bind(nowIso, ...fs.binds).first<{ overdue: number; needs_review: number }>(),
    db.prepare(`SELECT substr(e.at,1,10) AS day,
                       SUM(CASE WHEN e.kind = 'CREATED' THEN 1 ELSE 0 END) AS n_new,
                       SUM(CASE WHEN e.kind = 'STATUS' AND e.to_value = 'RESOLVED' THEN 1 ELSE 0 END) AS n_res
                  FROM finding_events e
                  JOIN findings f ON f.id = e.finding_id AND f.org_id = e.org_id
                  JOIN assets a ON a.id = f.asset_id
                 WHERE e.org_id = ? AND e.at >= ? AND e.at <= ?
                   AND (e.kind = 'CREATED' OR (e.kind = 'STATUS' AND e.to_value = 'RESOLVED'))
                   AND ${fs.sql}
                 GROUP BY day`)
      .bind(org.orgId, period.from, period.to, ...fs.binds).all<{ day: string; n_new: number; n_res: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM assets a WHERE ${as.sql} AND ${noData(org.orgId)}`)
      .bind(...as.binds).first<{ n: number }>(),
    loadSources(db, org, f, nowIso),
  ]);

  const by_type: Record<string, number> = Object.fromEntries(ASSET_TYPES.map((t) => [t, 0]));
  const by_environment: Record<string, number> = Object.fromEntries(ENVIRONMENTS.map((e) => [e, 0]));
  let total = 0;
  for (const r of assetRows.results) {
    total += r.n;
    by_type[r.type] = (by_type[r.type] ?? 0) + r.n;
    by_environment[r.environment] = (by_environment[r.environment] ?? 0) + r.n;
  }
  const open_by_severity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  for (const r of sevRows.results) open_by_severity[r.severity] = r.n;

  const byDay = new Map(trendRows.results.map((r) => [r.day, r]));
  const trend: TrendPoint[] = [];
  for (let t = Date.parse(period.from.slice(0, 10)); t <= Date.parse(period.to.slice(0, 10)); t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    const r = byDay.get(day);
    trend.push({ day, new: r?.n_new ?? 0, resolved: r?.n_res ?? 0 });
  }

  return {
    assets: { total, by_type, by_environment },
    findings: { open_by_severity, overdue: counts?.overdue ?? 0, needs_review: counts?.needs_review ?? 0 },
    trend,
    sources,
    coverage: { assets_without_data: cov?.n ?? 0, assets_total: total },
    generated_at: nowIso,
  };
}

/* ---------------- Priority (core's lib/priority.ts) ---------------- */

export function reportPriority(
  org: OrgContext,
  f: { severity: Severity; kev: number; due_at: string | null; status: string; criticality: string; exposure: string },
  nowIso: string,
): { score: number; reasons: string[] } {
  return computePriority({
    severity: f.severity, kev: f.kev, status: f.status, due_at: f.due_at,
    asset_criticality: f.criticality, asset_exposure: f.exposure,
  }, org.settings, nowIso);
}

/* ---------------- Report data ---------------- */

export type ReportKind = 'EXECUTIVE' | 'TECHNICAL';

export interface FindingRow {
  id: string; title: string; severity: Severity; status: string; rule_id: string | null; location: string | null;
  cve: string | null; cvss: number | null; kev: number; evidence: string | null; recommendation: string | null;
  due_at: string | null; first_seen_at: string; last_seen_at: string; needs_review: number;
  asset_name: string; asset_identifier: string; asset_type: string; environment: string;
  criticality: string; exposure: string; project_name: string; assignee_name: string | null;
  priority?: { score: number; reasons: string[] };
  // Additive (pentest-standard technical report, 0014): engine metadata + latest evidence rows.
  category?: string | null; confidence?: string | null; refs?: string | null; engine_id?: string | null; verification_status?: string | null;
  evidence_items?: { kind: string; data: string; observed_at: string }[];
}

export interface PentestScopeAsset { name: string; identifier: string; type: string; environment: string; verification_status: string; scope_status: string; project_name: string; last_scan_at: string | null }
export interface PentestRun { id: string; asset_name: string; profile_id: string; status: string; trigger: string; created_at: string; finished_at: string | null; engines: string | null; summary: string; jobs?: { engine_id: string; status: string; error: string | null }[] }
export interface PentestEngine { id: string; name: string; category: string; tier: string; execution: string; current_version: string | null }
export interface PentestData { assets: PentestScopeAsset[]; assets_total: number; runs: PentestRun[]; engines: PentestEngine[]; due_days: Record<string, number | null>; pending?: { total: number; dead: number } }

export interface NotAssessedAsset { name: string; identifier: string; type: string; environment: string; project_name: string }

export interface ReportData {
  /** Personal data in evidence is readable (an owner or administrator asked for it). */
  sensitive?: boolean;
  /** Passwords, tokens and cookies too. */
  secrets?: boolean;
  kind: ReportKind;
  org: { id: string; name: string };
  filters: ReportFilters;
  filter_labels: { project: string | null };
  exported_at: string;
  period: { from: string; to: string };
  overview: Overview;
  sources: SourceFreshness[];
  not_assessed: { assets: NotAssessedAsset[]; assets_count: number; sources_never: SourceFreshness[] };
  progress: { opened: number; resolved: number };
  /** Score per assessed area; only for a report on the whole organization. */
  posture?: PostureResult;
  top_risks: FindingRow[];
  overdue: FindingRow[];
  findings: FindingRow[];          // TECHNICAL only (empty for EXECUTIVE)
  findings_truncated: boolean;
  /** Additive (AI, S6): cached AI executive narratives (EXECUTIVE only; empty when none). */
  ai_narratives?: AiNarrative[];
  /** Additive (0014): TECHNICAL only — scope, engagement timeline and tooling for the pentest-standard report. */
  pentest?: PentestData;
}

const FINDING_COLS = `f.id, f.title, f.severity, f.status, f.rule_id, f.location, f.cve, f.cvss, f.kev, f.evidence,
  f.recommendation, f.due_at, f.first_seen_at, f.last_seen_at, f.needs_review,
  a.name AS asset_name, a.identifier AS asset_identifier, a.type AS asset_type, a.environment,
  a.criticality, a.exposure, p.name AS project_name, u.name AS assignee_name,
  f.category, f.confidence, f.refs, f.engine_id, f.verification_status`;
const FINDING_JOINS = `FROM findings f
  JOIN assets a ON a.id = f.asset_id
  JOIN projects p ON p.id = f.project_id AND p.org_id = f.org_id
  LEFT JOIN users u ON u.id = f.assignee_user_id`;

const MAX_TECH_ROWS = 5000;

function clean(f: FindingRow, evidenceLen: number): FindingRow {
  return {
    ...f,
    title: redact(f.title, 500) ?? '',
    location: redact(f.location, 500),
    evidence: redact(f.evidence, evidenceLen),
    recommendation: redact(f.recommendation, 2000),
  };
}

export async function gatherReportData(
  db: D1Database, org: OrgContext, kind: ReportKind, f: ReportFilters,
  opts: { nowIso: string; maxFindings?: number; reveal?: (sealed: string) => Promise<string>; secrets?: boolean },
): Promise<ReportData> {
  const nowIso = opts.nowIso;
  const maxRows = Math.min(opts.maxFindings ?? MAX_TECH_ROWS, MAX_TECH_ROWS);
  const period = resolvePeriod(f.from, f.to, nowIso);
  const filters: ReportFilters = { ...f, from: period.from, to: period.to };
  const overview = await computeOverview(db, org, filters, nowIso);
  const fs = findingScope(org, filters, true);
  const as = assetScope(org, filters);

  const [orgRow, projRow, naAssets, openRows, techRows] = await Promise.all([
    db.prepare('SELECT id, name FROM organizations WHERE id = ?').bind(org.orgId).first<{ id: string; name: string }>(),
    filters.project_id
      ? db.prepare('SELECT name FROM projects WHERE id = ? AND org_id = ?').bind(filters.project_id, org.orgId).first<{ name: string }>()
      : Promise.resolve(null),
    db.prepare(`SELECT a.name, a.identifier, a.type, a.environment, p.name AS project_name
                  FROM assets a JOIN projects p ON p.id = a.project_id AND p.org_id = a.org_id
                 WHERE ${as.sql} AND a.scope_status <> 'PENDING_APPROVAL' AND ${noData(org.orgId)} ORDER BY p.name, a.name LIMIT 500`)
      .bind(...as.binds).all<NotAssessedAsset>(),
    db.prepare(`SELECT ${FINDING_COLS} ${FINDING_JOINS} WHERE ${fs.sql} AND f.status IN ${OPEN_SQL} LIMIT ${MAX_TECH_ROWS}`)
      .bind(...fs.binds).all<FindingRow>(),
    kind === 'TECHNICAL'
      ? db.prepare(`SELECT ${FINDING_COLS} ${FINDING_JOINS}
                     WHERE ${fs.sql} AND (f.status IN ${OPEN_SQL} OR (f.updated_at >= ? AND f.updated_at <= ?))
                     ORDER BY CASE f.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3 ELSE 4 END,
                              f.last_seen_at DESC
                     LIMIT ${maxRows + 1}`)
          .bind(...fs.binds, period.from, period.to).all<FindingRow>()
      : Promise.resolve({ results: [] as FindingRow[] }),
  ]);

  const withPriority = (r: FindingRow): FindingRow => ({ ...r, priority: reportPriority(org, r, nowIso) });
  const open = openRows.results.map(withPriority);
  const top_risks = [...open].sort((x, y) => (y.priority!.score - x.priority!.score) || x.id.localeCompare(y.id))
    .slice(0, 10).map((r) => clean(r, 300));
  const overdue = open.filter((r) => r.due_at && r.due_at < nowIso)
    .sort((x, y) => (x.due_at! < y.due_at! ? -1 : 1)).slice(0, 50).map((r) => clean(r, 300));
  const truncated = techRows.results.length > maxRows;
  const findings = techRows.results.slice(0, maxRows).map((r) => clean(withPriority(r), 2000));

  const pentest = kind === 'TECHNICAL' ? await gatherPentest(db, org, filters, period, findings, opts.reveal) : undefined;
  const progress = overview.trend.reduce((acc, p) => ({ opened: acc.opened + p.new, resolved: acc.resolved + p.resolved }), { opened: 0, resolved: 0 });

  const posture = !filters.project_id && !filters.environment && !filters.severity && !org.projectIds ? await orgPosture(db, org, nowIso) : undefined;
  return {
    posture,
    sensitive: !!opts.reveal,
    secrets: !!opts.secrets,
    kind,
    org: { id: org.orgId, name: orgRow?.name ?? org.orgId },
    filters,
    filter_labels: { project: projRow?.name ?? null },
    exported_at: nowIso,
    period,
    overview,
    sources: overview.sources,
    not_assessed: {
      assets: naAssets.results,
      assets_count: naAssets.results.length,
      sources_never: overview.sources.filter((s) => s.state === 'never'),
    },
    progress,
    top_risks,
    overdue,
    findings,
    findings_truncated: truncated,
    ai_narratives: kind === 'EXECUTIVE' ? await aiNarrativesForReport(db, org, { ...period, project_id: filters.project_id, asset_id: filters.asset_id, run_id: filters.run_id }) : [],
    pentest,
  };
}

const PENTEST_EVIDENCE_FINDINGS = 300;
async function gatherPentest(db: D1Database, org: OrgContext, f: ReportFilters, period: { from: string; to: string }, findings: FindingRow[],
  reveal?: (sealed: string) => Promise<string>): Promise<PentestData> {
  const as = assetScope(org, f);
  const [assets, total, runs, orgRow, pending] = await Promise.all([
    db.prepare(`SELECT a.name, a.identifier, a.type, a.environment, a.verification_status, a.scope_status, p.name AS project_name,
                       (SELECT MAX(r.created_at) FROM scan_runs r WHERE r.org_id = a.org_id AND r.asset_id = a.id) AS last_scan_at
                  FROM assets a JOIN projects p ON p.id = a.project_id AND p.org_id = a.org_id
                 WHERE ${as.sql} AND a.scope_status <> 'PENDING_APPROVAL' ORDER BY a.scope_status, p.name, a.name LIMIT 300`).bind(...as.binds).all<PentestScopeAsset>(),
    db.prepare(`SELECT COUNT(*) AS n FROM assets a WHERE ${as.sql} AND a.scope_status = 'IN_SCOPE'`).bind(...as.binds).first<{ n: number }>(),
    db.prepare(`SELECT r.id, a.name AS asset_name, r.profile_id, r.status, r.trigger, r.created_at, r.finished_at, r.summary,
                       (SELECT group_concat(DISTINCT j.engine_id) FROM scan_jobs j WHERE j.run_id = r.id) AS engines
                  FROM scan_runs r JOIN assets a ON a.id = r.asset_id
                 WHERE ${as.sql} ${f.run_id ? 'AND r.id = ?' : ''} AND r.created_at >= ? AND r.created_at <= ? ORDER BY r.created_at DESC LIMIT 1000`)
      .bind(...as.binds, ...(f.run_id ? [f.run_id] : []), period.from, period.to).all<PentestRun>(),
    db.prepare('SELECT settings FROM organizations WHERE id = ?').bind(org.orgId).first<{ settings: string | null }>(),
    db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(a.tags LIKE '%"dead-dns"%'), 0) AS dead FROM assets a WHERE ${as.sql} AND a.scope_status = 'PENDING_APPROVAL'`).bind(...as.binds).first<{ total: number; dead: number }>(),
  ]);
  if (f.run_id && runs.results[0]) {
    runs.results[0].jobs = (await db.prepare('SELECT engine_id, status, error FROM scan_jobs WHERE run_id = ? AND org_id = ? ORDER BY engine_id')
      .bind(f.run_id, org.orgId).all<{ engine_id: string; status: string; error: string | null }>()).results
      .map(j => ({ ...j, error: redact(j.error, 250) }));
  }
  const used = new Set<string>();
  for (const r of runs.results) for (const e of (r.engines ?? '').split(',')) if (e) used.add(e);
  for (const x of findings) if (x.engine_id) used.add(x.engine_id);
  const ids = [...used].slice(0, 90);
  const engines = ids.length
    ? (await db.prepare(`SELECT id, name, category, tier, execution, current_version FROM engine_registry WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY execution, tier, id`)
      .bind(...ids).all<PentestEngine>()).results
    : [];
  // Latest two evidence rows per finding (first N findings only; evidence is stored redacted).
  const fids = findings.slice(0, PENTEST_EVIDENCE_FINDINGS).map((x) => x.id);
  const byId = new Map<string, FindingRow['evidence_items']>();
  for (let i = 0; i < fids.length; i += 90) {
    const part = fids.slice(i, i + 90);
    const rows = (await db.prepare(`SELECT finding_id, kind, data, data_full, observed_at FROM finding_evidence WHERE org_id = ? ${f.run_id ? 'AND scan_run_id = ?' : ''} AND finding_id IN (${part.map(() => '?').join(',')})
                                     ORDER BY observed_at DESC`).bind(org.orgId, ...(f.run_id ? [f.run_id] : []), ...part).all<{ finding_id: string; kind: string; data: string; data_full: string | null; observed_at: string }>()).results;
    for (const r of rows) {
      const list = byId.get(r.finding_id) ?? [];
      if (list.length < 2) {
        const full = reveal && r.data_full ? await reveal(r.data_full).catch(() => null) : null;
        list.push({ kind: r.kind, data: full !== null ? full.slice(0, 1500) : redact(r.data, 1500) ?? '', observed_at: r.observed_at });
      }
      byId.set(r.finding_id, list);
    }
  }
  for (const x of findings) x.evidence_items = byId.get(x.id) ?? [];
  const settings = parseJson<{ default_due_days?: Record<string, number | null> }>(orgRow?.settings ?? null, {});
  const due_days: Record<string, number | null> = { ...DEFAULT_DUE_DAYS, ...(settings.default_due_days ?? {}) };
  return { assets: assets.results, assets_total: total?.n ?? 0, runs: runs.results, engines, due_days, pending: pending ?? undefined };
}

/* ---------------- Vietnamese labels (shared by PDF + CSV) ---------------- */

export const VI = {
  severity: { CRITICAL: 'Nghiêm trọng', HIGH: 'Cao', MEDIUM: 'Trung bình', LOW: 'Thấp', INFO: 'Thông tin' } as Record<string, string>,
  status: {
    NEW: 'Mới', CONFIRMED: 'Đã xác nhận', IN_PROGRESS: 'Đang xử lý', PENDING_VERIFICATION: 'Chờ xác minh',
    RESOLVED: 'Đã khắc phục', FALSE_POSITIVE: 'Dương tính giả', RISK_ACCEPTED: 'Chấp nhận rủi ro',
  } as Record<string, string>,
  sourceState: { never: 'Chưa từng gửi dữ liệu', fresh: 'Cập nhật', stale: 'Quá hạn cập nhật', error: 'Lỗi' } as Record<string, string>,
  environment: { production: 'Production', staging: 'Staging', development: 'Development', other: 'Khác' } as Record<string, string>,
  assetType: {
    WEB: 'Web', API: 'API', MOBILE_APP: 'Ứng dụng di động', REPOSITORY: 'Kho mã nguồn', CONTAINER: 'Container', SERVER: 'Máy chủ', DOMAIN: 'Tên miền', SUBDOMAIN: 'Tên miền con',
  } as Record<string, string>,
  kind: { EXECUTIVE: 'Báo cáo điều hành', TECHNICAL: 'Báo cáo kỹ thuật' } as Record<string, string>,
};

export const fmtTime = (iso: string | null | undefined): string =>
  iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '—';
export const fmtDay = (iso: string | null | undefined): string => (iso ? iso.slice(0, 10) : '—');

export function filterSummary(d: ReportData): string {
  const parts = [
    `Kỳ: ${fmtDay(d.period.from)} – ${fmtDay(d.period.to)}`,
    `Dự án: ${d.filter_labels.project ?? 'Tất cả'}`,
    `Môi trường: ${d.filters.environment ? VI.environment[d.filters.environment] : 'Tất cả'}`,
    `Mức độ: ${d.filters.severity?.length ? d.filters.severity.map((s) => VI.severity[s]).join(', ') : 'Tất cả'}`,
  ];
  if (d.filters.asset_id) parts.push(`Asset: ${d.filters.asset_id}`);
  if (d.filters.run_id) parts.push(`Scan: ${d.filters.run_id}`);
  return parts.join(' · ');
}

/* ---------------- CSV (UTF-8 BOM, RFC 4180, formula-injection guard) ---------------- */

export function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(rows: unknown[][]): Uint8Array {
  const body = rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return new TextEncoder().encode('\uFEFF' + body);
}

export const TECHNICAL_CSV_COLUMNS = [
  'finding_id', 'title', 'severity', 'status', 'asset', 'project', 'environment', 'location', 'cve', 'kev',
  'assignee', 'due', 'first_seen', 'last_seen', 'recommendation', 'evidence_redacted',
];

export function buildCsv(d: ReportData): Uint8Array {
  if (d.kind === 'TECHNICAL') {
    // Context block first (org, filters, export time, freshness, not-assessed scope), then a blank
    // row and the findings table, so the file stands on its own when forwarded.
    const ctx: unknown[][] = [
      ['# Doanh nghiệp', d.org.name],
      ['# Báo cáo', VI.kind[d.kind]],
      ['# Thời điểm xuất', d.exported_at],
      ['# Bộ lọc', filterSummary(d)],
      ...d.sources.map((s) => ['# Nguồn dữ liệu', s.name, s.state, `last_success=${s.last_success_at ?? 'never'}`, `last_error=${s.last_error_at ?? '-'}`]),
      ['# Chưa đánh giá — tài sản chưa có dữ liệu', String(d.not_assessed.assets_count), ...d.not_assessed.assets.slice(0, 50).map((a) => a.identifier)],
      ['# Chưa đánh giá — nguồn chưa từng gửi', String(d.not_assessed.sources_never.length), ...d.not_assessed.sources_never.map((s) => s.name)],
      ...(d.findings_truncated ? [['# Ghi chú', `Chỉ gồm ${d.findings.length} phát hiện đầu tiên theo bộ lọc`]] : []),
      [],
    ];
    return csv([
      ...ctx,
      TECHNICAL_CSV_COLUMNS,
      ...d.findings.map((f) => [
        f.id, f.title, f.severity, f.status, `${f.asset_name} (${f.asset_identifier})`, f.project_name, f.environment,
        f.location ?? '', f.cve ?? '', f.kev ? 'yes' : 'no', f.assignee_name ?? '', f.due_at ?? '',
        f.first_seen_at, f.last_seen_at, f.recommendation ?? '', f.evidence ?? '',
      ]),
    ]);
  }
  const o = d.overview;
  const openTotal = Object.values(o.findings.open_by_severity).reduce((a, b) => a + b, 0);
  const rows: unknown[][] = [
    ['section', 'item', 'value', 'note'],
    ['meta', 'organization', d.org.name, ''],
    ['meta', 'report', VI.kind[d.kind], d.kind],
    ['meta', 'exported_at', d.exported_at, ''],
    ['meta', 'period_from', d.period.from, ''],
    ['meta', 'period_to', d.period.to, ''],
    ['meta', 'filter_project', d.filter_labels.project ?? 'all', d.filters.project_id ?? ''],
    ['meta', 'filter_environment', d.filters.environment ?? 'all', ''],
    ['meta', 'filter_severity', d.filters.severity?.join('|') || 'all', ''],
    ['summary', 'assets_total', o.assets.total, ''],
    ...Object.entries(o.findings.open_by_severity).map(([k, v]) => ['summary', `open_${k.toLowerCase()}`, v, VI.severity[k]]),
    ['summary', 'open_total', openTotal, ''],
    ['summary', 'overdue', o.findings.overdue, ''],
    ['summary', 'needs_review', o.findings.needs_review, ''],
    ['summary', 'assets_without_data', o.coverage.assets_without_data, ''],
    ['progress', 'opened_in_period', d.progress.opened, ''],
    ['progress', 'resolved_in_period', d.progress.resolved, ''],
    ...o.trend.map((t) => ['trend', t.day, t.new, `resolved=${t.resolved}`]),
    ...d.top_risks.map((f, i) => ['top_risk', `${i + 1}. ${f.title}`, f.severity, `${f.asset_name}; score=${f.priority?.score ?? ''}; ${f.id}`]),
    ...d.overdue.map((f) => ['overdue', f.title, f.due_at ?? '', `${f.asset_name}; ${f.status}; ${f.id}`]),
    ...d.sources.map((s) => ['source_freshness', s.name, s.state, `last_success=${s.last_success_at ?? 'never'}; last_error=${s.last_error_at ?? '-'}`]),
    ...d.not_assessed.assets.map((a) => ['not_assessed_asset', a.name, a.identifier, `${a.project_name}; ${a.environment}`]),
    ...d.not_assessed.sources_never.map((s) => ['not_assessed_source', s.name, s.kind, 'never reported']),
  ];
  return csv(rows);
}
