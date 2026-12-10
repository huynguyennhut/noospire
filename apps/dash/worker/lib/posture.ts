// NoosPire Security Posture Index v1 (owner: intel agent). Implements docs/product/POSTURE_INDEX.md.
// "Chỉ số phản ánh những gì NoosPire đã kiểm tra, không chứng minh hạ tầng an toàn tuyệt đối." — the index is
// NOT proof of security. Every constant below is documented in POSTURE_INDEX.md § "v1 implementation".
//
// computePosture() is a pure, deterministic function of its input (findings, runs, imports, assets, "now");
// loadPostureInput() reads that input for one org (optionally one asset / the member's projects).
import type { OrgContext } from './types';
import { projectFilter } from './rbac';
import { id as newId, now, parseJson } from './util';

export const METHOD_VERSION = 'v1.1';
export const LABEL = {
  vi: 'Chỉ số phản ánh những gì NoosPire đã kiểm tra, không chứng minh hạ tầng an toàn tuyệt đối (không phải bằng chứng an toàn).',
  en: 'This index reflects only what NoosPire assessed. It is not proof that your infrastructure is secure.',
};

export type Category = 'EMAIL' | 'WEB_CONFIG' | 'TLS' | 'DNS' | 'EXPOSURE' | 'WEB_APP' | 'API' | 'SUPPLY_CHAIN';
export const CATEGORIES: Category[] = ['EMAIL', 'WEB_CONFIG', 'TLS', 'DNS', 'EXPOSURE', 'WEB_APP', 'API', 'SUPPLY_CHAIN'];
/** § 2 default weights (platform-wide, not org-configurable). */
export const WEIGHTS: Record<Category, number> = { EMAIL: 15, WEB_CONFIG: 20, TLS: 15, DNS: 10, EXPOSURE: 15, WEB_APP: 15, API: 5, SUPPLY_CHAIN: 5 };
/** § 3 penalty factors. */
export const SEVERITY_S: Record<string, number> = { CRITICAL: 40, HIGH: 20, MEDIUM: 8, LOW: 2, INFO: 0 };
export const CONFIDENCE_C: Record<string, number> = { CONFIRMED: 1.0, HIGH: 0.9, MEDIUM: 0.6, LOW: 0.3 };
export const CONFIDENCE_MISSING = 0.6;
export const EXPOSURE_E: Record<string, number> = { INTERNET: 1.0, PARTNER: 0.8, UNKNOWN: 0.9, INTERNAL: 0.6 };
export const KEV_K = 1.5;
export const DIMINISH = 0.5;        // p1 + 0.5·p2 + 0.25·p3 + …
export const GATE_CAP = 40;         // open CRITICAL with confidence ≥ HIGH caps the category at 40
export const GATE_AGG_MARGIN = 30;  // aggregate ≤ lowest gated category + 30
export const MIN_CATEGORY_COVERAGE = 0.5;
export const MIN_AGGREGATE_WEIGHT = 0.6;
/** § 4 freshness windows (days). */
export const FRESH_DAYS: Record<Category, number> = { EMAIL: 30, WEB_CONFIG: 14, TLS: 30, DNS: 14, EXPOSURE: 14, WEB_APP: 14, API: 14, SUPPLY_CHAIN: 30 };
/** Engines whose SUCCEEDED run counts as assessing a category (SUPPLY_CHAIN: a successful import from a healthy source). */
export const CATEGORY_ENGINES: Record<Category, string[]> = {
  EMAIL: ['email_security'], WEB_CONFIG: ['http_config', 'zap_baseline'], TLS: ['tls_scan'], DNS: ['dns_hygiene'],
  EXPOSURE: ['ct_discovery', 'leaked_infra'], WEB_APP: ['zap_baseline', 'nuclei_safe'], API: ['zap_baseline', 'nuclei_safe'], SUPPLY_CHAIN: [],
};
/** Asset types a category applies to. Categories with no applicable asset are excluded and weights renormalised. */
export const APPLICABLE: Record<Category, string[]> = {
  EMAIL: ['DOMAIN'], WEB_CONFIG: ['WEB', 'API', 'DOMAIN', 'SUBDOMAIN'], TLS: ['WEB', 'API', 'DOMAIN', 'SUBDOMAIN'], DNS: ['DOMAIN', 'SUBDOMAIN', 'WEB', 'API'],
  EXPOSURE: ['DOMAIN'], WEB_APP: ['WEB', 'DOMAIN', 'SUBDOMAIN'], API: ['API'], SUPPLY_CHAIN: ['REPOSITORY', 'CONTAINER'],
};
const ENGINE_CATEGORY: Record<string, Category | null> = {
  http_config: 'WEB_CONFIG', email_security: 'EMAIL', dns_hygiene: 'DNS', tls_scan: 'TLS', ct_discovery: 'EXPOSURE', leaked_infra: 'EXPOSURE',
  zap_baseline: 'WEB_APP', nuclei_safe: 'WEB_APP', intel_match: 'WEB_APP', uptime: null,
};
const FINDING_CATEGORY: Record<string, Category> = { EMAIL: 'EMAIL', NETWORK: 'DNS', API: 'API', SUPPLY_CHAIN: 'SUPPLY_CHAIN', DISCOVERY: 'EXPOSURE', WEB: 'WEB_APP', INTEL: 'WEB_APP', CLOUD: 'EXPOSURE' };
const OPEN = new Set(['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION']);
const NO_OWNERSHIP_TYPES = new Set(['REPOSITORY', 'CONTAINER']); // not network-scanned; ownership proof not applicable
export const BANDS = [
  { min: 90, key: 'no_significant', vi: 'Không thấy vấn đề đáng kể trong phạm vi đã kiểm tra', en: 'No significant issues found in what was checked' },
  { min: 70, key: 'reasonable', vi: 'Tạm ổn với những gì đã kiểm tra', en: 'Reasonable for what was checked' },
  { min: 40, key: 'needs_work', vi: 'Cần cải thiện', en: 'Needs work' },
  { min: 0, key: 'urgent', vi: 'Cần xử lý gấp', en: 'Needs urgent attention' },
];

