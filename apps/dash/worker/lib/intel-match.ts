// S4 matching: global advisories × one org's asset technologies → per-org intel_matches + INTEL findings
// (owner: intel agent). Findings go through the shared ingest core (lib/ingest-core.ts) with the org's
// system source `engine:intel_match` (lib/engine-ingest.ts engineSource), so dedupe, lifecycle, SLA due
// dates, exceptions and tenant binding are the same as for every other engine.
//
// Honesty rules:
//   - VERSION match: an explicitly observed version with ≥ 2 numeric parts lies inside a published range.
//     Confidence MEDIUM (banners can hide distro backports), severity from CVSS, raised to HIGH for KEV.
//   - PRODUCT match: only the product is known (no/imprecise version, or the source has no ranges). Shown as
//     "Cần xác minh / Needs verification", severity INFO, confidence LOW, kev flag NOT set — it never claims
//     the asset is vulnerable. Only CISA KEV advisories produce product matches (noise control).
//   - A precise observed version outside every published range is NOT a match.
import type { Env, OrgContext, Severity } from './types';
import { emitEventStmt } from './events';
import { auditStmt } from './audit';
import { engineSource } from './engine-ingest';
import { fingerprintOf, ingest, runChunked, type NormalizedFinding } from './ingest-core';
import { projectFilter } from './rbac';
import { catalogByKey, fixedVersionFor, inRange, isPreciseVersion, type Affected } from './techinv';
import { id as newId, now, parseJson, sha256Hex } from './util';

export const INTEL_ENGINE = 'intel_match';
const SEV_RANK: Record<Severity, number> = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const OPEN = ['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION'];

export interface AdvisoryRow {
  id: string; cve: string | null; aliases: string; sources: string; title: string | null; summary: string | null; vendor: string | null;
  product_name: string | null; affected: string; kev: number; kev_date_added: string | null; kev_due_date: string | null; kev_ransomware: number;
  kev_action: string | null; epss: number | null; epss_percentile: number | null; epss_date: string | null; cvss: number | null;
  published_at: string | null; modified_at: string | null; nvd_checked_at: string | null; created_at: string; updated_at: string;
}
interface TechRow { id: string; product: string; name: string; version: string | null; source_engine: string; source_kind: string; evidence: string | null }

export function intelSeverity(cvss: number | null, kev: boolean): Severity {
  let s: Severity = cvss === null || cvss === undefined ? 'MEDIUM' : cvss >= 9 ? 'CRITICAL' : cvss >= 7 ? 'HIGH' : cvss >= 4 ? 'MEDIUM' : cvss > 0 ? 'LOW' : 'INFO';
  if (kev && SEV_RANK[s] < SEV_RANK.HIGH) s = 'HIGH';
  return s;
}

export interface MatchCandidate {
  advisory: AdvisoryRow; product: string; tech: TechRow; type: 'VERSION' | 'PRODUCT'; fixed: string | null;
}

/** Pure decision for one advisory × the asset's technologies of one product. */
export function decideMatch(adv: AdvisoryRow, product: string, techs: TechRow[]): MatchCandidate | null {
  const forProduct = techs.filter((t) => t.product === product);
  if (!forProduct.length) return null;
  const ranges = parseJson<Affected[]>(adv.affected, []).filter((a) => a.product === product).flatMap((a) => a.ranges ?? []);
  const precise = forProduct.filter((t) => isPreciseVersion(t.version));
  if (ranges.length && precise.length) {
    for (const t of precise) if (ranges.some((r) => inRange(t.version!, r))) return { advisory: adv, product, tech: t, type: 'VERSION', fixed: fixedVersionFor(t.version!, ranges) };
    return null; // observed version is outside every published range
  }
  if (adv.kev === 1) return { advisory: adv, product, tech: precise[0] ?? forProduct[0], type: 'PRODUCT', fixed: null };
  return null;
}

function refsOf(a: AdvisoryRow) {
  const refs: { type: string; value: string }[] = [];
  if (a.cve) refs.push({ type: 'CVE', value: a.cve });
  if (a.kev) refs.push({ type: 'KEV', value: `CISA KEV${a.kev_date_added ? ` · ${a.kev_date_added}` : ''}${a.kev_ransomware ? ' · ransomware' : ''}` });
  if (a.epss !== null && a.epss !== undefined) refs.push({ type: 'EPSS', value: `${a.epss.toFixed(4)}${a.epss_percentile !== null ? ` (p${Math.round((a.epss_percentile ?? 0) * 100)})` : ''}` });
  if (a.cve) refs.push({ type: 'URL', value: `https://nvd.nist.gov/vuln/detail/${a.cve}` });
  else if (!a.id.startsWith('CVE-')) refs.push({ type: 'URL', value: `https://osv.dev/vulnerability/${a.id}` });
  return refs;
}

