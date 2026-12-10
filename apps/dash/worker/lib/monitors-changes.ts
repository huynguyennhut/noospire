// OWNER: monitoring/notifications (S5). Change detection between consecutive scan results.
//
// Called from exactly two places (both one-line hooks, clearly commented at the call site):
//   - lib/engine-ingest.ts, after a SUCCEEDED engine result is ingested: compares this job's findings with the
//     previous state of the same (org, asset, engine) and emits finding.new / finding.resolved (verified fixed) /
//     finding.regressed (a RESOLVED finding detected again) / header.regressed.
//   - lib/orchestrator.ts rollUpRun, when a run reaches a terminal status: scan.failed / scan.completed, and the
//     owning monitor's last_status.
// Events go through lib/events.ts (emitEventStmt) with dedupe keys, so replays of the same job/run are dropped.
import type { Severity } from './types';
import { emitEventStmt } from './events';
import { parseJson } from './util';

/** http_config rules that represent a security header; a new/reopened one after a previous clean run is a regression. */
export const HEADER_RULES = new Set(['hsts_missing', 'hsts_short', 'csp_missing', 'csp_unsafe_inline', 'clickjacking', 'xcto_missing',
  'referrer_policy_missing', 'permissions_policy_missing']);
/** Per job, at most this many individual finding.new events; the rest are summarised in one event. */
export const MAX_NEW_EVENTS = 25;
const SEV_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];

interface PriorLite { id: string; status: string; rule_id: string | null }
interface FindingLite { title: string; severity: Severity; rule_id: string; location?: string | null }

export async function changeEventStmts(db: D1Database, a: {
  run: { id: string; org_id: string; asset_id: string };
  engineId: string;
  prior: PriorLite[];
  findings: FindingLite[];
  findingIds: string[];
  fixed: PriorLite[];
  importId: string;
}): Promise<D1PreparedStatement[]> {
  const { run, engineId } = a;
  const asset = await db.prepare('SELECT name, identifier FROM assets WHERE id = ? AND org_id = ?').bind(run.asset_id, run.org_id)
    .first<{ name: string; identifier: string }>();
  const where = asset?.name ?? asset?.identifier ?? run.asset_id;
  // Previous successful job of the same engine on the same asset (baseline vs. change).
  const hadPrevious = !!(await db.prepare(
    `SELECT 1 AS x FROM scan_jobs j JOIN scan_runs r ON r.id = j.run_id AND r.org_id = j.org_id
      WHERE j.org_id = ? AND r.asset_id = ? AND j.engine_id = ? AND j.status = 'SUCCEEDED' AND j.run_id <> ? LIMIT 1`,
  ).bind(run.org_id, run.asset_id, engineId, run.id).first());
  const priorById = new Map(a.prior.map((p) => [p.id, p]));
  const stmts: D1PreparedStatement[] = [];
  const base = { orgId: run.org_id, assetId: run.asset_id, objectType: 'finding' as const };
  const seen = new Set<string>();
  const fresh: { fid: string; f: FindingLite }[] = [];
  // A RESOLVED finding stays RESOLVED (+ needs_review 'reappeared') after it reappears, so only the first
  // reappearance is a regression; later runs that still see it are not re-announced.
  const reopenIds = a.findingIds.filter((fid) => fid && priorById.get(fid)?.status === 'RESOLVED');
  const alreadyFlagged = new Set<string>();
  for (let i = 0; i < reopenIds.length; i += 90) {
    const chunk = reopenIds.slice(i, i + 90);
    // Already announced = an earlier import (not this one) recorded the reappearance after the last RESOLVED transition.
    const rs = await db.prepare(
      `SELECT f.id FROM findings f WHERE f.org_id = ? AND f.id IN (${chunk.map(() => '?').join(',')}) AND EXISTS (
         SELECT 1 FROM finding_events e WHERE e.org_id = f.org_id AND e.finding_id = f.id AND e.kind = 'SEEN_AGAIN' AND e.note LIKE '%reappeared%'
            AND COALESCE(e.import_id, '') <> ?
            AND e.at >= COALESCE((SELECT MAX(s.at) FROM finding_events s WHERE s.org_id = f.org_id AND s.finding_id = f.id AND s.kind = 'STATUS' AND s.to_value = 'RESOLVED'), ''))`,
    ).bind(run.org_id, ...chunk, a.importId).all<{ id: string }>();
    for (const x of rs.results) alreadyFlagged.add(x.id);
  }
  for (let i = 0; i < a.findings.length; i++) {
    const fid = a.findingIds[i];
    if (!fid || seen.has(fid)) continue;
    seen.add(fid);
    const f = a.findings[i];
    const p = priorById.get(fid);
    if (!p) { fresh.push({ fid, f }); continue; }
    if (p.status === 'RESOLVED' && !alreadyFlagged.has(fid)) {
      stmts.push(emitEventStmt(db, { ...base, objectId: fid, kind: 'finding.regressed', severity: f.severity,
        title: `Lỗi đã khắc phục xuất hiện lại trên ${where}: ${f.title}`,
        data: { title_en: `A fixed finding reappeared on ${where}: ${f.title}`, engine_id: engineId, run_id: run.id, rule_id: f.rule_id },
        dedupeKey: `finding.regressed:${fid}:${run.id}` }));
      if (engineId === 'http_config' && HEADER_RULES.has(f.rule_id)) stmts.push(headerEvent(db, base, fid, f, where, engineId, run.id));
    }
  }
  fresh.sort((x, y) => SEV_ORDER.indexOf(x.f.severity) - SEV_ORDER.indexOf(y.f.severity));
  for (const { fid, f } of fresh.slice(0, MAX_NEW_EVENTS)) {
    stmts.push(emitEventStmt(db, { ...base, objectId: fid, kind: 'finding.new', severity: f.severity,
      title: `Phát hiện mới trên ${where}: ${f.title}`,
      data: { title_en: `New finding on ${where}: ${f.title}`, engine_id: engineId, run_id: run.id, rule_id: f.rule_id, baseline: !hadPrevious },
      dedupeKey: `finding.new:${fid}` }));
    if (hadPrevious && engineId === 'http_config' && HEADER_RULES.has(f.rule_id)) stmts.push(headerEvent(db, base, fid, f, where, engineId, run.id));
  }
  if (fresh.length > MAX_NEW_EVENTS) {
    const rest = fresh.slice(MAX_NEW_EVENTS);
    stmts.push(emitEventStmt(db, { orgId: run.org_id, assetId: run.asset_id, objectType: 'scan_run', objectId: run.id, kind: 'finding.new',
      severity: rest[0].f.severity, title: `Thêm ${rest.length} phát hiện mới trên ${where}`,
      data: { title_en: `${rest.length} more new findings on ${where}`, engine_id: engineId, run_id: run.id, count: rest.length },
      dedupeKey: `finding.new:summary:${run.id}:${engineId}` }));
  }
  for (const p of a.fixed) {
    stmts.push(emitEventStmt(db, { ...base, objectId: p.id, kind: 'finding.resolved', severity: 'INFO',
      title: `Đã xác minh khắc phục trên ${where}: ${p.rule_id ?? p.id}`,
      data: { title_en: `Verified fixed on ${where}: ${p.rule_id ?? p.id}`, engine_id: engineId, run_id: run.id, verification: 'VERIFIED_FIXED', rule_id: p.rule_id },
      dedupeKey: `finding.resolved:${p.id}:${run.id}` }));
  }
  return stmts;
}