export interface PAsset { id: string; name: string; type: string; identifier?: string; exposure: string; verification_status: string; scope_status: string }
export interface PFinding {
  id: string; asset_id: string; title: string; severity: string; confidence: string | null; status: string; kev: number; engine_id: string | null;
  category: string | null; verification_status: string; updated_at: string; source_health: string | null; source_kind: string | null;
}
export interface PRun { asset_id: string; engine_id: string; finished_at: string; run_id: string }
export interface PImport { asset_id: string; finished_at: string; import_id: string }
export interface PostureInput { assets: PAsset[]; findings: PFinding[]; runs: PRun[]; imports: PImport[] }

export function categoryOf(f: Pick<PFinding, 'engine_id' | 'category'>, assetType: string): Category | null {
  if (f.engine_id) {
    // v1.1: what the web engines find on an API belongs to the API category.
    if (assetType === 'API' && ENGINE_CATEGORY[f.engine_id] === 'WEB_APP') return 'API';
    if (f.engine_id in ENGINE_CATEGORY) return ENGINE_CATEGORY[f.engine_id];
    return f.category ? FINDING_CATEGORY[f.category.toUpperCase()] ?? null : null;
  }
  // Imported (CI/CD, SARIF, JSON, manual): supply chain for code/containers, otherwise web application.
  return NO_OWNERSHIP_TYPES.has(assetType) ? 'SUPPLY_CHAIN' : 'WEB_APP';
}

export function penaltyOf(f: Pick<PFinding, 'severity' | 'confidence' | 'kev'>, exposure: string): number {
  const s = SEVERITY_S[f.severity] ?? 0;
  const c = f.confidence ? CONFIDENCE_C[f.confidence] ?? CONFIDENCE_MISSING : CONFIDENCE_MISSING;
  const e = EXPOSURE_E[exposure] ?? EXPOSURE_E.UNKNOWN;
  return s * c * e * (f.kev ? KEV_K : 1);
}

