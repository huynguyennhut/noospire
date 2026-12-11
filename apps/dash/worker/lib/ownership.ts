// OWNER: assets agent (round 3). Asset identity, ownership proofs and their effect on assets.
//
// Rules (docs/PLATFORM_API.md S2):
// - DOMAIN identifier = registrable hostname (e.g. acme.vn, acme.com.vn). A DOMAIN is a DNS zone and
//   can only be proven with DNS TXT at `_noospire-challenge.<domain>`; that proof makes every
//   SUBDOMAIN / WEB / API asset whose host is the domain or a name under it INHERITED.
// - HTTP_FILE / HTML_META (and DNS TXT on a non-DOMAIN asset) prove only the exact host. Other
//   assets with exactly the same host (e.g. an API on the proven website's host) become INHERITED;
//   parent domains never do.
// - IP_ADDRESS and CERTIFICATE assets are inventory only: they stay UNVERIFIED and no ownership
//   proof can be started for them. Assessments never target an IP directly; a later slice may
//   derive ownership from a verified domain that resolves to the address.
// - A proof counts only while its asset is not archived and the asset's current host still equals
//   the proven hostname (changing an identifier revokes its proofs).
// - Matching is exact: TXT value == `noospire-verification=<token>`, file body (trimmed) == token,
//   meta content == token, meta read only from <head> of ≤ 256 KB, comments ignored.
import type { AssetType, Env } from './types';
import {
  UnsafeTargetError, assertPublicHostname, dohResolve, isPublicIP, normalizeHost, parseIPv4, safeFetch, txtValues,
  type Resolver,
} from './net';
import { auditStmt } from './audit';
import { HttpError } from './errors';
import { addDays, id as newId, now } from './util';
import { emitEventStmt } from './events'; // S5

export const ALL_ASSET_TYPES = ['WEB', 'API', 'MOBILE_APP', 'REPOSITORY', 'CONTAINER', 'SERVER',
  'DOMAIN', 'SUBDOMAIN', 'IP_ADDRESS', 'CERTIFICATE'] as const;
export type OwnershipMethod = 'DNS_TXT' | 'HTTP_FILE' | 'HTML_META' | 'ADMIN_ATTESTATION';
/** Recorded by a platform SUPERADMIN from a written/meeting authorization; never offered to tenants. */
export const ATTESTATION: OwnershipMethod = 'ADMIN_ATTESTATION';
export const ATTESTATION_MAX_DAYS = 365;
export const OWNERSHIP_METHODS: OwnershipMethod[] = ['DNS_TXT', 'HTTP_FILE', 'HTML_META']; // tenant-selectable
export const CHALLENGE_LABEL = '_noospire-challenge';
export const RECHECK_DAYS = 7;
export const CHECKS_PER_HOUR = 10;
const META_MAX_BYTES = 256 * 1024;

/** Network dependencies; tests replace them (never real DNS/HTTP in tests). */
export const netDeps: { resolve: Resolver; fetchImpl?: typeof fetch } = { resolve: dohResolve };

// ---------- Registrable domain (small public-suffix subset) ----------
// Multi-label public suffixes we accept as "registry" level; hosting platforms where every
// customer gets a subdomain are listed too, so `github.io` itself can never be a DOMAIN.
const MULTI_SUFFIXES = new Set([
  'com.vn', 'net.vn', 'org.vn', 'edu.vn', 'gov.vn', 'ac.vn', 'info.vn', 'biz.vn', 'name.vn', 'pro.vn', 'health.vn', 'int.vn', 'id.vn', 'io.vn',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'co.kr', 'or.kr', 'ac.kr', 'go.kr',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'com.hk', 'org.hk', 'edu.hk', 'gov.hk', 'com.tw', 'org.tw', 'edu.tw', 'gov.tw',
  'com.sg', 'edu.sg', 'gov.sg', 'org.sg', 'net.sg', 'com.my', 'edu.my', 'gov.my', 'org.my',
  'co.id', 'or.id', 'ac.id', 'go.id', 'web.id', 'com.ph', 'edu.ph', 'gov.ph', 'co.th', 'ac.th', 'go.th', 'in.th', 'or.th',
  'com.kh', 'edu.kh', 'gov.kh', 'com.la', 'com.mm',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'co.nz', 'org.nz', 'govt.nz', 'ac.nz', 'co.za', 'org.za', 'gov.za', 'ac.za',
  'com.br', 'org.br', 'gov.br', 'com.mx', 'org.mx', 'gob.mx', 'com.ar', 'com.co', 'com.tr', 'org.tr', 'gov.tr', 'edu.tr',
  // Shared hosting platforms (private section of the PSL)
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app', 'netlify.app', 'herokuapp.com', 'azurewebsites.net',
  'cloudfront.net', 'appspot.com', 'blogspot.com', 'firebaseapp.com', 'web.app', 'onrender.com', 'fly.dev', 'glitch.me',
  'web.core.windows.net', 'amazonaws.com', 'r2.dev', 'ngrok.io', 'ngrok-free.app', 'trycloudflare.com',
]);

