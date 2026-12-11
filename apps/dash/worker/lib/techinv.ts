// S4 technology inventory (owner: intel agent). Turns engine evidence into `asset_technologies` rows.
//
// Sources (no new network traffic — only what engines already observed):
//   - http_config: summary.tech = { headers: {server, x-powered-by, x-generator, x-aspnet-version}, meta_generator, cookie_names }
//   - nuclei_safe: findings whose evidence carries {template_id, matcher, extracted} (tech-detect / *-detect templates)
//   - zap_baseline: alerts 10036 (Server version leak) and 10037 (X-Powered-By leak) evidence strings
// Rule: a version is stored ONLY when it appears literally in the observed string. Cookies never yield versions.
import { redact } from './redact';
import { id as newId, now } from './util';

/* ---------------- product catalogue ---------------- */
export interface CatalogEntry {
  key: string;
  name: string;
  /** Lower-case tokens seen in banners / nuclei matcher names / generator tags. */
  aliases: string[];
  /** CISA KEV [vendorProject, product prefix] pairs, lower-case. */
  kev?: [string, string][];
  /** NVD CPE `vendor:product` pairs. */
  cpe?: string[];
  /** OSV package for ecosystem queries. */
  osv?: { ecosystem: string; name: string };
}

export const CATALOG: CatalogEntry[] = [
  { key: 'apache_http_server', name: 'Apache HTTP Server', aliases: ['apache', 'apache httpd', 'httpd', 'apache-http-server'], kev: [['apache', 'http server']], cpe: ['apache:http_server'] },
  { key: 'apache_tomcat', name: 'Apache Tomcat', aliases: ['tomcat', 'apache tomcat', 'apache-tomcat', 'apache-coyote'], kev: [['apache', 'tomcat']], cpe: ['apache:tomcat'] },
  { key: 'nginx', name: 'nginx', aliases: ['nginx'], kev: [['f5', 'nginx'], ['nginx', 'nginx']], cpe: ['f5:nginx', 'nginx:nginx'] },
  { key: 'openresty', name: 'OpenResty', aliases: ['openresty'], cpe: ['openresty:openresty'] },
  { key: 'microsoft_iis', name: 'Microsoft IIS', aliases: ['microsoft-iis', 'iis', 'microsoft iis'], kev: [['microsoft', 'internet information services']], cpe: ['microsoft:internet_information_services'] },
  { key: 'php', name: 'PHP', aliases: ['php'], kev: [['php', 'php']], cpe: ['php:php'] },
  { key: 'openssl', name: 'OpenSSL', aliases: ['openssl'], kev: [['openssl', 'openssl']], cpe: ['openssl:openssl'] },
  { key: 'aspnet', name: 'ASP.NET', aliases: ['asp.net', 'aspnet', 'asp.net mvc'], kev: [['microsoft', 'asp.net'], ['microsoft', '.net framework']], cpe: ['microsoft:asp.net', 'microsoft:.net_framework'] },
  { key: 'wordpress', name: 'WordPress', aliases: ['wordpress', 'wp'], kev: [['wordpress', 'wordpress']], cpe: ['wordpress:wordpress'] },
  { key: 'drupal', name: 'Drupal', aliases: ['drupal'], kev: [['drupal', 'drupal']], cpe: ['drupal:drupal'], osv: { ecosystem: 'Packagist', name: 'drupal/core' } },
  { key: 'joomla', name: 'Joomla!', aliases: ['joomla', 'joomla!'], kev: [['joomla', 'joomla']], cpe: ['joomla:joomla\\!'] },
  { key: 'express', name: 'Express', aliases: ['express', 'expressjs'], cpe: ['expressjs:express'], osv: { ecosystem: 'npm', name: 'express' } },
  { key: 'nextjs', name: 'Next.js', aliases: ['next.js', 'nextjs', 'next-js'], cpe: ['vercel:next.js'], osv: { ecosystem: 'npm', name: 'next' } },
  { key: 'laravel', name: 'Laravel', aliases: ['laravel'], kev: [['laravel', 'laravel']], cpe: ['laravel:laravel'], osv: { ecosystem: 'Packagist', name: 'laravel/framework' } },
  { key: 'django', name: 'Django', aliases: ['django'], cpe: ['djangoproject:django'], osv: { ecosystem: 'PyPI', name: 'django' } },
  { key: 'jetty', name: 'Eclipse Jetty', aliases: ['jetty'], cpe: ['eclipse:jetty'], osv: { ecosystem: 'Maven', name: 'org.eclipse.jetty:jetty-server' } },
  { key: 'litespeed', name: 'LiteSpeed', aliases: ['litespeed'], cpe: ['litespeedtech:litespeed_web_server'] },
  { key: 'confluence', name: 'Atlassian Confluence', aliases: ['confluence', 'atlassian-confluence'], kev: [['atlassian', 'confluence']], cpe: ['atlassian:confluence_server', 'atlassian:confluence_data_center'] },
  { key: 'ms_exchange', name: 'Microsoft Exchange', aliases: ['microsoft-exchange', 'exchange', 'outlook-web-app'], kev: [['microsoft', 'exchange server']], cpe: ['microsoft:exchange_server'] },
  { key: 'java_servlet', name: 'Java Servlet container', aliases: [] },
  { key: 'classic_asp', name: 'Classic ASP', aliases: [] },
  { key: 'codeigniter', name: 'CodeIgniter', aliases: ['codeigniter'], cpe: ['codeigniter:codeigniter'], osv: { ecosystem: 'Packagist', name: 'codeigniter4/framework' } },
  { key: 'cakephp', name: 'CakePHP', aliases: ['cakephp'], cpe: ['cakephp:cakephp'], osv: { ecosystem: 'Packagist', name: 'cakephp/cakephp' } },
];
const BY_ALIAS = new Map<string, CatalogEntry>();
for (const e of CATALOG) { BY_ALIAS.set(e.key, e); for (const a of e.aliases) BY_ALIAS.set(a, e); }
export const catalogByKey = (k: string) => CATALOG.find((e) => e.key === k) ?? null;

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9.+-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/** Canonical product for an observed name. Unknown names keep a slug key (never collides with KEV fallback keys, which contain ':'). */
export function canonicalProduct(name: string): { key: string; name: string; entry: CatalogEntry | null } {
  const n = name.trim().toLowerCase();
  const e = BY_ALIAS.get(n) ?? BY_ALIAS.get(n.replace(/[_\s]+/g, '-')) ?? null;
  return e ? { key: e.key, name: e.name, entry: e } : { key: slug(n) || 'unknown', name: name.trim().slice(0, 80), entry: null };
}

