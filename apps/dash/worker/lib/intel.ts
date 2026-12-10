// S4 intelligence feeds (owner: intel agent). Global data — never per tenant.
//   - CISA KEV (JSON catalogue, conditional GET with ETag / Last-Modified)
//   - FIRST EPSS for CVEs we hold (open findings + matched advisories), ≤ 100 CVEs per request
//   - OSV querybatch for ecosystem packages with an observed version, then /v1/vulns/{id} for new ids
//   - NVD CVE API 2.0 (optional, needs NVD_API_KEY; rate-limited → ≤ 10 CVEs per run) adds CPE version ranges
//     to KEV advisories that so far only match by product name.
// Every request goes through lib/intel-fetch.ts feedFetch with allowHosts = the one exact feed host.
// Sync is idempotent (upserts keyed by advisory id) and batched (D1 batches of 50).
import type { Env } from './types';
import { feedFetch, FEED_HOSTS, FeedError } from './intel-fetch';
import { UnsafeTargetError } from './net';
import { runChunked } from './ingest-core';
import { redact } from './redact';
import { cpeProductKey, kevProductKey, osvProductKey, type Affected, type VersionRange } from './techinv';
import { rematch } from './intel-match';
import { now, parseJson } from './util';

export const KEV_URL = `https://${FEED_HOSTS.kev}/sites/default/files/feeds/known_exploited_vulnerabilities.json`;
export const EPSS_URL = `https://${FEED_HOSTS.epss}/data/v1/epss`;
export const OSV_BATCH_URL = `https://${FEED_HOSTS.osv}/v1/querybatch`;
export const OSV_VULN_URL = `https://${FEED_HOSTS.osv}/v1/vulns/`;
export const NVD_URL = `https://${FEED_HOSTS.nvd}/rest/json/cves/2.0`;

export type FeedId = 'kev' | 'epss' | 'osv' | 'nvd' | 'match';
export const FEEDS: FeedId[] = ['kev', 'epss', 'osv', 'nvd', 'match'];
/** Minimum hours between cron syncs per feed. */
export const FEED_INTERVAL_H: Record<FeedId, number> = { kev: 6, epss: 24, osv: 24, nvd: 24, match: 24 };
export const LIMITS = {
  kevBytes: 8 * 1024 * 1024, kevMaxItems: 5000,
  epssBytes: 512 * 1024, epssBatch: 100, epssMaxPerRun: 500,
  osvBatchBytes: 2 * 1024 * 1024, osvMaxQueries: 100, osvVulnBytes: 512 * 1024, osvMaxDetails: 25,
  nvdBytes: 2 * 1024 * 1024, nvdMaxPerRun: 10,
};
const CVE_RE = /^CVE-\d{4}-\d{4,}$/;

export type IntelEnv = Pick<Env, 'DB' | 'APP_ENV' | 'NVD_API_KEY' | 'INTEL_FEEDS'>;
export interface FeedResult { status: 'OK' | 'NOT_MODIFIED' | 'ERROR' | 'SKIPPED'; total?: number; changed?: number; error?: string; [k: string]: unknown }

interface FeedRow { id: FeedId; etag: string | null; last_modified: string | null; last_attempt_at: string | null; last_success_at: string | null; last_status: string | null;
  last_error: string | null; items_total: number; items_changed: number; meta: string }

async function feedRow(db: D1Database, id: FeedId): Promise<FeedRow> {
  await db.prepare('INSERT OR IGNORE INTO intel_feeds (id) VALUES (?)').bind(id).run();
  return (await db.prepare('SELECT * FROM intel_feeds WHERE id = ?').bind(id).first<FeedRow>())!;
}