/** Diminishing returns: sorted descending (ties by id), p1 + ½p2 + ¼p3 …, capped at 100. */
export function diminish(penalties: number[]): number {
  const sorted = [...penalties].sort((a, b) => b - a);
  let tot = 0;
  for (let i = 0; i < sorted.length && i < 60; i++) tot += sorted[i] * Math.pow(DIMINISH, i);
  return Math.min(100, tot);
}

const r1 = (x: number) => Math.round(x * 10) / 10;
export const bandOf = (score: number) => BANDS.find((b) => score >= b.min)!;
const daysBefore = (iso: string, d: number) => new Date(new Date(iso).getTime() - d * 86400_000).toISOString();

export function isApplicableAsset(a: PAsset): boolean {
  if (a.scope_status !== 'IN_SCOPE') return false;
  return NO_OWNERSHIP_TYPES.has(a.type) || a.verification_status === 'VERIFIED' || a.verification_status === 'INHERITED';
}

export interface CategoryResult {
  key: Category; weight: number; status: 'ASSESSED' | 'NOT_ASSESSED' | 'NOT_APPLICABLE'; score: number | null; coverage: number | null;
  applicable_assets: number; assessed_assets: number; gated: boolean; open_findings: number; accepted_risk: number; awaiting_verification: number;
  top: { finding_id: string; title: string; severity: string; penalty: number; kev: boolean; asset_id: string }[];
  finding_ids: string[]; run_ids: string[]; missing: { asset_id: string; asset_name: string; engines: string[] }[];
}
export interface NextAction { kind: 'fix_critical' | 'patch_kev' | 'fix' | 'run_scan' | 'verify_ownership'; finding_id?: string; title?: string; asset_id?: string; category?: Category; engines?: string[]; count?: number }
export interface PostureResult {
  method_version: string; computed_at: string; label: typeof LABEL; aggregate: number | null; band: string | null; insufficient: boolean;
  coverage: number; weights: Record<Category, number>; categories: CategoryResult[]; excluded_assets: { unverified: number; out_of_scope: number };
  next_actions: NextAction[];
}