/** Product key for a KEV (vendorProject, product) pair: catalogue key, else `vendor:product` (never matches a banner). */
export function kevProductKey(vendor: string, product: string): string {
  const v = vendor.trim().toLowerCase();
  const p = product.trim().toLowerCase();
  for (const e of CATALOG) for (const [kv, kp] of e.kev ?? []) if (v === kv && p.startsWith(kp)) return e.key;
  return `${slug(v)}:${slug(p)}`;
}

/** Product key for an NVD CPE vendor:product, or null when not in the catalogue. */
export function cpeProductKey(vendor: string, product: string): string | null {
  const k = `${vendor}:${product}`.toLowerCase();
  for (const e of CATALOG) if ((e.cpe ?? []).some((c) => c.toLowerCase() === k)) return e.key;
  return null;
}

/** Product key for an OSV package (ecosystem + name), or null. */
export function osvProductKey(ecosystem: string, name: string): string | null {
  for (const e of CATALOG) if (e.osv && e.osv.ecosystem.toLowerCase() === ecosystem.toLowerCase() && e.osv.name.toLowerCase() === name.toLowerCase()) return e.key;
  return null;
}

/* ---------------- versions ---------------- */
const VERSION_RE = /^v?(\d+(?:\.\d+)*[a-z]?(?:[-+][0-9a-z.-]+)?)$/i;

/** Literal version token or null. Never invents one. */
export function cleanVersion(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = VERSION_RE.exec(v.trim());
  return m ? m[1].slice(0, 40) : null;
}

