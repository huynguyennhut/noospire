// How long a scan-all batch has run and an estimate of when it ends.
import { parseJson } from './util';

export interface TimedBatch { id: string; org_id: string; profile_id: string; items: string; pending: string; status: string; created_at: string; finished_at: string | null }
export interface BatchTiming { done: number; total: number; elapsed_ms: number; eta_ms: number | null; eta_at: string | null }
const LIVE = new Set(['QUEUED', 'RUNNING']);
const PARALLEL = 2; // orchestrator MAX_ACTIVE_RUNS

/**
 * ETA = expected time of what is left ÷ 2 parallel runs. A run's expected time is the average of that asset's finished
 * runs with the same profile in the last 30 days, else the profile's average; null while there is nothing to go by.
 */
export async function batchTiming(db: D1Database, r: TimedBatch, at = Date.now()): Promise<BatchTiming> {
  const items = parseJson<{ asset_id: string; run_id?: string; code?: string }[]>(r.items, []);
  const pending = parseJson<string[]>(r.pending, []);
  const total = items.length + pending.length;
  const elapsed_ms = Math.max(0, (r.finished_at ? Date.parse(r.finished_at) : at) - Date.parse(r.created_at));
  if (!LIVE.has(r.status)) return { done: items.length, total, elapsed_ms, eta_ms: null, eta_at: null };
  const ids = new Map(items.filter((x) => x.run_id).map((x) => [x.run_id!, x.asset_id]));
  const active = (await db.prepare(`SELECT id, started_at, created_at FROM scan_runs WHERE org_id = ? AND status IN ('QUEUED','RUNNING')`).bind(r.org_id)
    .all<{ id: string; started_at: string | null; created_at: string }>()).results.filter((x) => ids.has(x.id));
  const done = items.length - active.length;
  const hist = (await db.prepare(`SELECT asset_id, AVG((julianday(finished_at) - julianday(COALESCE(started_at, created_at))) * 86400000) AS ms FROM scan_runs
      WHERE org_id = ? AND profile_id = ? AND status IN ('SUCCEEDED','PARTIAL') AND finished_at IS NOT NULL AND created_at >= ? GROUP BY asset_id`)
    .bind(r.org_id, r.profile_id, new Date(at - 30 * 86400_000).toISOString()).all<{ asset_id: string; ms: number }>()).results;
  if (!hist.length) return { done, total, elapsed_ms, eta_ms: null, eta_at: null };
  const by = new Map(hist.map((x) => [x.asset_id, x.ms]));
  const avg = hist.reduce((s, x) => s + x.ms, 0) / hist.length;
  const left = [
    ...active.map((x) => Math.max(30_000, (by.get(ids.get(x.id)!) ?? avg) - (at - Date.parse(x.started_at ?? x.created_at)))),
    ...pending.map((a) => by.get(a) ?? avg),
  ];
  // Never shorter than the longest single run still left.
  const eta_ms = left.length ? Math.round(Math.max(left.reduce((s, x) => s + x, 0) / PARALLEL, ...left)) : 0;
  return { done, total, elapsed_ms, eta_ms, eta_at: new Date(at + eta_ms).toISOString() };
}

export function duration(ms: number, lang: 'vi' | 'en'): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return lang === 'en' ? 'under 1 min' : 'dưới 1 phút';
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (lang === 'en') return h ? `${h} h${mm ? ` ${mm} min` : ''}` : `${m} min`;
  return h ? `${h} giờ${mm ? ` ${mm} phút` : ''}` : `${m} phút`;
}