async function finishFeed(db: D1Database, id: FeedId, r: FeedResult, extra: { etag?: string | null; lastModified?: string | null; meta?: Record<string, unknown> } = {}) {
  const t = now();
  const ok = r.status === 'OK' || r.status === 'NOT_MODIFIED';
  await db.prepare(
    `UPDATE intel_feeds SET last_attempt_at = ?, last_status = ?, last_error = ?,
       last_success_at = CASE WHEN ? THEN ? ELSE last_success_at END,
       items_total = CASE WHEN ? THEN ? ELSE items_total END, items_changed = ?,
       etag = COALESCE(?, etag), last_modified = COALESCE(?, last_modified), meta = COALESCE(?, meta)
     WHERE id = ?`,
  ).bind(t, r.status, r.error ? redact(r.error, 300) : null, ok ? 1 : 0, t, r.total !== undefined ? 1 : 0, r.total ?? 0, r.changed ?? 0,
    extra.etag ?? null, extra.lastModified ?? null, extra.meta ? JSON.stringify(extra.meta) : null, id).run();
}

const errText = (e: unknown) => (e instanceof FeedError || e instanceof UnsafeTargetError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));
const mergeSource = (src: string) =>
  `sources = CASE WHEN instr(intel_advisories.sources, '"${src}"') = 0 THEN json_insert(intel_advisories.sources, '$[#]', '${src}') ELSE intel_advisories.sources END`;
const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : null);

/* ---------------- CISA KEV ---------------- */
interface KevItem { cveID?: unknown; vendorProject?: unknown; product?: unknown; vulnerabilityName?: unknown; dateAdded?: unknown; shortDescription?: unknown;
  requiredAction?: unknown; dueDate?: unknown; knownRansomwareCampaignUse?: unknown }

export async function syncKev(env: IntelEnv, o: { force?: boolean; checked?: Set<string> } = {}): Promise<FeedResult & { kev_added?: string[] }> {
  const db = env.DB;
  const st = await feedRow(db, 'kev');
  const res = await feedFetch(KEV_URL, { allowHosts: [FEED_HOSTS.kev], etag: o.force ? null : st.etag, lastModified: o.force ? null : st.last_modified,
    maxBytes: LIMITS.kevBytes, checked: o.checked });
  if (res.notModified) { const r: FeedResult = { status: 'NOT_MODIFIED' }; await finishFeed(db, 'kev', r); return r; }
  let doc: { vulnerabilities?: unknown; catalogVersion?: unknown };
  try { doc = JSON.parse(res.text); } catch { throw new FeedError('invalid_json', 'KEV feed is not valid JSON'); }
  if (!Array.isArray(doc.vulnerabilities)) throw new FeedError('invalid_shape', 'KEV feed has no vulnerabilities array');
  const items = (doc.vulnerabilities as KevItem[]).slice(0, LIMITS.kevMaxItems);
  const existing = new Map((await db.prepare('SELECT id, kev_date_added, kev_due_date, kev_ransomware FROM intel_advisories WHERE kev = 1')
    .all<{ id: string; kev_date_added: string | null; kev_due_date: string | null; kev_ransomware: number }>()).results.map((r) => [r.id, r]));
  const initial = existing.size === 0;
  const recentCut = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  const added: string[] = [];
  const products = new Set<string>();
  let changed = 0;
  for (const v of items) {
    const cve = str(v.cveID, 40)?.trim().toUpperCase();
    if (!cve || !CVE_RE.test(cve)) continue;
    const vendor = str(v.vendorProject, 120) ?? '';
    const product = str(v.product, 160) ?? '';
    const dateAdded = str(v.dateAdded, 10);
    const due = str(v.dueDate, 10);
    const ransom = String(v.knownRansomwareCampaignUse ?? '').toLowerCase() === 'known' ? 1 : 0;
    const prev = existing.get(cve);
    if (prev && prev.kev_date_added === dateAdded && prev.kev_due_date === due && prev.kev_ransomware === ransom) continue;
    changed++;
    const key = kevProductKey(vendor, product);
    products.add(key);
    if (!prev && (!initial || (dateAdded && dateAdded >= recentCut))) added.push(cve);
    stmts.push(db.prepare(
      `INSERT INTO intel_advisories (id, cve, sources, title, summary, vendor, product_name, kev, kev_date_added, kev_due_date, kev_ransomware, kev_action, created_at, updated_at)
       VALUES (?,?, '["KEV"]', ?,?,?,?, 1, ?,?,?,?,?,?)
       ON CONFLICT (id) DO UPDATE SET kev = 1, kev_date_added = excluded.kev_date_added, kev_due_date = excluded.kev_due_date,
         kev_ransomware = excluded.kev_ransomware, kev_action = excluded.kev_action, vendor = excluded.vendor, product_name = excluded.product_name,
         title = COALESCE(intel_advisories.title, excluded.title), summary = COALESCE(intel_advisories.summary, excluded.summary), cve = excluded.cve,
         ${mergeSource('KEV')}, updated_at = excluded.updated_at`,
    ).bind(cve, cve, str(v.vulnerabilityName, 300), str(v.shortDescription, 2000), vendor, product, dateAdded, due, ransom, str(v.requiredAction, 500), t, t));
    stmts.push(db.prepare('INSERT OR IGNORE INTO intel_advisory_products (advisory_id, product) VALUES (?,?)').bind(cve, key));
  }
  await runChunked(db, stmts);
  // Enrich existing findings (any tenant) that already carry a KEV CVE: sets the shared `kev` flag used by priority.
  await db.prepare(`UPDATE findings SET kev = 1, intel_source = COALESCE(intel_source, 'CISA KEV'), intel_updated_at = ?
                     WHERE kev = 0 AND cve IS NOT NULL AND cve IN (SELECT id FROM intel_advisories WHERE kev = 1)`).bind(t).run();
  const total = (await db.prepare('SELECT COUNT(*) AS n FROM intel_advisories WHERE kev = 1').first<{ n: number }>())?.n ?? 0;
  const match = changed ? await rematch(env, { products: [...products], kevAdded: new Set(added) }) : null;
  const r = { status: 'OK' as const, total, changed, kev_added: added.slice(0, 50), rematched: match?.assets ?? 0 };
  await finishFeed(db, 'kev', r, { etag: res.etag, lastModified: res.lastModified, meta: { catalog_version: str(doc.catalogVersion, 40), kev_added: added.length } });
  return r;
}