function headerEvent(db: D1Database, base: { orgId: string; assetId: string }, fid: string, f: FindingLite, where: string, engineId: string, runId: string) {
  return emitEventStmt(db, { ...base, objectType: 'finding', objectId: fid, kind: 'header.regressed', severity: f.severity === 'INFO' ? 'LOW' : f.severity,
    title: `Header bảo mật bị mất trên ${where}: ${f.rule_id}`,
    data: { title_en: `Security header regression on ${where}: ${f.rule_id}`, engine_id: engineId, run_id: runId, rule_id: f.rule_id },
    dedupeKey: `header.regressed:${fid}:${runId}` });
}

/** Terminal run → scan.failed / scan.completed + monitor status. Called once per run (rollUpRun's update changed a row). */
export async function onRunTerminal(db: D1Database, runId: string, status: string): Promise<void> {
  const r = await db.prepare(
    `SELECT r.id, r.org_id, r.asset_id, r.profile_id, r.trigger, r.summary, a.name AS asset_name FROM scan_runs r
       LEFT JOIN assets a ON a.id = r.asset_id AND a.org_id = r.org_id WHERE r.id = ?`,
  ).bind(runId).first<{ id: string; org_id: string; asset_id: string; profile_id: string; trigger: string; summary: string; asset_name: string | null }>();
  if (!r) return;
  const where = r.asset_name ?? r.asset_id;
  const jobs = parseJson<{ jobs?: Record<string, number> }>(r.summary, {}).jobs ?? {};
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE monitors SET last_status = ?, updated_at = ?, consecutive_failures = CASE WHEN ? = 'FAILED' THEN consecutive_failures + 1 ELSE 0 END
                 WHERE org_id = ? AND last_run_id = ?`).bind(status, new Date().toISOString(), status, r.org_id, runId),
  ];
  const base = { orgId: r.org_id, assetId: r.asset_id, objectType: 'scan_run', objectId: r.id };
  if (status === 'FAILED' || status === 'PARTIAL') {
    stmts.push(emitEventStmt(db, { ...base, kind: 'scan.failed', severity: status === 'FAILED' ? 'MEDIUM' : 'LOW',
      title: status === 'FAILED' ? `Đánh giá ${r.profile_id} trên ${where} không thành công` : `Đánh giá ${r.profile_id} trên ${where} chỉ hoàn tất một phần`,
      data: { title_en: status === 'FAILED' ? `${r.profile_id} assessment of ${where} failed` : `${r.profile_id} assessment of ${where} only partly completed`,
        status, trigger: r.trigger, jobs }, dedupeKey: `scan.failed:${r.id}` }));
  }
  if (status === 'SUCCEEDED' || status === 'PARTIAL') {
    stmts.push(emitEventStmt(db, { ...base, kind: 'scan.completed', severity: 'INFO',
      title: `Đánh giá ${r.profile_id} trên ${where} đã hoàn tất`,
      data: { title_en: `${r.profile_id} assessment of ${where} completed`, status, trigger: r.trigger }, dedupeKey: `scan.completed:${r.id}` }));
  }
  await db.batch(stmts);
}
