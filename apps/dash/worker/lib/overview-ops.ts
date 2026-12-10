// GET /overview/ops: what the Overview page tracks besides the findings totals (live state, scans, issues, news).
// Filtered to the member's projects; org-wide parts (live checks, posture history) only for members who see all projects.
import type { Env, OrgContext, Severity } from './types';
import { OPEN_STATUSES } from './types';
import { can, projectFilter } from './rbac';
import { batchResults, batchView, type BatchRow } from './automation';
import { batchTiming } from './batch-timing';
import { groupFindings, type Groupable } from './finding-catalog';
import { infraState } from './telegram/status-card';
import { liveView } from './live';
import { METHOD_VERSION, orgPosture } from './posture';

const OPEN = `(${OPEN_STATUSES.map((s) => `'${s}'`).join(',')})`;
const DAY = 86400_000;
const LEVELS = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;
const zero = () => Object.fromEntries(LEVELS.map((s) => [s, 0])) as Record<Severity, number>;

export async function overviewOps(env: Env, org: OrgContext, days: number, at = new Date()) {
  const db = env.DB;
  const day0 = Math.floor(at.getTime() / DAY) - (days - 1);
  const since = new Date(day0 * DAY).toISOString().slice(0, 10);
  const today = at.toISOString().slice(0, 10);
  const pf = projectFilter(org, 'f.project_id');
  const pr = projectFilter(org, 'r.project_id');
  const scan = can(org, 'scan.read');
  const whole = org.projectIds === null;

  const [open, sevDays, closed, snaps, live, news, infra, runRows, jobs, batch, auto, used] = await Promise.all([
    db.prepare(`SELECT f.title, f.severity, f.status, f.rule_id, f.cvss, f.location, f.created_at, f.asset_id, a.name AS asset_name, a.identifier AS asset_identifier
        FROM findings f JOIN assets a ON a.id = f.asset_id WHERE f.org_id = ? AND ${pf.sql} AND f.status IN ${OPEN} AND a.archived_at IS NULL LIMIT 3000`)
      .bind(org.orgId, ...pf.binds).all<Groupable & { created_at: string; asset_id: string }>(),
    db.prepare(`SELECT substr(f.created_at,1,10) AS day, f.severity, COUNT(*) AS n FROM findings f WHERE f.org_id = ? AND ${pf.sql} AND f.created_at >= ? GROUP BY day, f.severity`)
      .bind(org.orgId, ...pf.binds, since).all<{ day: string; severity: Severity; n: number }>(),
    db.prepare(`SELECT COUNT(*) AS n, AVG(julianday(f.updated_at) - julianday(f.created_at)) AS days FROM findings f WHERE f.org_id = ? AND ${pf.sql} AND f.status = 'RESOLVED' AND f.updated_at >= ?`)
      .bind(org.orgId, ...pf.binds, since).first<{ n: number; days: number | null }>(),
    // Days scored by another method are not comparable, and today is the live score, the same one the index card shows.
    whole ? db.prepare('SELECT day, aggregate, coverage, method_version FROM posture_snapshots WHERE org_id = ? AND day >= ? AND day < ? AND method_version = ? ORDER BY day').bind(org.orgId, since, today, METHOD_VERSION)
      .all<{ day: string; aggregate: number | null; coverage: number | null; method_version: string }>().then(async (x) => {
        const p = await orgPosture(db, org, at.toISOString());
        return [...x.results, { day: today, aggregate: p.aggregate, coverage: p.coverage, method_version: METHOD_VERSION }];
      }) : [],
    whole ? liveView(db, org.orgId, at) : [],
    db.prepare('SELECT url, source, title, summary, published_at FROM intel_news ORDER BY published_at DESC LIMIT 10').all<{ url: string; source: string; title: string; summary: string | null; published_at: string }>().then((x) => x.results),
    infraState(env),
    scan ? db.prepare(`SELECT substr(r.created_at,1,10) AS day, r.status, COUNT(*) AS n FROM scan_runs r WHERE r.org_id = ? AND ${pr.sql} AND r.created_at >= ? GROUP BY day, r.status`)
      .bind(org.orgId, ...pr.binds, since).all<{ day: string; status: string; n: number }>().then((x) => x.results) : [],
    scan ? db.prepare(`SELECT j.engine_id, SUM(CASE WHEN j.status = 'SUCCEEDED' THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN j.status IN ('FAILED','DEAD') THEN 1 ELSE 0 END) AS failed,
          MAX(CASE WHEN j.status = 'SUCCEEDED' THEN j.finished_at END) AS last_at,
          AVG(CASE WHEN j.status = 'SUCCEEDED' THEN (julianday(j.finished_at) - julianday(COALESCE(j.started_at, j.created_at))) * 86400 END) AS avg_s
        FROM scan_jobs j JOIN scan_runs r ON r.id = j.run_id WHERE j.org_id = ? AND ${pr.sql} AND j.created_at >= ? GROUP BY j.engine_id ORDER BY j.engine_id`)
      .bind(org.orgId, ...pr.binds, since).all<{ engine_id: string; ok: number; failed: number; last_at: string | null; avg_s: number | null }>().then((x) => x.results) : [],
    scan ? db.prepare('SELECT * FROM scan_batches WHERE org_id = ? ORDER BY created_at DESC LIMIT 1').bind(org.orgId).first<BatchRow>() : null,
    scan ? db.prepare('SELECT scan_enabled, next_scan_at, deep_enabled, deep_next_at FROM org_automation WHERE org_id = ?').bind(org.orgId)
      .first<{ scan_enabled: number; next_scan_at: string | null; deep_enabled: number; deep_next_at: string | null }>() : null,
    db.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ? AND created_at >= ?').bind(org.orgId, `${today}T00:00:00.000Z`).first<{ n: number }>(),
  ]);

  // Distinct issues, the same way the PDF counts them.
  const issues = groupFindings(open.results);
  const bySev = zero();
  for (const x of issues) bySev[x.severity]++;
  const assets = new Map<string, { asset_id: string; name: string; counts: Record<Severity, number> }>();
  const seen = new Set<string>();
  for (const f of open.results) {
    const one = groupFindings([f])[0];
    if (!one) continue;
    const key = `${f.asset_id}|${one.issue?.key ?? `${f.rule_id}|${f.title}`}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const a = assets.get(f.asset_id) ?? { asset_id: f.asset_id, name: f.asset_name, counts: zero() };
    a.counts[one.severity]++;
    assets.set(f.asset_id, a);
  }
  const weight = (c: Record<Severity, number>) => c.CRITICAL * 1e6 + c.HIGH * 1e4 + c.MEDIUM * 100 + c.LOW;
  const age = [0, 0, 0, 0];
  for (const f of open.results) {
    if (f.severity === 'INFO') continue;
    const d = (at.getTime() - Date.parse(f.created_at)) / DAY;
    age[d < 7 ? 0 : d < 30 ? 1 : d < 90 ? 2 : 3]++;
  }
  const list = Array.from({ length: days }, (_, i) => new Date((day0 + i) * DAY).toISOString().slice(0, 10));
  const newBySev = list.map((day) => ({ day, ...zero() }));
  for (const x of sevDays.results) { const i = list.indexOf(x.day); if (i >= 0) newBySev[i][x.severity] = x.n; }
  const scans = list.map((day) => ({ day, ok: 0, partial: 0, failed: 0 }));
  for (const x of runRows) {
    const i = list.indexOf(x.day);
    if (i < 0) continue;
    if (x.status === 'SUCCEEDED') scans[i].ok += x.n; else if (x.status === 'PARTIAL') scans[i].partial += x.n; else if (x.status === 'FAILED') scans[i].failed += x.n;
  }
  return {
    at: at.toISOString(), days,
    live,
    system: { bot: infra.host, scanner: infra.runner, scanner_at: infra.runnerAt },
    issues: { total: issues.length, raw: open.results.length, by_severity: bySev,
      top: issues.filter((x) => x.severity !== 'INFO').slice(0, 8).map((x) => ({ title: x.title, severity: x.severity, cvss: x.cvss, count: x.count, assets: x.affected.map((a) => a.asset).slice(0, 6) })) },
    top_assets: [...assets.values()].filter((a) => weight(a.counts) > 0).sort((x, y) => weight(y.counts) - weight(x.counts)).slice(0, 8),
    age, closed: { n: closed?.n ?? 0, avg_days: closed?.days === null || closed?.days === undefined ? null : Math.round(closed.days * 10) / 10 },
    new_by_severity: newBySev,
    posture: snaps,
    scans, engines: jobs.map((j) => ({ ...j, avg_s: j.avg_s === null ? null : Math.round(j.avg_s) })),
    batch: batch && scan ? { ...batchView(batch), items: undefined, timing: await batchTiming(db, batch, at.getTime()), results: (await batchResults(db, batch)).runs } : null,
    next: auto ? { quick: auto.scan_enabled ? auto.next_scan_at : null, deep: auto.deep_enabled ? auto.deep_next_at : null } : null,
    quota: { used: used?.n ?? 0, limit: org.limits.max_scans_per_day },
    news,
  };
}