/** True when a version has ≥ 2 numeric components (e.g. "2.4"), so range comparison is meaningful. */
export function isPreciseVersion(v: string | null | undefined): boolean {
  const c = cleanVersion(v);
  return !!c && /^\d+\.\d+/.test(c);
}

function tokens(core: string): (number | string)[] {
  return (core.match(/\d+|[a-z]+/gi) ?? []).map((t) => (/^\d+$/.test(t) ? Number(t) : t.toLowerCase()));
}

/** Compares two version strings (numeric components, letter suffixes > none, pre-release < release). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => { const m = /^v?([^-+]*)(?:-([^+]*))?/.exec(v.trim()) ?? ['', v, undefined]; return { core: m[1] ?? '', pre: m[2] ?? null }; };
  const A = split(a), B = split(b);
  const ta = tokens(A.core), tb = tokens(B.core);
  const n = Math.max(ta.length, tb.length);
  for (let i = 0; i < n; i++) {
    const x = ta[i], y = tb[i];
    if (x === undefined) return typeof y === 'number' && y === 0 && tb.slice(i).every((z) => z === 0) ? 0 : -1;
    if (y === undefined) return typeof x === 'number' && x === 0 && ta.slice(i).every((z) => z === 0) ? 0 : 1;
    if (typeof x === 'number' && typeof y === 'number') { if (x !== y) return x < y ? -1 : 1; continue; }
    if (typeof x === 'number') return 1;   // 1.1.1.0 vs 1.1.1a: numeric component sorts after a letter suffix
    if (typeof y === 'number') return -1;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (A.pre && !B.pre) return -1;
  if (!A.pre && B.pre) return 1;
  if (A.pre && B.pre) return A.pre < B.pre ? -1 : A.pre > B.pre ? 1 : 0;
  return 0;
}

export interface VersionRange { gte?: string; gt?: string; lt?: string; lte?: string; eq?: string }
export interface Affected { product: string; ecosystem?: string; package?: string; ranges: VersionRange[] }

export function inRange(v: string, r: VersionRange): boolean {
  if (r.eq !== undefined) return compareVersions(v, r.eq) === 0;
  if (r.gte !== undefined && r.gte !== '0' && compareVersions(v, r.gte) < 0) return false;
  if (r.gt !== undefined && compareVersions(v, r.gt) <= 0) return false;
  if (r.lt !== undefined && compareVersions(v, r.lt) >= 0) return false;
  if (r.lte !== undefined && compareVersions(v, r.lte) > 0) return false;
  // A range with no bounds at all is "every version": never used for a VERSION match claim.
  return r.gte !== undefined || r.gt !== undefined || r.lt !== undefined || r.lte !== undefined;
}

/** Smallest fixed version (`lt`) among ranges that contain v; for upgrade advice. */
export function fixedVersionFor(v: string, ranges: VersionRange[]): string | null {
  const fixes = ranges.filter((r) => inRange(v, r) && r.lt).map((r) => r.lt!).sort(compareVersions);
  return fixes[0] ?? null;
}

/* ---------------- parsing observations ---------------- */
export interface TechObservation {
  product: string; name: string; version: string | null; ecosystem: string | null; package: string | null;
  source_kind: string; evidence: string;
}

function obs(name: string, version: string | null, kind: string, evidence: string): TechObservation {
  const c = canonicalProduct(name);
  return {
    product: c.key, name: c.name, version: cleanVersion(version), ecosystem: c.entry?.osv?.ecosystem ?? null, package: c.entry?.osv?.name ?? null,
    source_kind: kind, evidence: (redact(evidence, 200) ?? '').slice(0, 200),
  };
}

/**
 * Parses a banner like "Apache/2.4.41 (Ubuntu) OpenSSL/1.1.1f PHP/7.4.3" or "Next.js 14.1.0" or "WordPress 6.4.2".
 * Comments in parentheses are ignored (an OS name is not a product version).
 */