/* ---------------- FIRST EPSS ---------------- */
export async function syncEpss(env: IntelEnv, o: { checked?: Set<string> } = {}): Promise<FeedResult> {
  const db = env.DB;
  await feedRow(db, 'epss');
  const today = now().slice(0, 10);
  const cves = (await db.prepare(
    `SELECT cve FROM (
       SELECT DISTINCT f.cve AS cve FROM findings f WHERE f.cve IS NOT NULL AND f.status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION')
       UNION SELECT DISTINCT a.cve FROM intel_matches m JOIN intel_advisories a ON a.id = m.advisory_id WHERE a.cve IS NOT NULL)
     WHERE cve NOT IN (SELECT id FROM intel_advisories WHERE epss_date IS NOT NULL AND epss_date >= ?)
     ORDER BY cve LIMIT ?`,
  ).bind(today, LIMITS.epssMaxPerRun).all<{ cve: string }>()).results.map((r) => r.cve.toUpperCase()).filter((c) => CVE_RE.test(c));
  let changed = 0;
  const t = now();
  for (let i = 0; i < cves.length; i += LIMITS.epssBatch) {
    const batch = cves.slice(i, i + LIMITS.epssBatch);
    const res = await feedFetch(`${EPSS_URL}?cve=${batch.join(',')}`, { allowHosts: [FEED_HOSTS.epss], maxBytes: LIMITS.epssBytes, checked: o.checked });
    let doc: { data?: { cve?: unknown; epss?: unknown; percentile?: unknown; date?: unknown }[] };
    try { doc = JSON.parse(res.text); } catch { throw new FeedError('invalid_json', 'EPSS response is not valid JSON'); }
    const stmts: D1PreparedStatement[] = [];
    for (const d of Array.isArray(doc.data) ? doc.data : []) {
      const cve = str(d.cve, 40)?.toUpperCase();
      const epss = Number(d.epss), pct = Number(d.percentile);
      if (!cve || !batch.includes(cve) || !Number.isFinite(epss) || epss < 0 || epss > 1) continue;
      changed++;
      stmts.push(db.prepare(
        `INSERT INTO intel_advisories (id, cve, sources, epss, epss_percentile, epss_date, created_at, updated_at) VALUES (?,?, '["EPSS"]', ?,?,?,?,?)
         ON CONFLICT (id) DO UPDATE SET epss = excluded.epss, epss_percentile = excluded.epss_percentile, epss_date = excluded.epss_date,
           ${mergeSource('EPSS')}, updated_at = excluded.updated_at`,
      ).bind(cve, cve, epss, Number.isFinite(pct) ? pct : null, str(d.date, 10) ?? today, t, t));
    }
    await runChunked(db, stmts);
  }
  const total = (await db.prepare('SELECT COUNT(*) AS n FROM intel_advisories WHERE epss IS NOT NULL').first<{ n: number }>())?.n ?? 0;
  const r: FeedResult = { status: 'OK', total, changed, requested: cves.length };
  await finishFeed(db, 'epss', r);
  return r;
}