const hostKey = (a: PAsset) => (a.identifier && !NO_OWNERSHIP_TYPES.has(a.type) ? a.identifier.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/:?#]/)[0] : a.id);

export function computePosture(input: PostureInput, nowIso: string): PostureResult {
  const assets = [...input.assets].sort((a, b) => a.id.localeCompare(b.id));
  const applicable = assets.filter(isApplicableAsset);
  const byId = new Map(applicable.map((a) => [a.id, a]));
  const excluded = {
    unverified: assets.filter((a) => a.scope_status === 'IN_SCOPE' && !isApplicableAsset(a)).length,
    out_of_scope: assets.filter((a) => a.scope_status !== 'IN_SCOPE').length,
  };
  // v1.1: an asset is assessed when its own host was, also through another in-scope asset on that host (empire.example as
  // DOMAIN and https://empire.example as WEB are one machine).
  const sameHost = new Map<string, Set<string>>();
  for (const a of applicable) { const k = hostKey(a); sameHost.set(k, (sameHost.get(k) ?? new Set()).add(a.id)); }
  const findings = input.findings.filter((f) => byId.has(f.asset_id)).sort((a, b) => a.id.localeCompare(b.id));
  const cats: CategoryResult[] = [];
  for (const key of CATEGORIES) {
    const app = applicable.filter((a) => APPLICABLE[key].includes(a.type));
    const base: CategoryResult = { key, weight: WEIGHTS[key], status: 'NOT_APPLICABLE', score: null, coverage: null, applicable_assets: app.length, assessed_assets: 0,
      gated: false, open_findings: 0, accepted_risk: 0, awaiting_verification: 0, top: [], finding_ids: [], run_ids: [], missing: [] };
    if (!app.length) { cats.push(base); continue; }
    const cut = daysBefore(nowIso, FRESH_DAYS[key]);
    const runIds = new Set<string>();
    const assessed = new Set<string>();
    for (const a of app) {
      const runs = input.runs.filter((r) => sameHost.get(hostKey(a))!.has(r.asset_id) && CATEGORY_ENGINES[key].includes(r.engine_id) && r.finished_at >= cut);
      const imps = key === 'SUPPLY_CHAIN' ? input.imports.filter((i) => i.asset_id === a.id && i.finished_at >= cut) : [];
      if (runs.length || imps.length) { assessed.add(a.id); runs.forEach((r) => runIds.add(r.run_id)); imps.forEach((i) => runIds.add(i.import_id)); }
      else base.missing.push({ asset_id: a.id, asset_name: a.name, engines: CATEGORY_ENGINES[key] });
    }
    const appIds = new Set(app.map((a) => a.id));
    const inCat = findings.filter((f) => appIds.has(f.asset_id) && categoryOf(f, byId.get(f.asset_id)!.type) === key);
    // Imported findings count only when their source is healthy (§ 7).
    const counted = inCat.filter((f) => OPEN.has(f.status) && (f.engine_id || (f.source_health !== 'ERROR' && f.source_health !== 'LATE')));
    const pens = counted.map((f) => ({ f, p: penaltyOf(f, byId.get(f.asset_id)!.exposure) })).sort((a, b) => b.p - a.p || a.f.id.localeCompare(b.f.id));
    let score = 100 - diminish(pens.map((x) => x.p));
    const gated = counted.some((f) => f.severity === 'CRITICAL' && (f.confidence === 'HIGH' || f.confidence === 'CONFIRMED'));
    if (gated) score = Math.min(score, GATE_CAP);
    const coverage = assessed.size / app.length;
    cats.push({
      ...base, status: coverage >= MIN_CATEGORY_COVERAGE ? 'ASSESSED' : 'NOT_ASSESSED', score: coverage >= MIN_CATEGORY_COVERAGE ? r1(score) : null,
      coverage: r1(coverage * 100) / 100, assessed_assets: assessed.size, gated, open_findings: counted.length,
      accepted_risk: inCat.filter((f) => f.status === 'RISK_ACCEPTED').length,
      awaiting_verification: inCat.filter((f) => f.status === 'RESOLVED' && f.engine_id && f.engine_id !== 'intel_match' && f.verification_status !== 'VERIFIED_FIXED' && f.updated_at >= cut).length,
      top: pens.filter((x) => x.p > 0).slice(0, 5).map((x) => ({ finding_id: x.f.id, title: x.f.title, severity: x.f.severity, penalty: r1(x.p), kev: !!x.f.kev, asset_id: x.f.asset_id })),
      finding_ids: pens.map((x) => x.f.id).slice(0, 200), run_ids: [...runIds].sort().slice(0, 50),
    });
  }
  const applicableW = cats.filter((c) => c.status !== 'NOT_APPLICABLE').reduce((s, c) => s + c.weight, 0);
  const assessedCats = cats.filter((c) => c.status === 'ASSESSED');
  const assessedW = assessedCats.reduce((s, c) => s + c.weight, 0);
  const coverage = applicableW ? assessedW / applicableW : 0;
  let aggregate: number | null = null;
  if (applicableW && coverage >= MIN_AGGREGATE_WEIGHT) {
    let idx = assessedCats.reduce((s, c) => s + c.weight * (c.score ?? 0), 0) / assessedW;
    const gatedScores = assessedCats.filter((c) => c.gated).map((c) => c.score ?? 0);
    if (gatedScores.length) idx = Math.min(idx, Math.min(...gatedScores) + GATE_AGG_MARGIN);
    aggregate = r1(idx);
  }
  return {
    method_version: METHOD_VERSION, computed_at: nowIso, label: LABEL, aggregate, band: aggregate === null ? null : bandOf(aggregate).key,
    insufficient: aggregate === null, coverage: r1(coverage * 100) / 100, weights: WEIGHTS, categories: cats, excluded_assets: excluded,
    next_actions: nextActions(cats, findings, excluded),
  };
}

function nextActions(cats: CategoryResult[], findings: PFinding[], excluded: { unverified: number }): NextAction[] {
  const out: NextAction[] = [];
  const seen = new Set<string>();
  const push = (a: NextAction) => { const k = `${a.kind}:${a.finding_id ?? a.category ?? ''}`; if (!seen.has(k) && out.length < 6) { seen.add(k); out.push(a); } };
  for (const c of cats) if (c.gated) { const t = c.top.find((x) => x.severity === 'CRITICAL'); if (t) push({ kind: 'fix_critical', finding_id: t.finding_id, title: t.title, asset_id: t.asset_id, category: c.key }); }
  for (const f of findings.filter((x) => OPEN.has(x.status) && x.kev).slice(0, 3)) push({ kind: 'patch_kev', finding_id: f.id, title: f.title, asset_id: f.asset_id });
  const tops = cats.flatMap((c) => c.top.map((t) => ({ ...t, category: c.key }))).sort((a, b) => b.penalty - a.penalty || a.finding_id.localeCompare(b.finding_id));
  for (const t of tops.filter((x) => x.severity === 'HIGH' || x.severity === 'CRITICAL').slice(0, 3)) push({ kind: 'fix', finding_id: t.finding_id, title: t.title, asset_id: t.asset_id, category: t.category });
  for (const c of cats) if (c.status === 'NOT_ASSESSED' || (c.status === 'ASSESSED' && c.missing.length)) push({ kind: 'run_scan', category: c.key, engines: CATEGORY_ENGINES[c.key], count: c.missing.length });
  if (excluded.unverified) push({ kind: 'verify_ownership', count: excluded.unverified });
  return out;
}

/* ---------------- loading ---------------- */
export async function loadPostureInput(db: D1Database, org: Pick<OrgContext, 'orgId' | 'projectIds'>, o: { assetId?: string; nowIso?: string } = {}): Promise<PostureInput> {
  const nowIso = o.nowIso ?? now();
  const cut = daysBefore(nowIso, 30);
  const pf = projectFilter(org as OrgContext, 'project_id');
  const pfF = projectFilter(org as OrgContext, 'f.project_id');
  const pfR = projectFilter(org as OrgContext, 'r.project_id');
  const a1 = o.assetId ? ' AND id = ?' : '';
  const assets = (await db.prepare(`SELECT id, name, type, identifier, exposure, verification_status, scope_status FROM assets WHERE org_id = ? AND archived_at IS NULL AND ${pf.sql}${a1} LIMIT 5000`)
    .bind(org.orgId, ...pf.binds, ...(o.assetId ? [o.assetId] : [])).all<PAsset>()).results;
  const fa = o.assetId ? ' AND f.asset_id = ?' : '';
  const findings = (await db.prepare(
    `SELECT f.id, f.asset_id, f.title, f.severity, f.confidence, f.status, f.kev, f.engine_id, f.category, f.verification_status, f.updated_at,
            s.health AS source_health, s.kind AS source_kind
       FROM findings f LEFT JOIN sources s ON s.id = f.source_id AND s.org_id = f.org_id
      WHERE f.org_id = ? AND ${pfF.sql}${fa}
        AND (f.status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION','RISK_ACCEPTED') OR (f.status = 'RESOLVED' AND f.updated_at >= ?))
      LIMIT 20000`,
  ).bind(org.orgId, ...pfF.binds, ...(o.assetId ? [o.assetId] : []), cut).all<PFinding>()).results;
  const ra = o.assetId ? ' AND r.asset_id = ?' : '';
  const runs = (await db.prepare(
    `SELECT r.asset_id, j.engine_id, MAX(j.finished_at) AS finished_at, r.id AS run_id FROM scan_jobs j JOIN scan_runs r ON r.id = j.run_id AND r.org_id = j.org_id
      WHERE j.org_id = ? AND j.status = 'SUCCEEDED' AND j.finished_at >= ? AND ${pfR.sql}${ra} GROUP BY r.asset_id, j.engine_id`,
  ).bind(org.orgId, cut, ...pfR.binds, ...(o.assetId ? [o.assetId] : [])).all<PRun>()).results;
  const impRows = (await db.prepare(
    `SELECT i.id, i.asset_ids, i.finished_at FROM imports i JOIN sources s ON s.id = i.source_id AND s.org_id = i.org_id
      WHERE i.org_id = ? AND i.status = 'SUCCEEDED' AND i.finished_at >= ? AND s.kind IN ('SARIF','JSON','MANUAL') AND s.health NOT IN ('ERROR','LATE')
      ORDER BY i.finished_at DESC LIMIT 2000`,
  ).bind(org.orgId, cut).all<{ id: string; asset_ids: string; finished_at: string }>()).results;
  const assetIds = new Set(assets.map((a) => a.id));
  const imports: PImport[] = [];
  for (const i of impRows) for (const aid of parseJson<string[]>(i.asset_ids, [])) if (assetIds.has(aid)) imports.push({ asset_id: aid, finished_at: i.finished_at, import_id: i.id });
  return { assets, findings, runs, imports };
}

export async function orgPosture(db: D1Database, org: Pick<OrgContext, 'orgId' | 'projectIds'>, nowIso = now()): Promise<PostureResult> {
  return computePosture(await loadPostureInput(db, org, { nowIso }), nowIso);
}

export async function assetPosture(db: D1Database, org: Pick<OrgContext, 'orgId' | 'projectIds'>, assetId: string, nowIso = now()) {
  const input = await loadPostureInput(db, org, { assetId, nowIso });
  const a = input.assets[0];
  const res = computePosture(input, nowIso);
  return { asset_id: assetId, applicable: !!a && isApplicableAsset(a), reason: !a ? 'not_found' : a.scope_status !== 'IN_SCOPE' ? 'out_of_scope' : !isApplicableAsset(a) ? 'unverified' : null, ...res };
}

/** Cron: one immutable snapshot per ACTIVE org per UTC day (org-wide, all projects). */
export async function snapshotPostures(db: D1Database, nowIso = now(), limit = 50, onlyOrg?: string): Promise<number> {
  const day = nowIso.slice(0, 10);
  const orgs = (await db.prepare(`SELECT o.id FROM organizations o WHERE o.status = 'ACTIVE' ${onlyOrg ? 'AND o.id = ?' : ''}
                                   AND NOT EXISTS (SELECT 1 FROM posture_snapshots p WHERE p.org_id = o.id AND p.day = ?) ORDER BY o.id LIMIT ?`)
    .bind(...(onlyOrg ? [onlyOrg] : []), day, limit).all<{ id: string }>()).results;
  let n = 0;
  for (const o of orgs) {
    const input = await loadPostureInput(db, { orgId: o.id, projectIds: null }, { nowIso });
    const res = computePosture(input, nowIso);
    const perAsset: Record<string, number | null> = {};
    for (const a of input.assets.filter(isApplicableAsset).slice(0, 500)) {
      perAsset[a.id] = computePosture({ assets: [a], findings: input.findings.filter((f) => f.asset_id === a.id), runs: input.runs.filter((r) => r.asset_id === a.id),
        imports: input.imports.filter((i) => i.asset_id === a.id) }, nowIso).aggregate;
    }
    const body = { weights: res.weights, categories: Object.fromEntries(res.categories.map((c) => [c.key, { status: c.status, score: c.score, coverage: c.coverage,
      gated: c.gated, finding_ids: c.finding_ids, run_ids: c.run_ids }])), assets: perAsset, excluded_assets: res.excluded_assets };
    const r = await db.prepare(`INSERT OR IGNORE INTO posture_snapshots (id, org_id, day, method_version, aggregate, band, coverage, body, computed_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(newId('pst'), o.id, day, METHOD_VERSION, res.aggregate, res.band, res.coverage, JSON.stringify(body).slice(0, 200_000), nowIso).run();
    if (r.meta.changes) n++;
  }
  return n;
}