export function parseBanner(raw: string, kind: string, label: string): TechObservation[] {
  const s = raw.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!s) return [];
  const out: TechObservation[] = [];
  const ev = `${label}: ${raw.trim().slice(0, 160)}`;
  const slash = [...s.matchAll(/([A-Za-z][A-Za-z0-9._!+-]*)\/(v?\d[0-9A-Za-z.+-]*)/g)];
  if (slash.length) {
    for (const m of slash.slice(0, 5)) out.push(obs(m[1], m[2], kind, ev));
    return out;
  }
  // "Name 1.2.3" or "Name" (generator tags, X-Powered-By: Express, Server: nginx); comma lists ("PHP, ASP.NET").
  for (const part of s.split(/\s*,\s*/).slice(0, 5)) {
    const m = /^([A-Za-z][A-Za-z0-9._!+-]*(?: [A-Za-z][A-Za-z0-9._!+-]*)*?)(?:\s+v?(\d+(?:\.\d+)*[a-z]?))?(?:\s+[-–|;:].*)?$/.exec(part);
    if (m && m[1].trim()) out.push(obs(m[1].trim(), m[2] ?? null, kind, ev));
  }
  return out;
}

/** Cookie names that reveal a framework (product only — cookies never reveal versions). */
const COOKIE_RULES: [RegExp, string][] = [
  [/^PHPSESSID$/i, 'php'], [/^JSESSIONID$/i, 'java_servlet'], [/^ASP\.NET_SessionId$/i, 'aspnet'], [/^\.AspNetCore\./i, 'aspnet'],
  [/^ASPSESSIONID/i, 'classic_asp'], [/^laravel_session$/i, 'laravel'], [/^csrftoken$/i, 'django'], [/^connect\.sid$/i, 'express'],
  [/^wordpress_(logged_in_)?[0-9a-f]{32}$/i, 'wordpress'], [/^wp-settings-/i, 'wordpress'], [/^ci_session$/i, 'codeigniter'],
  [/^CAKEPHP$/i, 'cakephp'], [/^S?SESS[0-9a-f]{32}$/i, 'drupal'],
];

export function cookieProducts(names: string[]): TechObservation[] {
  const out = new Map<string, TechObservation>();
  for (const n of names.slice(0, 30)) {
    for (const [re, key] of COOKIE_RULES) {
      if (re.test(n) && !out.has(key)) {
        const e = catalogByKey(key)!;
        out.set(key, { product: key, name: e.name, version: null, ecosystem: null, package: null, source_kind: 'cookie', evidence: `Set-Cookie name: ${n.slice(0, 60)}` });
      }
    }
  }
  return [...out.values()];
}

/* ---------------- extraction from engine results ---------------- */
interface ResultLike {
  status: string;
  summary: Record<string, unknown>;
  findings: { rule_id: string; evidence?: { kind: string; data: Record<string, unknown> }[] }[];
}