/* ---------------- OSV ---------------- */
interface OsvEvent { introduced?: string; fixed?: string; last_affected?: string; limit?: string }
interface OsvVuln {
  id?: string; summary?: string; details?: string; aliases?: string[]; modified?: string; published?: string;
  affected?: { package?: { ecosystem?: string; name?: string }; ranges?: { type?: string; events?: OsvEvent[] }[]; versions?: string[] }[];
}

/** OSV affected[] → our Affected[] (SEMVER/ECOSYSTEM ranges + explicit versions; GIT ranges ignored). */
export function osvAffected(v: OsvVuln): Affected[] {
  const out: Affected[] = [];
  for (const a of v.affected ?? []) {
    const eco = a.package?.ecosystem ?? '', name = a.package?.name ?? '';
    const product = osvProductKey(eco, name);
    if (!product) continue;
    const ranges: VersionRange[] = [];
    for (const r of a.ranges ?? []) {
      if (r.type !== 'SEMVER' && r.type !== 'ECOSYSTEM') continue;
      let start: string | null = null;
      for (const e of r.events ?? []) {
        if (e.introduced !== undefined) start = e.introduced;
        else if (e.fixed !== undefined) { ranges.push({ gte: start ?? '0', lt: e.fixed }); start = null; }
        else if (e.last_affected !== undefined) { ranges.push({ gte: start ?? '0', lte: e.last_affected }); start = null; }
      }
      if (start !== null) ranges.push({ gte: start });
    }
    for (const ver of (a.versions ?? []).slice(0, 100)) if (typeof ver === 'string') ranges.push({ eq: ver });
    if (ranges.length) out.push({ product, ecosystem: eco, package: name, ranges: ranges.slice(0, 200) });
  }
  return out;
}