/** The registrable domain of a public hostname, or null when the host is itself a public suffix. */
export function registrableDomain(host: string): string | null {
  const h = normalizeHost(host);
  const labels = h.split('.');
  if (labels.length < 2) return null;
  // Longest matching multi-label suffix wins (e.g. web.core.windows.net).
  for (let n = Math.min(4, labels.length); n >= 2; n--) {
    const suffix = labels.slice(-n).join('.');
    if (MULTI_SUFFIXES.has(suffix)) return labels.length > n ? labels.slice(-(n + 1)).join('.') : null;
  }
  return labels.slice(-2).join('.');
}

// ---------- Identifiers ----------
export class IdentifierError extends HttpError {
  constructor(code: string, message: string) {
    super(422, 'validation', message, [{ path: ['identifier'], message: code }]);
  }
}

function hostFromUrlish(s: string): string | null {
  const v = s.trim();
  if (!v) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return normalizeHost(u.hostname);
  } catch { return null; }
}

/** Host a hostful asset stands for (DOMAIN/SUBDOMAIN identifier, WEB/API URL host). */
export function assetHostname(type: string, identifier: string): string | null {
  if (type === 'DOMAIN' || type === 'SUBDOMAIN') return normalizeHost(identifier);
  if (type === 'WEB' || type === 'API') {
    const h = hostFromUrlish(identifier);
    if (!h || h.startsWith('[') || parseIPv4(h)) return null;
    return h;
  }
  return null;
}

/**
 * Validates + normalizes the identifier for the discovery/ownership kinds. Legacy kinds
 * (WEB, API, MOBILE_APP, …) keep their free-form identifiers (ownership validates hosts later).
 */
export function normalizeIdentifier(type: string, identifier: string): string {
  const raw = identifier.trim();
  const host = () => {
    try { return assertPublicHostname(raw); } catch (e) {
      throw new IdentifierError(e instanceof UnsafeTargetError ? e.code : 'bad_hostname', 'Invalid public hostname');
    }
  };
  switch (type) {
    case 'DOMAIN': {
      if (raw.startsWith('*.')) throw new IdentifierError('wildcard', 'Wildcards are not assets');
      const h = host();
      const reg = registrableDomain(h);
      if (!reg) throw new IdentifierError('public_suffix', 'A public suffix cannot be a domain asset');
      if (reg !== h) throw new IdentifierError('not_registrable', `Use the registrable domain (${reg}); add ${h} as a SUBDOMAIN`);
      return h;
    }
    case 'SUBDOMAIN': {
      if (raw.startsWith('*.')) throw new IdentifierError('wildcard', 'Wildcards are not assets');
      const h = host();
      const reg = registrableDomain(h);
      if (!reg || reg === h) throw new IdentifierError('not_subdomain', 'A subdomain must be a name under a registrable domain');
      return h;
    }
    case 'IP_ADDRESS': {
      const ip = raw.toLowerCase().replace(/^\[|\]$/g, '');
      if (!(parseIPv4(ip) || ip.includes(':'))) throw new IdentifierError('bad_ip', 'Not an IP address');
      if (!isPublicIP(ip)) throw new IdentifierError('private_ip', 'Only public IP addresses can be assets');
      return ip;
    }
    case 'CERTIFICATE': {
      const fp = raw.toLowerCase().replace(/^sha256[:=]/, '').replace(/[:\s]/g, '');
      if (!/^[0-9a-f]{64}$/.test(fp)) throw new IdentifierError('bad_fingerprint', 'Use the certificate SHA-256 fingerprint (64 hex)');
      return fp;
    }
    default:
      return raw;
  }
}