export function extractObservations(engineId: string, result: ResultLike): TechObservation[] | null {
  const out: TechObservation[] = [];
  if (engineId === 'http_config') {
    const tech = result.summary.tech as { headers?: Record<string, unknown>; meta_generator?: unknown; cookie_names?: unknown } | undefined;
    if (!tech || typeof tech !== 'object') return null; // older engine version: nothing observed, keep existing rows
    const h = tech.headers ?? {};
    const hdr = (k: string) => (typeof h[k] === 'string' ? (h[k] as string) : null);
    for (const [k, kind] of [['server', 'header:server'], ['x-powered-by', 'header:x-powered-by'], ['x-generator', 'header:x-generator']] as const) {
      const v = hdr(k);
      if (v) out.push(...parseBanner(v, kind, k));
    }
    const asp = hdr('x-aspnet-version');
    if (asp) out.push(obs('asp.net', asp, 'header:x-aspnet-version', `x-aspnet-version: ${asp.slice(0, 40)}`));
    if (typeof tech.meta_generator === 'string' && tech.meta_generator) out.push(...parseBanner(tech.meta_generator, 'meta:generator', 'meta generator'));
    if (Array.isArray(tech.cookie_names)) out.push(...cookieProducts(tech.cookie_names.filter((x): x is string => typeof x === 'string')));
    return out;
  }
  if (engineId === 'nuclei_safe') {
    for (const f of result.findings) {
      for (const e of f.evidence ?? []) {
        const tid = typeof e.data.template_id === 'string' ? e.data.template_id : '';
        if (!/(^tech-detect$|-detect$|-version$|^tech-)/i.test(tid)) continue;
        const extracted = Array.isArray(e.data.extracted) ? e.data.extracted.filter((x): x is string => typeof x === 'string') : [];
        const matcher = typeof e.data.matcher === 'string' ? e.data.matcher : '';
        const baseName = matcher || tid.replace(/-(detect|version)$/i, '');
        const withSlash = extracted.flatMap((x) => parseBanner(x, 'nuclei', `nuclei ${tid}`)).filter((o) => o.version);
        if (withSlash.length) { out.push(...withSlash); continue; }
        // Extracted bare version ("2.4.49") for a *-detect/*-version template names the product by template.
        const bare = extracted.map((x) => cleanVersion(x)).find((x) => !!x) ?? null;
        if (baseName) out.push(obs(baseName, bare, 'nuclei', `nuclei ${tid}${matcher ? `:${matcher}` : ''}${bare ? ` → ${bare}` : ''}`));
      }
    }
    return out;
  }
  if (engineId === 'zap_baseline') {
    for (const f of result.findings) {
      const plugin = f.rule_id.replace(/^ZAP-/, '');
      if (plugin !== '10036' && plugin !== '10037') continue;
      for (const e of f.evidence ?? []) {
        const v = typeof e.data.evidence === 'string' ? e.data.evidence : '';
        if (!v) continue;
        const val = v.replace(/^\s*(server|x-powered-by)\s*:\s*/i, '');
        out.push(...parseBanner(val, 'zap', plugin === '10036' ? 'server' : 'x-powered-by'));
      }
    }
    return out;
  }
  return null; // engine does not report technologies
}

/**
 * Replaces this engine's observations for the asset (rows the engine no longer reports are removed so an
 * upgraded server does not keep matching its old version). Returns true when anything changed.
 */
export async function recordTechnologies(db: D1Database, a: {
  orgId: string; projectId: string; assetId: string; engineId: string; runId: string; observations: TechObservation[];
}): Promise<boolean> {
  const t = now();
  const prior = (await db.prepare('SELECT id, source_kind, product, version FROM asset_technologies WHERE org_id = ? AND asset_id = ? AND source_engine = ?')
    .bind(a.orgId, a.assetId, a.engineId).all<{ id: string; source_kind: string; product: string; version: string | null }>()).results;
  const seen = new Set<string>();
  const stmts: D1PreparedStatement[] = [];
  let changed = false;
  for (const o of a.observations.slice(0, 50)) {
    const k = `${o.source_kind}|${o.product}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const p = prior.find((x) => x.source_kind === o.source_kind && x.product === o.product);
    if (!p || p.version !== o.version) changed = true;
    stmts.push(db.prepare(
      `INSERT INTO asset_technologies (id, org_id, project_id, asset_id, product, name, version, ecosystem, package, source_engine, source_kind, evidence, evidence_ref, first_seen_at, last_seen_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (org_id, asset_id, source_engine, source_kind, product) DO UPDATE SET
         version = excluded.version, name = excluded.name, evidence = excluded.evidence, evidence_ref = excluded.evidence_ref,
         project_id = excluded.project_id, last_seen_at = excluded.last_seen_at`,
    ).bind(newId('tec'), a.orgId, a.projectId, a.assetId, o.product, o.name, o.version, o.ecosystem, o.package, a.engineId, o.source_kind,
      o.evidence, a.runId, t, t));
  }
  for (const p of prior) {
    if (!seen.has(`${p.source_kind}|${p.product}`)) {
      changed = true;
      stmts.push(db.prepare('DELETE FROM asset_technologies WHERE id = ? AND org_id = ?').bind(p.id, a.orgId));
    }
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return changed;
}
