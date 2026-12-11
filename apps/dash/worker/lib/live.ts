// Is it up? One small GET per check to the org's own verified, in-scope web addresses (never third-party hosts).
// The organization's main site (registrable domain) is checked every minute, the others in turn (2 per minute).
// Seen from Cloudflare's network; a site that answers with any status below 500 counts as up.
import type { Env } from './types';
import { registrableDomain } from './ownership';
import { hostOf, isThirdParty } from './orchestrator';
import { safeFetch } from './net';
import { now } from './util';

export interface LiveAsset { id: string; org_id: string; type: string; identifier: string; name: string; tags: string | null }
const KEEP_DAYS = 30;
const PER_TICK = 2;

export const isMain = (a: Pick<LiveAsset, 'type' | 'identifier'>) => { const h = hostOf(a as never); return !!h && registrableDomain(h) === h; };

/** One entry per host, main site first. */
export async function liveAssets(db: D1Database, orgId?: string): Promise<LiveAsset[]> {
  const rows = (await db.prepare(`SELECT a.id, a.org_id, a.type, a.identifier, a.name, a.tags FROM assets a JOIN organizations o ON o.id = a.org_id AND o.status = 'ACTIVE'
     WHERE a.archived_at IS NULL AND a.scope_status = 'IN_SCOPE' AND a.verification_status IN ('VERIFIED','INHERITED') AND a.type IN ('WEB','API') ${orgId ? 'AND a.org_id = ?' : ''}
     ORDER BY a.identifier LIMIT 500`).bind(...(orgId ? [orgId] : [])).all<LiveAsset>()).results;
  const seen = new Set<string>();
  return rows.filter((a) => { const h = hostOf(a as never); const k = `${a.org_id}|${h}`; if (!h || isThirdParty(a) || seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => Number(isMain(y)) - Number(isMain(x)));
}

export async function checkLive(a: LiveAsset, fetchOpts: { fetchImpl?: typeof fetch } = {}): Promise<{ up: boolean; status: number; latency_ms: number; error: string | null }> {
  const host = hostOf(a as never)!;
  const t0 = Date.now();
  try {
    // Only the asset's own host: a redirect elsewhere already proves this one answers.
    const r = await safeFetch(`https://${host}/`, { allowHosts: [host], maxBytes: 2048, timeoutMs: 10_000, maxRedirects: 3, ...fetchOpts });
    const status = r.stoppedAt ? r.hops.at(-1)?.status ?? 0 : r.status;
    return { up: status > 0 && status < 500, status, latency_ms: Date.now() - t0, error: null };
  } catch (e) {
    return { up: false, status: 0, latency_ms: Date.now() - t0, error: (e instanceof Error ? e.message : 'error').slice(0, 100) };
  }
}

export async function liveTick(env: Env, at = new Date()): Promise<{ checked: number; down: number }> {
  const db = env.DB;
  const all = await liveAssets(db);
  const main = all.filter(isMain).slice(0, 5);
  const rest = all.filter((a) => !isMain(a));
  const minute = Math.floor(at.getTime() / 60_000);
  const turn = rest.length <= PER_TICK ? rest : Array.from({ length: PER_TICK }, (_, i) => rest[(minute * PER_TICK + i) % rest.length]);
  const todo = [...main, ...turn];
  const res = await Promise.all(todo.map((a) => checkLive(a)));
  const t = now();
  const stmts = todo.map((a, i) => { const r = res[i]; const up = r.up ? 1 : 0;
    return db.prepare(`INSERT INTO uptime_hours (org_id, asset_id, hour, n, up, ms, last_at, last_up, last_status, last_ms, last_error) VALUES (?,?,?,1,?,?,?,?,?,?,?)
      ON CONFLICT (org_id, hour, asset_id) DO UPDATE SET n = n + 1, up = up + excluded.up, ms = ms + excluded.ms, last_at = excluded.last_at, last_up = excluded.last_up,
        last_status = excluded.last_status, last_ms = excluded.last_ms, last_error = excluded.last_error`)
      .bind(a.org_id, a.id, t.slice(0, 13), up, up ? r.latency_ms : 0, t, up, r.status, r.latency_ms, r.error); });
  if (minute % 60 === 0) stmts.push(db.prepare('DELETE FROM uptime_hours WHERE hour < ?').bind(new Date(at.getTime() - KEEP_DAYS * 86400_000).toISOString().slice(0, 13)));
  if (stmts.length) await db.batch(stmts);
  return { checked: todo.length, down: res.filter((r) => !r.up).length };
}

/** Latest result per host from the last 15 minutes (cheap: for the every-minute status card). */
export async function liveNow(db: D1Database, orgId: string, at = new Date()): Promise<{ host: string; main: boolean; up: boolean; status: number; latency_ms: number }[]> {
  const since = new Date(at.getTime() - 15 * 60_000).toISOString();
  const rows = (await db.prepare('SELECT asset_id, last_up, last_status, last_ms, MAX(last_at) AS at FROM uptime_hours WHERE org_id = ? AND hour >= ? AND last_at >= ? GROUP BY asset_id')
    .bind(orgId, since.slice(0, 13), since).all<{ asset_id: string; last_up: number; last_status: number; last_ms: number }>()).results;
  if (!rows.length) return [];
  return (await liveAssets(db, orgId)).flatMap((a) => { const x = rows.find((r) => r.asset_id === a.id); return x ? [{ host: hostOf(a as never)!, main: isMain(a), up: x.last_up === 1, status: x.last_status, latency_ms: x.last_ms }] : []; });
}

export interface LiveRow { asset_id: string; name: string; host: string; main: boolean; up: boolean | null; status: number | null; latency_ms: number | null; at: string | null;
  uptime_24h: number | null; checks_24h: number; avg_ms_24h: number | null; hours: ({ up: number; n: number; ms: number } | null)[] }

/** Current state + 24 hourly buckets (oldest first; null = no check in that hour) per host. */
export async function liveView(db: D1Database, orgId: string, at = new Date()): Promise<LiveRow[]> {
  const assets = await liveAssets(db, orgId);
  if (!assets.length) return [];
  const start = Math.floor(at.getTime() / 3600_000) - 23;
  const rows = (await db.prepare('SELECT asset_id, hour, n, up, ms, last_at, last_up, last_status, last_ms FROM uptime_hours WHERE org_id = ? AND hour >= ? ORDER BY hour')
    .bind(orgId, new Date(start * 3600_000).toISOString().slice(0, 13)).all<{ asset_id: string; hour: string; n: number; up: number; ms: number; last_at: string; last_up: number; last_status: number; last_ms: number }>()).results;
  return assets.map((a) => {
    const mine = rows.filter((x) => x.asset_id === a.id);
    const l = mine.at(-1);
    const b: LiveRow['hours'] = Array(24).fill(null);
    let up = 0; let n = 0; let ms = 0;
    for (const x of mine) {
      const i = Math.floor(Date.parse(`${x.hour}:00:00.000Z`) / 3600_000) - start;
      if (i >= 0 && i < 24) b[i] = { up: x.up, n: x.n, ms: x.up ? Math.round(x.ms / x.up) : 0 };
      up += x.up; n += x.n; ms += x.ms;
    }
    return { asset_id: a.id, name: a.name, host: hostOf(a as never)!, main: isMain(a), up: l ? l.last_up === 1 : null, status: l?.last_status ?? null, latency_ms: l?.last_ms ?? null, at: l?.last_at ?? null,
      uptime_24h: n ? Math.round((up / n) * 10000) / 100 : null, checks_24h: n, avg_ms_24h: up ? Math.round(ms / up) : null, hours: b };
  });
}