export const HOSTFUL_TYPES = new Set(['DOMAIN', 'SUBDOMAIN', 'WEB', 'API']);

/** Which proof methods an asset type accepts (DOMAIN = zone → DNS only). */
export function methodsFor(type: string): OwnershipMethod[] {
  if (type === 'DOMAIN') return ['DNS_TXT'];
  if (HOSTFUL_TYPES.has(type)) return OWNERSHIP_METHODS;
  return [];
}

// ---------- Instructions ----------
export interface Challenge { record?: { name: string; type: 'TXT'; value: string }; url?: string; meta?: string }

export function challengeFor(method: OwnershipMethod, hostname: string, token: string): Challenge {
  if (method === 'DNS_TXT') return { record: { name: `${CHALLENGE_LABEL}.${hostname}`, type: 'TXT', value: `noospire-verification=${token}` } };
  if (method === 'HTTP_FILE') return { url: `https://${hostname}/.well-known/noospire-verification.txt` };
  return { meta: `<meta name="noospire-verification" content="${token}">` };
}

export function instructionsFor(method: OwnershipMethod, hostname: string, token: string, scopeIsZone: boolean): { vi: string; en: string } {
  const ch = challengeFor(method, hostname, token);
  if (method === 'DNS_TXT') {
    return {
      vi: `Đăng nhập trang quản lý tên miền (nơi bạn mua tên miền hoặc Cloudflare), thêm bản ghi TXT tên "${ch.record!.name}" với giá trị "${ch.record!.value}". `
        + `Bản ghi có thể mất vài phút đến vài giờ để có hiệu lực. ${scopeIsZone ? `Cách này chứng minh toàn bộ ${hostname} và mọi tên miền con.` : `Cách này chỉ chứng minh đúng ${hostname}.`}`,
      en: `Sign in to your DNS provider and add a TXT record named "${ch.record!.name}" with value "${ch.record!.value}". `
        + `It can take minutes to hours to propagate. ${scopeIsZone ? `This proves all of ${hostname} and every subdomain.` : `This proves only ${hostname}.`}`,
    };
  }
  if (method === 'HTTP_FILE') {
    return {
      vi: `Tạo tệp văn bản tại ${ch.url} chỉ chứa đúng chuỗi "${token}" (không thêm gì khác). Tệp phải mở được trực tiếp, không chuyển hướng sang tên miền khác. Cách này chỉ chứng minh đúng ${hostname}.`,
      en: `Publish a text file at ${ch.url} containing exactly "${token}" (nothing else). It must load directly without redirecting to another host. This proves only ${hostname}.`,
    };
  }
  return {
    vi: `Thêm thẻ sau vào phần <head> của trang chủ https://${hostname}/ : ${ch.meta}. Cách này chỉ chứng minh đúng ${hostname}.`,
    en: `Add this tag inside <head> of the home page https://${hostname}/ : ${ch.meta}. This proves only ${hostname}.`,
  };
}

// ---------- Checks ----------
export interface CheckResult { ok: boolean; reason?: string; detail?: string }

/** Extracts `<meta name=… content=…>` pairs from the <head> of an HTML document (comments/scripts ignored). */
export function headMetaTags(html: string): { name: string; content: string }[] {
  let head = html.replace(/<!--[\s\S]*?(-->|$)/g, ' ');
  const end = head.search(/<\/head\s*>|<body[\s>]/i);
  if (end >= 0) head = head.slice(0, end);
  head = head.replace(/<(script|style|noscript|template)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ');
  const out: { name: string; content: string }[] = [];
  for (const m of head.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      const k = a[1].toLowerCase();
      if (!(k in attrs)) attrs[k] = a[3] ?? a[4] ?? a[5] ?? '';
    }
    if (attrs.name !== undefined && attrs.content !== undefined) out.push({ name: attrs.name.trim().toLowerCase(), content: attrs.content.trim() });
  }
  return out;
}

