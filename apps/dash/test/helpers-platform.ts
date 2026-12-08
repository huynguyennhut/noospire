// Round-3 helpers (qa3): in-process tenant client (so the FakeNet fetch mock applies), TOTP,
// WebAuthn test authenticator, ownership/scope/scan fixtures, runner client.
// LOCAL SYNTHETIC TEST (miniflare D1/R2) — not Empire assessment evidence.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { expect } from 'vitest';
import { app as tenantApp } from '../worker/index';
import { sha256Hex } from '../worker/lib/util';
import { BASE, E, PASSWORD, uid, type ApiResult, type CallOpts, type Fixture, type Session } from './helpers';
import { adminApi, adminLoginRaw, setCookies } from './helpers-admin';

/* ---------------- In-process tenant API ---------------- */
/** Calls the tenant Worker's Hono app in this isolate (same D1/R2 as SELF), so FakeNet's fetch spy applies. */
export async function tenantRaw(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await tenantApp.fetch(new Request(`${BASE}${path}`, init), env as any, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function toResult<T>(res: Response): Promise<ApiResult<T>> {
  const ct = res.headers.get('content-type') ?? '';
  let text = '';
  let parsed: any = null;
  if (ct.includes('json')) { text = await res.text(); try { parsed = JSON.parse(text); } catch { parsed = null; } }
  else if (res.status !== 204) { text = await res.clone().text(); }
  return { status: res.status, body: parsed as T, res, text };
}

/** Same calling convention as helpers.api, but in-process. */
export async function tapi<T = any>(s: Session | null, method: string, path: string, body?: unknown, o: CallOpts = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (s) headers.cookie = s.cookie;
  if (s && o.csrf !== false && !['GET', 'HEAD'].includes(method)) headers['x-csrf-token'] = s.csrf;
  let reqBody: BodyInit | undefined;
  if (o.rawBody !== undefined) { reqBody = o.rawBody; headers['content-type'] = o.contentType ?? 'application/octet-stream'; }
  else if (body !== undefined) { reqBody = JSON.stringify(body); headers['content-type'] = 'application/json'; }
  return toResult<T>(await tenantRaw(path, { method, headers, body: reqBody }));
}

export async function tlogin(email: string, password = PASSWORD): Promise<Session> {
  const r = await toResult(await tenantRaw('/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  }));
  expect(r.status, `login ${email}: ${r.text.slice(0, 300)}`).toBe(200);
  const c = setCookies(r.res);
  const csrf = (r.body as any)?.csrf ?? decodeURIComponent(c.nd_csrf ?? '');
  return { cookie: `nd_session=${c.nd_session}; nd_csrf=${c.nd_csrf ?? csrf}`, csrf, userId: (r.body as any)?.user?.id, email };
}

export const code = (r: ApiResult) => (r.body as any)?.error?.code as string | undefined;
export function expectErr(r: ApiResult, status: number | number[], errCode?: string | string[]): void {
  const st = Array.isArray(status) ? status : [status];
  expect(st, `expected ${st.join('|')}${errCode ? ' ' + errCode : ''}, got ${r.status} ${r.text.slice(0, 400)}`).toContain(r.status);
  if (errCode) expect(Array.isArray(errCode) ? errCode : [errCode], r.text.slice(0, 400)).toContain(code(r));
}
export function okr<T = any>(r: ApiResult<T>, status: number | number[] = [200, 201, 202]): T {
  const want = Array.isArray(status) ? status : [status];
  expect(want, `HTTP ${r.status} ${r.text.slice(0, 600)}`).toContain(r.status);
  return r.body;
}
/** Unwraps `{x:{…}}` envelopes, e.g. `{run}` / `{verification}`. */
export const unwrap = (b: any, key: string) => (b && typeof b === 'object' && key in b && typeof b[key] === 'object' ? b[key] : b);

/* ---------------- TOTP (RFC 6238, SHA-1, 30 s, 6 digits) ---------------- */
export function base32Decode(s: string): Uint8Array<ArrayBuffer> {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0, val = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = A.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
export async function totp(secretB32: string, at = Date.now(), stepOffset = 0): Promise<string> {
  const counter = Math.floor(at / 1000 / 30) + stepOffset;
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
  const key = await crypto.subtle.importKey('raw', base32Decode(secretB32) as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[h.length - 1] & 15;
  const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}
/** Secret from `{secret}` or the otpauth URI. */
export const secretOf = (b: any): string => b?.secret ?? new URL(b?.otpauth_uri).searchParams.get('secret')!;

/** Admin session straight after password login (no DB elevation). */
export async function adminPasswordLogin(email: string, password = PASSWORD): Promise<{ s: Session; body: any }> {
  const r = await adminLoginRaw(email, password);
  expect(r.status, `admin login ${email}: ${r.text.slice(0, 300)}`).toBe(200);
  const c = setCookies(r.res);
  const csrf = (r.body as any)?.csrf ?? decodeURIComponent(c.na_csrf ?? '');
  return { s: { cookie: `na_session=${c.na_session}; na_csrf=${c.na_csrf ?? csrf}`, csrf, userId: (r.body as any)?.admin?.id, email }, body: r.body };
}

/** Full real enrolment: password login → TOTP setup → confirm. Returns the session, secret and recovery codes. */
export async function enrolTotp(email: string): Promise<{ s: Session; secret: string; recovery: string[] }> {
  const { s, body } = await adminPasswordLogin(email);
  expect(body?.mfa_enroll_required, JSON.stringify(body)).toBe(true);
  const setup = okr(await adminApi(s, 'POST', '/api/auth/mfa/totp/setup', {}));
  const secret = secretOf(setup);
  const conf = okr(await adminApi(s, 'POST', '/api/auth/mfa/totp/confirm', { code: await totp(secret) }));
  return { s, secret, recovery: conf.recovery_codes };
}

/* ---------------- Fixtures: assets with ownership/scope ---------------- */
const nowIso = () => new Date().toISOString();
export const tagOf = () => uid('h').slice(2).toLowerCase().replace(/[^a-z0-9]/g, '').slice(-10);

export interface AssetOpts {
  project?: string; type?: string; name?: string; verification?: string; scope?: string; parent?: string | null; verifiedVia?: string | null; discoveredBy?: string | null;
}
/** Inserts an asset row with the round-3 columns (fixture; never via the network). */
export async function seedAsset(fx: Fixture, identifier: string, o: AssetOpts = {}): Promise<string> {
  const id = uid('ast');
  const t = nowIso();
  await E.DB.prepare(
    `INSERT INTO assets (id,org_id,project_id,name,type,identifier,environment,criticality,exposure,tags,created_at,updated_at,
                         verification_status,verified_via,scope_status,parent_asset_id,discovered_by)
     VALUES (?,?,?,?,?,?,'production','HIGH','INTERNET','[]',?,?,?,?,?,?,?)`,
  ).bind(id, fx.orgId, o.project ?? fx.projects.p1, o.name ?? `Tài sản ${identifier}`, o.type ?? 'DOMAIN', identifier, t, t,
    o.verification ?? 'UNVERIFIED', o.verifiedVia ?? null, o.scope ?? 'IN_SCOPE', o.parent ?? null, o.discoveredBy ?? 'manual').run();
  return id;
}

/** Marks an asset VERIFIED via a seeded ownership_verifications row (fixture). */
export async function seedVerified(fx: Fixture, assetId: string, hostname: string, method = 'DNS_TXT'): Promise<string> {
  const vid = uid('own');
  const t = nowIso();
  await E.DB.batch([
    E.DB.prepare(`INSERT INTO ownership_verifications (id,org_id,asset_id,hostname,method,token,status,attempts,verified_at,recheck_due_at,created_by,created_at)
                  VALUES (?,?,?,?,?,?,'VERIFIED',1,?,?,?,?)`)
      .bind(vid, fx.orgId, assetId, hostname, method, uid('tok'), t, new Date(Date.now() + 7 * 86400_000).toISOString(), fx.users.owner.id, t),
    E.DB.prepare(`UPDATE assets SET verification_status='VERIFIED', verified_via=? WHERE id=? AND org_id=?`).bind(vid, assetId, fx.orgId),
  ]);
  return vid;
}

export async function assetRow(id: string) {
  return E.DB.prepare('SELECT * FROM assets WHERE id = ?').bind(id).first<Record<string, any>>();
}
export async function ownRow(id: string) {
  return E.DB.prepare('SELECT * FROM ownership_verifications WHERE id = ?').bind(id).first<Record<string, any>>();
}
export async function tableExists(name: string): Promise<boolean> {
  return !!(await E.DB.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).bind(name).first());
}
export async function auditCount(orgId: string, actionLike: string): Promise<number> {
  const r = await E.DB.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action LIKE ?').bind(orgId, actionLike).first<{ n: number }>();
  return r?.n ?? 0;
}

/* ---------------- Runner API ---------------- */
export async function runnerApi<T = any>(token: string | null, method: string, path: string, body?: unknown, rawBody?: string): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return toResult<T>(await tenantRaw(`/api/runner/v1${path}`, { method, headers, body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)) }));
}

/** Engine manifest per docs/ENGINE_CONTRACT.md (synthetic runner engines). */
export function manifest(id: string, over: Record<string, unknown> = {}) {
  return {
    id, name: `Synthetic ${id}`, version: '1.0.0+test', category: 'WEB', tier: 'L1', execution: 'RUNNER',
    capabilities: ['passive_scan'], asset_types: ['WEB', 'API', 'DOMAIN', 'SUBDOMAIN'],
    requires: { ownership: true, scope: true, consent: true, credentials: false }, risk: 'LOW', destructive: false,
    config_schema: {}, input_schema: {}, output_schema: 'noospire.engine-result/v1', timeout_s: 600,
    rate_limit: { rps: 2, max_requests: 100 }, concurrency: { per_org: 1, global: 4 }, health: { probe: 'binary_version' },
    docs: { vi: 'Động cơ thử nghiệm', en: 'Synthetic test engine', upstream: 'https://example.com/docs' },
    normalization: { severity_map: {}, fingerprint: 'id', confidence_map: {} }, ...over,
  };
}

/** Synthetic normalized finding (noospire.engine-result/v1). */
export function engineFinding(fp: string, over: Record<string, unknown> = {}) {
  return {
    fingerprint: fp, rule_id: `synthetic/${fp}`, title: `Phát hiện tổng hợp ${fp}`, description: 'synthetic', category: 'WEB',
    severity: 'MEDIUM', confidence: 'HIGH', location: 'https://www.example.com/', refs: [{ type: 'CWE', value: 'CWE-693' }],
    recommendation: 'Thêm header bảo mật.', evidence: [{ kind: 'HEADER', data: { header: 'content-security-policy', observed: null } }], ...over,
  };
}

export const sha = sha256Hex;
export { E };