interface Built { nf: NormalizedFinding; confidence: 'LOW' | 'MEDIUM'; refs: { type: string; value: string }[] }

function buildFindings(cands: MatchCandidate[]): Built[] {
  const out: Built[] = [];
  const productOnly = new Map<string, MatchCandidate[]>();
  for (const m of cands.filter((x) => x.type === 'VERSION')) {
    const a = m.advisory;
    const name = catalogByKey(m.product)?.name ?? m.tech.name;
    const vid = a.cve ?? a.id;
    out.push({
      confidence: 'MEDIUM', refs: refsOf(a),
      nf: {
        externalId: `intel:${a.id}:${m.product}`, ruleId: `intel/${a.id}`, severity: intelSeverity(a.cvss, a.kev === 1),
        title: `${vid}: ${name} ${m.tech.version} nằm trong dải phiên bản bị ảnh hưởng`,
        location: null, cve: a.cve, cvss: a.cvss, kev: a.kev === 1, intelSource: parseJson<string[]>(a.sources, []).join(', ') || 'intel', intelUpdatedAt: a.updated_at,
        evidence: [
          `Phiên bản quan sát: ${name} ${m.tech.version} (${m.tech.source_engine} · ${m.tech.source_kind}).`,
          m.tech.evidence ? `Bằng chứng: ${m.tech.evidence}` : null,
          a.title ? `Lỗ hổng: ${a.title}` : null,
          'Đối chiếu theo phiên bản công bố; bản vá được backport (ví dụ gói của bản phân phối Linux) có thể không làm đổi số phiên bản — cần xác nhận.',
          `EN: Observed ${name} ${m.tech.version} is inside the published affected range of ${vid}. Version-based match (backported fixes may not change the banner) — confirm before closing.`,
        ].filter(Boolean).join('\n'),
        recommendation: m.fixed
          ? `Nâng cấp ${name} lên ${m.fixed} hoặc mới hơn.${a.kev_action ? ` CISA: ${a.kev_action}` : ''}\n\nEN: Upgrade ${name} to ${m.fixed} or later.`
          : `Áp dụng bản vá của nhà cung cấp cho ${vid}.${a.kev_action ? ` CISA: ${a.kev_action}` : ''}\n\nEN: Apply the vendor fix for ${vid}.`,
      },
    });
  }
  for (const m of cands.filter((x) => x.type === 'PRODUCT')) (productOnly.get(m.product) ?? productOnly.set(m.product, []).get(m.product)!).push(m);
  for (const [product, list] of [...productOnly.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const name = catalogByKey(product)?.name ?? list[0].tech.name;
    const ids = list.map((m) => m.advisory.cve ?? m.advisory.id).sort();
    const v = list[0].tech.version;
    out.push({
      confidence: 'LOW',
      refs: [...ids.slice(0, 15).map((x) => ({ type: 'CVE', value: x })), { type: 'KEV', value: `CISA KEV · ${ids.length}` }],
      nf: {
        externalId: `intel:product:${product}`, ruleId: 'intel/needs-verification', severity: 'INFO',
        title: `Cần xác minh: ${name}${v ? ` ${v}` : ''} — ${ids.length} lỗ hổng đang bị khai thác (CISA KEV) liên quan tới sản phẩm này`,
        location: null, cve: null, cvss: null, kev: false, intelSource: 'CISA KEV', intelUpdatedAt: now(),
        evidence: [
          `Đã ghi nhận ${name}${v ? ` (phiên bản ${v}, chưa đủ chi tiết để so khớp)` : ' (không thấy phiên bản)'} qua ${list[0].tech.source_engine} · ${list[0].tech.source_kind}.`,
          'Đây KHÔNG phải kết luận tài sản có lỗ hổng: chỉ biết tên sản phẩm, chưa xác định phiên bản bị ảnh hưởng.',
          `CVE: ${ids.slice(0, 30).join(', ')}`,
          `EN: Needs verification — ${name} was observed but its version could not be compared. This is NOT a finding that the asset is vulnerable.`,
        ].join('\n'),
        recommendation: `Kiểm tra phiên bản ${name} đang chạy và đối chiếu với danh sách CVE ở trên.\n\nEN: Check the running ${name} version against the CVEs above.`,
      },
    });
  }
  return out;
}

export interface MatchOutcome { version: number; product: number; resolved: number; new_matches: number; skipped?: boolean }

/**
 * Recomputes matches for one asset of one org. `kevAdded` = advisory ids newly added to KEV in this sync
 * (emits `intel.kev_added` for the org when they match).
 */
export async function matchAsset(env: Pick<Env, 'DB'>, orgId: string, assetId: string, o: { kevAdded?: Set<string>; actor?: string } = {}): Promise<MatchOutcome> {
  const db = env.DB;
  const actor = o.actor ?? `engine:${INTEL_ENGINE}`;
  const asset = await db.prepare('SELECT id, project_id, name, archived_at FROM assets WHERE id = ? AND org_id = ?').bind(assetId, orgId)
    .first<{ id: string; project_id: string; name: string; archived_at: string | null }>();
  const zero: MatchOutcome = { version: 0, product: 0, resolved: 0, new_matches: 0 };
  if (!asset || asset.archived_at) return zero;
  const techs = (await db.prepare('SELECT id, product, name, version, source_engine, source_kind, evidence FROM asset_technologies WHERE org_id = ? AND asset_id = ?')
    .bind(orgId, assetId).all<TechRow>()).results;
  const products = [...new Set(techs.map((t) => t.product))].slice(0, 50);
  let advs: (AdvisoryRow & { match_product: string })[] = [];
  if (products.length) {
    advs = (await db.prepare(
      `SELECT a.*, p.product AS match_product FROM intel_advisory_products p JOIN intel_advisories a ON a.id = p.advisory_id
        WHERE p.product IN (${products.map(() => '?').join(',')}) ORDER BY a.id LIMIT 3000`,
    ).bind(...products).all<AdvisoryRow & { match_product: string }>()).results;
  }
  const cands = advs.map((a) => decideMatch(a, a.match_product, techs)).filter((x): x is MatchCandidate => !!x);

  const prior = (await db.prepare('SELECT id, advisory_id, match_type, observed_version, finding_id FROM intel_matches WHERE org_id = ? AND asset_id = ?')
    .bind(orgId, assetId).all<{ id: string; advisory_id: string; match_type: string; observed_version: string | null; finding_id: string | null }>()).results;
  const priorKey = new Set(prior.map((p) => `${p.advisory_id}|${p.match_type}|${p.observed_version ?? ''}`));
  const curKey = new Set(cands.map((m) => `${m.advisory.id}|${m.type}|${m.tech.version ?? ''}`));
  const unchanged = priorKey.size === curKey.size && [...curKey].every((k) => priorKey.has(k)) && prior.every((p) => !!p.finding_id);
  if (unchanged && !(o.kevAdded?.size && cands.some((m) => o.kevAdded!.has(m.advisory.id)))) {
    return { ...zero, version: cands.filter((c) => c.type === 'VERSION').length, product: cands.filter((c) => c.type === 'PRODUCT').length, skipped: true };
  }
  const sourceId = await engineSource(db, orgId, INTEL_ENGINE);
  const openIntel = (await db.prepare(`SELECT id, fingerprint, status FROM findings WHERE org_id = ? AND asset_id = ? AND source_id = ?`)
    .bind(orgId, assetId, sourceId).all<{ id: string; fingerprint: string; status: string }>()).results;

  const built = buildFindings(cands);
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  const fpToFinding = new Map<string, string>();
  if (built.length) {
    const body = JSON.stringify(built.map((b) => [b.nf.externalId, b.nf.severity, b.nf.title]));
    const out = await ingest({
      db, orgId, sourceId, actor, actorLabel: 'Intel match', format: 'JSON',
      idempotencyKey: `intel:${assetId}:${Date.now()}:${newId('k').slice(-6)}`, bodySha256: await sha256Hex(body), bytes: body.length,
      prepare: () => ({ assetId, projectId: asset.project_id, findings: built.map((b) => b.nf) }),
    });
    built.forEach((b, i) => {
      const fid = out.findingIds[i];
      if (!fid) return;
      fpToFinding.set(b.nf.externalId!, fid);
      stmts.push(db.prepare(`UPDATE findings SET engine_id = ?, category = 'INTEL', confidence = ?, refs = ? WHERE id = ? AND org_id = ? AND source_id = ?`)
        .bind(INTEL_ENGINE, b.confidence, JSON.stringify(b.refs), fid, orgId, sourceId));
    });
  }
  // Findings no longer supported by any match → RESOLVED (not VERIFIED_FIXED: nothing was rescanned for the CVE itself).
  const currentFps = new Set(await Promise.all(built.map((b) => fingerprintOf({ externalId: b.nf.externalId, title: b.nf.title, severity: b.nf.severity }))));
  const stale = openIntel.filter((f) => OPEN.includes(f.status) && !currentFps.has(f.fingerprint));
  for (const f of stale) {
    stmts.push(db.prepare(`UPDATE findings SET status = 'RESOLVED', updated_at = ? WHERE id = ? AND org_id = ? AND source_id = ?`).bind(t, f.id, orgId, sourceId));
    stmts.push(db.prepare(`INSERT INTO finding_events (id, org_id, finding_id, actor, kind, from_value, to_value, note, at) VALUES (?,?,?,?, 'STATUS', ?, 'RESOLVED', ?, ?)`)
      .bind(newId('fev'), orgId, f.id, actor, f.status, 'intel: no longer matches the observed technology', t));
  }
  if (stale.length) {
    stmts.push(auditStmt(db, { orgId, actor, actorLabel: 'Intel match', action: 'finding.status', objectType: 'asset', objectId: assetId,
      meta: { intel_resolved: stale.length } }));
  }

  // intel_matches mirror (per org).
  const keep = new Set(cands.map((m) => m.advisory.id));
  for (const p of prior) if (!keep.has(p.advisory_id)) stmts.push(db.prepare('DELETE FROM intel_matches WHERE id = ? AND org_id = ?').bind(p.id, orgId));
  let fresh = 0;
  for (const m of cands) {
    const ext = m.type === 'VERSION' ? `intel:${m.advisory.id}:${m.product}` : `intel:product:${m.product}`;
    const fid = fpToFinding.get(ext) ?? null;
    const wasThere = prior.some((p) => p.advisory_id === m.advisory.id && p.match_type === m.type);
    if (!wasThere) fresh++;
    stmts.push(db.prepare(
      `INSERT INTO intel_matches (id, org_id, project_id, asset_id, advisory_id, product, tech_id, observed_version, match_type, confidence, finding_id, first_seen_at, last_seen_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (org_id, asset_id, advisory_id) DO UPDATE SET product = excluded.product, tech_id = excluded.tech_id, observed_version = excluded.observed_version,
         match_type = excluded.match_type, confidence = excluded.confidence, finding_id = COALESCE(excluded.finding_id, intel_matches.finding_id),
         project_id = excluded.project_id, last_seen_at = excluded.last_seen_at`,
    ).bind(newId('imt'), orgId, asset.project_id, assetId, m.advisory.id, m.product, m.tech.id, m.tech.version, m.type, m.type === 'VERSION' ? 'MEDIUM' : 'LOW', fid, t, t));
    const vid = m.advisory.cve ?? m.advisory.id;
    const name = catalogByKey(m.product)?.name ?? m.tech.name;
    if (m.type === 'VERSION' && !wasThere) {
      const sev = intelSeverity(m.advisory.cvss, m.advisory.kev === 1);
      stmts.push(emitEventStmt(db, {
        orgId, kind: 'intel.match', severity: sev, title: `${vid} khớp ${name} ${m.tech.version} trên ${asset.name}`,
        body: m.fixed ? `Nâng cấp lên ${m.fixed} hoặc mới hơn.` : null, objectType: 'finding', objectId: fid, assetId,
        data: { advisory_id: m.advisory.id, cve: m.advisory.cve, kev: m.advisory.kev === 1, epss: m.advisory.epss, cvss: m.advisory.cvss, product: m.product,
          version: m.tech.version, match_type: 'VERSION', title_en: `${vid} matches ${name} ${m.tech.version} on ${asset.name}` },
        dedupeKey: `intel.match:${assetId}:${m.advisory.id}`,
      }));
    }
    if (o.kevAdded?.has(m.advisory.id)) {
      stmts.push(emitEventStmt(db, {
        orgId, kind: 'intel.kev_added', severity: m.type === 'VERSION' ? 'HIGH' : 'MEDIUM',
        title: m.type === 'VERSION' ? `CISA KEV mới: ${vid} ảnh hưởng ${name} ${m.tech.version} (${asset.name})` : `CISA KEV mới cho ${name} — cần xác minh phiên bản (${asset.name})`,
        objectType: 'advisory', objectId: m.advisory.id, assetId,
        data: { advisory_id: m.advisory.id, cve: m.advisory.cve, product: m.product, match_type: m.type, needs_verification: m.type === 'PRODUCT',
          title_en: m.type === 'VERSION' ? `New CISA KEV ${vid} affects ${name} ${m.tech.version} (${asset.name})` : `New CISA KEV for ${name} — needs version verification (${asset.name})` },
        dedupeKey: `kev:${m.advisory.id}`,
      }));
    }
  }
  await runChunked(db, stmts);
  return { version: cands.filter((c) => c.type === 'VERSION').length, product: cands.filter((c) => c.type === 'PRODUCT').length, resolved: stale.length, new_matches: fresh };
}

/** Re-matches assets holding any of `products` (all assets with technologies when omitted). Capped per call. */
export async function rematch(env: Pick<Env, 'DB'>, o: { products?: string[]; kevAdded?: Set<string>; cap?: number } = {}): Promise<{ assets: number; version: number; product: number; resolved: number }> {
  const db = env.DB;
  const cap = o.cap ?? 200;
  let rows: { org_id: string; asset_id: string }[];
  if (o.products) {
    if (!o.products.length) return { assets: 0, version: 0, product: 0, resolved: 0 };
    const ps = o.products.slice(0, 200);
    rows = (await db.prepare(`SELECT DISTINCT t.org_id, t.asset_id FROM asset_technologies t JOIN organizations o ON o.id = t.org_id AND o.status = 'ACTIVE'
                               WHERE t.product IN (${ps.map(() => '?').join(',')}) LIMIT ?`).bind(...ps, cap).all<{ org_id: string; asset_id: string }>()).results;
  } else {
    rows = (await db.prepare(`SELECT DISTINCT t.org_id, t.asset_id FROM asset_technologies t JOIN organizations o ON o.id = t.org_id AND o.status = 'ACTIVE' LIMIT ?`)
      .bind(cap).all<{ org_id: string; asset_id: string }>()).results;
  }
  const tot = { assets: 0, version: 0, product: 0, resolved: 0 };
  for (const r of rows) {
    try {
      const m = await matchAsset(env, r.org_id, r.asset_id, { kevAdded: o.kevAdded });
      tot.assets++; tot.version += m.version; tot.product += m.product; tot.resolved += m.resolved;
    } catch (e) { console.error('intel rematch failed', r.asset_id, e instanceof Error ? e.message : String(e)); }
  }
  return tot;
}

/* ---------------- tenant read models ---------------- */
export function advisoryView(a: AdvisoryRow) {
  return {
    id: a.id, cve: a.cve, aliases: parseJson<string[]>(a.aliases, []), sources: parseJson<string[]>(a.sources, []), title: a.title, summary: a.summary,
    vendor: a.vendor, product_name: a.product_name, kev: a.kev === 1, kev_date_added: a.kev_date_added, kev_due_date: a.kev_due_date,
    kev_ransomware: a.kev_ransomware === 1, kev_action: a.kev_action, epss: a.epss, epss_percentile: a.epss_percentile, cvss: a.cvss,
    published_at: a.published_at, modified_at: a.modified_at, affected: parseJson<Affected[]>(a.affected, []),
  };
}

/** "Tin bảo mật mới / Security news": KEV entries relevant to the org's observed tech + general high-signal KEV (marked not matched). */
export async function securityNews(db: D1Database, org: OrgContext, o: { days?: number; limit?: number } = {}) {
  const days = Math.min(365, Math.max(1, o.days ?? 30));
  const limit = Math.min(50, Math.max(1, o.limit ?? 20));
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const pf = projectFilter(org, 'm.project_id');
  const relevant = (await db.prepare(
    `SELECT a.*, MAX(CASE WHEN m.match_type = 'VERSION' THEN 1 ELSE 0 END) AS version_match, COUNT(DISTINCT m.asset_id) AS asset_count
       FROM intel_matches m JOIN intel_advisories a ON a.id = m.advisory_id
      WHERE m.org_id = ? AND ${pf.sql} AND a.kev = 1
      GROUP BY a.id ORDER BY version_match DESC, a.kev_date_added DESC, a.id LIMIT ?`,
  ).bind(org.orgId, ...pf.binds, limit).all<AdvisoryRow & { version_match: number; asset_count: number }>()).results;
  const exclude = relevant.map((r) => r.id);
  const general = (await db.prepare(
    `SELECT * FROM intel_advisories WHERE kev = 1 AND kev_date_added >= ? ${exclude.length ? `AND id NOT IN (${exclude.map(() => '?').join(',')})` : ''}
      ORDER BY kev_ransomware DESC, COALESCE(epss, 0) DESC, kev_date_added DESC, id LIMIT ?`,
  ).bind(cutoff, ...exclude, limit).all<AdvisoryRow>()).results;
  return {
    days,
    relevant: relevant.map((a) => ({ ...advisoryView(a), matched: true, match_type: a.version_match ? 'VERSION' : 'PRODUCT', needs_verification: !a.version_match, asset_count: a.asset_count })),
    general: general.map((a) => ({ ...advisoryView(a), matched: false, match_type: null, needs_verification: false, asset_count: 0 })),
  };
}