function netReason(e: unknown): CheckResult {
  if (e instanceof UnsafeTargetError) return { ok: false, reason: e.code === 'no_address' ? 'host_unresolvable' : 'unsafe_target', detail: e.message };
  const msg = e instanceof Error ? e.message : String(e);
  if (/timeout|abort/i.test(msg)) return { ok: false, reason: 'timeout', detail: 'The check timed out' };
  if (/^doh_/.test(msg)) return { ok: false, reason: 'dns_error', detail: 'DNS lookup failed' };
  return { ok: false, reason: 'unreachable', detail: 'Could not connect' };
}

export async function runCheck(method: OwnershipMethod, hostname: string, token: string): Promise<CheckResult> {
  const { resolve, fetchImpl } = netDeps;
  try {
    const host = assertPublicHostname(hostname);
    if (method === 'DNS_TXT') {
      const name = `${CHALLENGE_LABEL}.${host}`;
      const r = await resolve(name, 'TXT');
      if (r.status === 3) return { ok: false, reason: 'dns_no_record', detail: `${name} does not exist yet` };
      if (r.status !== 0) return { ok: false, reason: 'dns_error', detail: `DNS status ${r.status}` };
      const values = txtValues(r).map((v) => v.trim());
      if (!values.length) return { ok: false, reason: 'dns_no_record', detail: `No TXT record at ${name}` };
      if (values.includes(`noospire-verification=${token}`)) return { ok: true };
      return { ok: false, reason: 'dns_mismatch', detail: `${values.length} TXT value(s) found, none equal to the expected value` };
    }
    if (method === 'HTTP_FILE') {
      const r = await safeFetch(`https://${host}/.well-known/noospire-verification.txt`, { allowHosts: [host], maxBytes: 4096, timeoutMs: 10000, resolve, fetchImpl });
      if (r.stoppedAt) return { ok: false, reason: r.stoppedAt.reason === 'redirect_out_of_scope' ? 'redirect_out_of_scope' : 'too_many_redirects', detail: 'The file redirects away from this host' };
      if (r.status !== 200) return { ok: false, reason: 'http_status', detail: `HTTP ${r.status}` };
      if (r.body.trim() === token) return { ok: true };
      return { ok: false, reason: 'file_mismatch', detail: 'The file content is not exactly the token' };
    }
    const r = await safeFetch(`https://${host}/`, { allowHosts: [host], maxBytes: META_MAX_BYTES, timeoutMs: 10000, resolve, fetchImpl });
    if (r.stoppedAt) return { ok: false, reason: r.stoppedAt.reason === 'redirect_out_of_scope' ? 'redirect_out_of_scope' : 'too_many_redirects', detail: 'The home page redirects away from this host' };
    if (r.status !== 200) return { ok: false, reason: 'http_status', detail: `HTTP ${r.status}` };
    const tags = headMetaTags(r.body).filter((t) => t.name === 'noospire-verification');
    if (!tags.length) return { ok: false, reason: 'meta_not_found', detail: 'No noospire-verification meta tag in <head>' };
    if (tags.some((t) => t.content === token)) return { ok: true };
    return { ok: false, reason: 'meta_mismatch', detail: 'The meta tag content is not the expected token' };
  } catch (e) {
    return netReason(e);
  }
}

// ---------- Effect on assets ----------
interface AssetLite { id: string; type: string; identifier: string; verification_status: string; verified_via: string | null; archived_at: string | null }
interface ProofLite { id: string; asset_id: string; hostname: string; method: string; status: string; created_at: string; last_checked_at: string | null }

const under = (host: string, zone: string) => host === zone || host.endsWith(`.${zone}`);

/**
 * Recomputes verification_status / verified_via for every asset of an org from its ownership rows.
 * Returns the statements to run (caller batches them with its own writes) and the changed ids.
 */