export async function syncOsv(env: IntelEnv, o: { checked?: Set<string> } = {}): Promise<FeedResult> {
  const db = env.DB;
  await feedRow(db, 'osv');
  const pkgs = (await db.prepare(
    `SELECT DISTINCT ecosystem, package, version FROM asset_technologies
      WHERE ecosystem IS NOT NULL AND package IS NOT NULL AND version IS NOT NULL ORDER BY ecosystem, package, version LIMIT ?`,
  ).bind(LIMITS.osvMaxQueries).all<{ ecosystem: string; package: string; version: string }>()).results;
  if (!pkgs.length) { const r: FeedResult = { status: 'OK', total: 0, changed: 0, queries: 0 }; await finishFeed(db, 'osv', r); return r; }
  const res = await feedFetch(OSV_BATCH_URL, { allowHosts: [FEED_HOSTS.osv], method: 'POST', maxBytes: LIMITS.osvBatchBytes, checked: o.checked,
    json: { queries: pkgs.map((p) => ({ package: { ecosystem: p.ecosystem, name: p.package }, version: p.version })) } });
  let doc: { results?: { vulns?: { id?: string }[] }[] };
  try { doc = JSON.parse(res.text); } catch { throw new FeedError('invalid_json', 'OSV response is not valid JSON'); }
  const ids = [...new Set((doc.results ?? []).flatMap((r) => (r.vulns ?? []).map((v) => v.id)).filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9._:-]{3,80}$/.test(x)))];
  const known = new Set<string>();
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const rows = (await db.prepare(`SELECT id, aliases FROM intel_advisories WHERE id IN (${part.map(() => '?').join(',')})
                                     OR EXISTS (SELECT 1 FROM json_each(intel_advisories.aliases) j WHERE j.value IN (${part.map(() => '?').join(',')}))`)
      .bind(...part, ...part).all<{ id: string; aliases: string }>()).results;
    for (const r of rows) { known.add(r.id); for (const a of parseJson<string[]>(r.aliases, [])) known.add(a); }
  }
  const fresh = ids.filter((x) => !known.has(x)).slice(0, LIMITS.osvMaxDetails);
  const t = now();
  const products = new Set<string>();
  let changed = 0;
  for (const vid of fresh) {
    const vr = await feedFetch(`${OSV_VULN_URL}${encodeURIComponent(vid)}`, { allowHosts: [FEED_HOSTS.osv], maxBytes: LIMITS.osvVulnBytes, checked: o.checked });
    let v: OsvVuln;
    try { v = JSON.parse(vr.text); } catch { continue; }
    const affected = osvAffected(v);
    if (!affected.length) continue;
    const cve = (v.aliases ?? []).find((a) => CVE_RE.test(a)) ?? (CVE_RE.test(vid) ? vid : null);
    const id = cve ?? vid;
    const aliases = [...new Set([vid, ...(v.aliases ?? [])].filter((a) => a !== id))].slice(0, 20);
    const stmts: D1PreparedStatement[] = [db.prepare(
      `INSERT INTO intel_advisories (id, cve, aliases, sources, title, summary, affected, published_at, modified_at, created_at, updated_at)
       VALUES (?,?,?, '["OSV"]', ?,?,?,?,?,?,?)
       ON CONFLICT (id) DO UPDATE SET aliases = excluded.aliases, affected = excluded.affected, title = COALESCE(intel_advisories.title, excluded.title),
         summary = COALESCE(intel_advisories.summary, excluded.summary), published_at = COALESCE(intel_advisories.published_at, excluded.published_at),
         modified_at = excluded.modified_at, ${mergeSource('OSV')}, updated_at = excluded.updated_at`,
    ).bind(id, cve, JSON.stringify(aliases), str(v.summary, 300), str(v.details, 2000), JSON.stringify(affected), str(v.published, 40), str(v.modified, 40), t, t)];
    for (const a of affected) { products.add(a.product); stmts.push(db.prepare('INSERT OR IGNORE INTO intel_advisory_products (advisory_id, product) VALUES (?,?)').bind(id, a.product)); }
    await db.batch(stmts);
    changed++;
  }
  const total = (await db.prepare(`SELECT COUNT(*) AS n FROM intel_advisories WHERE instr(sources, '"OSV"') > 0`).first<{ n: number }>())?.n ?? 0;
  const match = products.size ? await rematch(env, { products: [...products] }) : null;
  const r: FeedResult = { status: 'OK', total, changed, queries: pkgs.length, vulns_seen: ids.length, rematched: match?.assets ?? 0 };
  await finishFeed(db, 'osv', r);
  return r;
}

/* ---------------- NVD (optional) ---------------- */
interface NvdCpeMatch { vulnerable?: boolean; criteria?: string; versionStartIncluding?: string; versionStartExcluding?: string; versionEndIncluding?: string; versionEndExcluding?: string }