export async function recomputeOrgStmts(db: D1Database, orgId: string): Promise<{ stmts: D1PreparedStatement[]; changed: string[] }> {
  const [as, ps] = await db.batch([
    db.prepare('SELECT id, type, identifier, verification_status, verified_via, archived_at FROM assets WHERE org_id = ?').bind(orgId),
    db.prepare(`SELECT id, asset_id, hostname, method, status, created_at, last_checked_at FROM ownership_verifications
                 WHERE org_id = ? AND status <> 'REVOKED' ORDER BY created_at`).bind(orgId),
  ]);
  const assets = as.results as unknown as AssetLite[];
  const proofs = ps.results as unknown as ProofLite[];
  const byId = new Map(assets.map((a) => [a.id, a]));
  const live = (p: ProofLite) => {
    const a = byId.get(p.asset_id);
    return !!a && !a.archived_at && assetHostname(a.type, a.identifier) === p.hostname;
  };
  const verified = proofs.filter((p) => p.status === 'VERIFIED' && live(p));
  const zones = verified.filter((p) => (p.method === 'DNS_TXT' || p.method === ATTESTATION) && byId.get(p.asset_id)!.type === 'DOMAIN');
  const exact = verified.filter((p) => byId.get(p.asset_id)!.type !== 'DOMAIN');
  const stmts: D1PreparedStatement[] = [];
  const changed: string[] = [];
  const t = now();
  for (const a of assets) {
    if (a.archived_at) continue;
    const host = assetHostname(a.type, a.identifier);
    let status = 'UNVERIFIED';
    let via: string | null = null;
    const own = verified.find((p) => p.asset_id === a.id);
    if (own) { status = 'VERIFIED'; via = own.id; }
    else if (host && a.type !== 'DOMAIN') {
      const inh = zones.find((p) => under(host, p.hostname)) ?? exact.find((p) => p.hostname === host);
      if (inh) { status = 'INHERITED'; via = inh.id; }
    }
    if (status === 'UNVERIFIED' && host) {
      const mine = proofs.filter((p) => p.asset_id === a.id && p.hostname === host);
      const latest = mine.sort((x, y) => (x.last_checked_at ?? x.created_at).localeCompare(y.last_checked_at ?? y.created_at)).at(-1);
      if (latest?.status === 'PENDING') status = 'PENDING';
      else if (latest && (latest.status === 'FAILED' || latest.status === 'EXPIRED')) status = 'FAILED';
    }
    if (status !== a.verification_status || via !== a.verified_via) {
      changed.push(a.id);
      stmts.push(db.prepare('UPDATE assets SET verification_status = ?, verified_via = ?, updated_at = ? WHERE id = ? AND org_id = ?')
        .bind(status, via, t, a.id, orgId));
    }
  }
  return { stmts, changed };
}

export async function runStmts(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
}

export async function recomputeOrg(db: D1Database, orgId: string): Promise<string[]> {
  const { stmts, changed } = await recomputeOrgStmts(db, orgId);
  await runStmts(db, stmts);
  return changed;
}

/** Revokes proofs of an asset whose host no longer matches (identifier/type change). */
export function revokeStaleProofsStmt(db: D1Database, orgId: string, assetId: string, host: string | null): D1PreparedStatement {
  return db.prepare(`UPDATE ownership_verifications SET status = 'REVOKED', last_error = 'asset_identifier_changed'
                      WHERE org_id = ? AND asset_id = ? AND status <> 'REVOKED' AND hostname <> ?`).bind(orgId, assetId, host ?? '');
}

// ---------- Cron re-check (every 7 days per VERIFIED proof) ----------
const RECHECK_BATCH = 20;

/** Lapse notification: a QUEUED mail_outbox row per org owner/admin (the mailer delivers or keeps it in the dev outbox). */
async function notifyLapsed(db: D1Database, orgId: string, hostname: string, reason: string): Promise<D1PreparedStatement[]> {
  const { results } = await db.prepare(
    `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.role IN ('OWNER','ADMIN') LIMIT 10`,
  ).bind(orgId).all<{ email: string }>();
  const t = now();
  const subject = `[NoosPire] Xác minh quyền sở hữu ${hostname} đã hết hiệu lực / Ownership of ${hostname} lapsed`;
  const body = `Lần kiểm tra định kỳ không còn thấy bằng chứng sở hữu cho ${hostname} (${reason}). `
    + 'Các đợt kiểm tra bảo mật cho tài sản này đã tạm dừng cho tới khi bạn xác minh lại.\n\n'
    + `The periodic re-check no longer finds the ownership proof for ${hostname} (${reason}). `
    + 'Assessments for these assets are paused until you verify again.';
  return [...results.map((r) => db.prepare(`INSERT INTO mail_outbox (id, to_email, template, subject, body_text, status, created_at)
                                         VALUES (?,?,?,?,?, 'QUEUED', ?)`).bind(newId('mail'), r.email, 'ownership_lapsed', subject, body, t)),
    // S5: also on the event bus (notification channels + in-app center).
    emitEventStmt(db, { orgId, kind: 'ownership.lapsed', severity: 'HIGH', title: `Xác minh quyền sở hữu ${hostname} đã hết hiệu lực (${reason})`, body, data: { title_en: `Ownership of ${hostname} lapsed (${reason})`, hostname, reason }, dedupeKey: `ownership.lapsed:${hostname}` })];
}