/** NVD configurations → Affected[] for catalogue products only. */
export function nvdAffected(cve: { configurations?: { nodes?: { cpeMatch?: NvdCpeMatch[] }[] }[] }): Affected[] {
  const by = new Map<string, VersionRange[]>();
  for (const cfg of cve.configurations ?? []) for (const n of cfg.nodes ?? []) for (const m of n.cpeMatch ?? []) {
    if (!m.vulnerable || typeof m.criteria !== 'string') continue;
    const p = m.criteria.split(':');
    if (p.length < 6 || p[2] !== 'a') continue;
    const key = cpeProductKey(p[3], p[4]);
    if (!key) continue;
    const r: VersionRange = {};
    if (m.versionStartIncluding) r.gte = m.versionStartIncluding;
    if (m.versionStartExcluding) r.gt = m.versionStartExcluding;
    if (m.versionEndExcluding) r.lt = m.versionEndExcluding;
    if (m.versionEndIncluding) r.lte = m.versionEndIncluding;
    if (!Object.keys(r).length) {
      if (p[5] && p[5] !== '*' && p[5] !== '-') r.eq = p[5].replace(/\\/g, '');
      else continue; // "all versions" CPE without bounds: not usable for a version claim
    }
    (by.get(key) ?? by.set(key, []).get(key)!).push(r);
  }
  return [...by.entries()].map(([product, ranges]) => ({ product, ranges: ranges.slice(0, 200) }));
}

export async function syncNvd(env: IntelEnv, o: { checked?: Set<string> } = {}): Promise<FeedResult> {
  const db = env.DB;
  await feedRow(db, 'nvd');
  if (!env.NVD_API_KEY) { const r: FeedResult = { status: 'SKIPPED', error: 'NVD_API_KEY not configured (optional)' }; await finishFeed(db, 'nvd', r); return r; }
  const todo = (await db.prepare(
    `SELECT DISTINCT a.id FROM intel_matches m JOIN intel_advisories a ON a.id = m.advisory_id
      WHERE m.match_type = 'PRODUCT' AND a.cve IS NOT NULL AND a.nvd_checked_at IS NULL ORDER BY a.id LIMIT ?`,
  ).bind(LIMITS.nvdMaxPerRun).all<{ id: string }>()).results.map((r) => r.id);
  const t = now();
  const products = new Set<string>();
  let changed = 0;
  for (const cve of todo) {
    const res = await feedFetch(`${NVD_URL}?cveId=${encodeURIComponent(cve)}`, { allowHosts: [FEED_HOSTS.nvd], maxBytes: LIMITS.nvdBytes, checked: o.checked,
      headers: { apiKey: env.NVD_API_KEY } });
    let doc: { vulnerabilities?: { cve?: Record<string, unknown> & { metrics?: Record<string, { cvssData?: { baseScore?: number } }[]>; configurations?: never[] } }[] };
    try { doc = JSON.parse(res.text); } catch { continue; }
    const c = doc.vulnerabilities?.[0]?.cve;
    if (!c) { await db.prepare('UPDATE intel_advisories SET nvd_checked_at = ? WHERE id = ?').bind(t, cve).run(); continue; }
    const metrics = c.metrics ?? {};
    const score = (metrics.cvssMetricV31?.[0] ?? metrics.cvssMetricV30?.[0] ?? metrics.cvssMetricV2?.[0])?.cvssData?.baseScore;
    const affected = nvdAffected(c as never);
    const cur = await db.prepare('SELECT affected FROM intel_advisories WHERE id = ?').bind(cve).first<{ affected: string }>();
    const merged = [...parseJson<Affected[]>(cur?.affected, []).filter((a) => !affected.some((n) => n.product === a.product)), ...affected];
    const stmts: D1PreparedStatement[] = [db.prepare(
      `UPDATE intel_advisories SET affected = ?, cvss = COALESCE(?, cvss), published_at = COALESCE(published_at, ?), modified_at = COALESCE(?, modified_at),
         nvd_checked_at = ?, ${mergeSource('NVD')}, updated_at = ? WHERE id = ?`,
    ).bind(JSON.stringify(merged), typeof score === 'number' ? score : null, str(c.published, 40), str(c.lastModified, 40), t, t, cve)];
    for (const a of affected) { products.add(a.product); stmts.push(db.prepare('INSERT OR IGNORE INTO intel_advisory_products (advisory_id, product) VALUES (?,?)').bind(cve, a.product)); }
    await db.batch(stmts);
    changed++;
  }
  const match = products.size ? await rematch(env, { products: [...products] }) : null;
  const total = (await db.prepare(`SELECT COUNT(*) AS n FROM intel_advisories WHERE nvd_checked_at IS NOT NULL`).first<{ n: number }>())?.n ?? 0;
  const r: FeedResult = { status: 'OK', total, changed, rematched: match?.assets ?? 0 };
  await finishFeed(db, 'nvd', r);
  return r;
}

/* ---------------- orchestration ---------------- */
export async function syncFeed(env: IntelEnv, id: FeedId, o: { force?: boolean; checked?: Set<string> } = {}): Promise<FeedResult> {
  try {
    switch (id) {
      case 'kev': return await syncKev(env, o);
      case 'epss': return await syncEpss(env, o);
      case 'osv': return await syncOsv(env, o);
      case 'nvd': return await syncNvd(env, o);
      case 'match': {
        const m = await rematch(env, { cap: 500 });
        const r: FeedResult = { status: 'OK', total: m.assets, changed: m.version + m.product, ...m };
        await finishFeed(env.DB, 'match', r);
        return r;
      }
    }
  } catch (e) {
    const r: FeedResult = { status: 'ERROR', error: errText(e) };
    await finishFeed(env.DB, id, r).catch(() => undefined);
    return r;
  }
}

/** Cron gate: feeds sync in staging/production by default; in demo only with INTEL_FEEDS=true. INTEL_FEEDS=off disables everywhere. */
export function intelCronEnabled(env: Pick<Env, 'APP_ENV' | 'INTEL_FEEDS'>): boolean {
  if (env.INTEL_FEEDS === 'off') return false;
  return env.APP_ENV !== 'demo' || env.INTEL_FEEDS === 'true';
}

/** 15-minute cron: runs each feed whose interval elapsed (one ETag-conditional KEV fetch per 6 h, the rest daily). */
export async function runIntelCron(env: IntelEnv, at = new Date()): Promise<Record<string, unknown>> {
  if (!intelCronEnabled(env)) return { skipped: 'disabled' };
  const rows = (await env.DB.prepare('SELECT id, last_attempt_at FROM intel_feeds').all<{ id: FeedId; last_attempt_at: string | null }>()).results;
  const out: Record<string, unknown> = {};
  const checked = new Set<string>();
  for (const id of FEEDS) {
    const last = rows.find((r) => r.id === id)?.last_attempt_at;
    if (last && at.getTime() - new Date(last).getTime() < FEED_INTERVAL_H[id] * 3600_000) continue;
    out[id] = await syncFeed(env, id, { checked });
  }
  return out;
}

export async function feedStatus(db: D1Database) {
  const [feeds, counts] = await db.batch([
    db.prepare('SELECT * FROM intel_feeds ORDER BY id'),
    db.prepare(`SELECT (SELECT COUNT(*) FROM intel_advisories) AS advisories, (SELECT COUNT(*) FROM intel_advisories WHERE kev = 1) AS kev,
                       (SELECT COUNT(*) FROM intel_advisories WHERE epss IS NOT NULL) AS epss,
                       (SELECT COUNT(*) FROM intel_advisories WHERE instr(sources, '"OSV"') > 0) AS osv,
                       (SELECT COUNT(*) FROM intel_advisories WHERE nvd_checked_at IS NOT NULL) AS nvd,
                       (SELECT COUNT(*) FROM intel_matches) AS matches, (SELECT COUNT(DISTINCT org_id) FROM intel_matches) AS orgs_with_matches,
                       (SELECT COUNT(*) FROM asset_technologies) AS technologies`),
  ]);
  return {
    feeds: (feeds.results as FeedRow[]).map((f) => ({ id: f.id, last_attempt_at: f.last_attempt_at, last_success_at: f.last_success_at, last_status: f.last_status,
      last_error: f.last_error, items_total: f.items_total, items_changed: f.items_changed, interval_hours: FEED_INTERVAL_H[f.id], has_etag: !!f.etag, meta: parseJson(f.meta, {}) })),
    counts: counts.results[0] as Record<string, number>,
  };
}