export async function recheckOwnership(env: Pick<Env, 'DB'>, at = new Date()): Promise<{ checked: number; ok: number; lapsed: number }> {
  const db = env.DB;
  const nowIso = at.toISOString();
  // Attestations are not re-checked over the network; they simply expire.
  const { results: exp } = await db.prepare(`SELECT id, org_id, hostname FROM ownership_verifications
      WHERE method = 'ADMIN_ATTESTATION' AND status = 'VERIFIED' AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 50`)
    .bind(nowIso).all<{ id: string; org_id: string; hostname: string }>();
  for (const e of exp) {
    await db.batch([
      db.prepare(`UPDATE ownership_verifications SET status = 'EXPIRED', last_error = 'attestation_expired' WHERE id = ? AND org_id = ?`).bind(e.id, e.org_id),
      auditStmt(db, { orgId: e.org_id, actor: 'system', actorLabel: 'ownership-recheck', action: 'ownership.lapsed', objectType: 'ownership', objectId: e.id,
        meta: { hostname: e.hostname, method: 'ADMIN_ATTESTATION', reason: 'attestation_expired' } }),
      ...(await notifyLapsed(db, e.org_id, e.hostname, 'attestation_expired')),
    ]);
  }
  for (const o of new Set(exp.map((e) => e.org_id))) await recomputeOrg(db, o);
  const { results } = await db.prepare(
    `SELECT id, org_id, asset_id, hostname, method, token FROM ownership_verifications
      WHERE status = 'VERIFIED' AND recheck_due_at IS NOT NULL AND recheck_due_at <= ? ORDER BY recheck_due_at LIMIT ${RECHECK_BATCH}`,
  ).bind(nowIso).all<{ id: string; org_id: string; asset_id: string; hostname: string; method: OwnershipMethod; token: string }>();
  let ok = 0;
  let lapsed = 0;
  const orgs = new Set<string>();
  for (const v of results) {
    const r = await runCheck(v.method, v.hostname, v.token);
    const t = now();
    if (r.ok) {
      ok++;
      await db.batch([
        db.prepare('UPDATE ownership_verifications SET last_checked_at = ?, last_error = NULL, recheck_due_at = ? WHERE id = ? AND org_id = ?')
          .bind(t, addDays(t, RECHECK_DAYS), v.id, v.org_id),
        auditStmt(db, { orgId: v.org_id, actor: 'system', actorLabel: 'ownership-recheck', action: 'ownership.recheck', objectType: 'ownership', objectId: v.id,
          meta: { hostname: v.hostname, method: v.method, ok: true } }),
      ]);
    } else {
      lapsed++;
      orgs.add(v.org_id);
      await db.batch([
        db.prepare(`UPDATE ownership_verifications SET status = 'FAILED', last_checked_at = ?, last_error = ?, recheck_due_at = NULL WHERE id = ? AND org_id = ?`)
          .bind(t, r.reason ?? 'failed', v.id, v.org_id),
        auditStmt(db, { orgId: v.org_id, actor: 'system', actorLabel: 'ownership-recheck', action: 'ownership.lapsed', objectType: 'ownership', objectId: v.id,
          meta: { hostname: v.hostname, method: v.method, reason: r.reason } }),
        ...(await notifyLapsed(db, v.org_id, v.hostname, r.reason ?? 'failed')),
      ]);
    }
  }
  for (const o of orgs) await recomputeOrg(db, o);
  return { checked: results.length, ok, lapsed };
}
