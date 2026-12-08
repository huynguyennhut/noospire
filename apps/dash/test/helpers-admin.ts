// Helpers for the admin plane (worker/admin/index.ts) and tenant lifecycle tests.
// The vitest pool runs the TENANT worker as SELF; the admin Worker is exercised in-process by
// calling its Hono `app.fetch(request, env, ctx)` with the same miniflare bindings (shared D1/R2),
// exactly as the deployed `noospire-admin` Worker shares the tenant's D1/R2. LOCAL SYNTHETIC TEST.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { expect } from 'vitest';
import { app as adminApp } from '../worker/admin/index';
import { E, PASSWORD, createUser, raw, uid, type ApiResult, type CallOpts, type Session } from './helpers';
import { sha256Hex } from '../worker/lib/util';

export const ADMIN_BASE = 'https://admin.test';
export type AdminRole = 'SUPERADMIN' | 'SUPPORT';

export function setCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  const list = (res.headers as any).getSetCookie?.() ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
  for (const c of list as string[]) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  return out;
}

/** Fetches the admin Worker in-process (same env = same D1/R2 as the tenant SELF). */
export async function adminRaw(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await adminApp.fetch(new Request(`${ADMIN_BASE}${path}`, init), env as any, ctx);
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

/** Same calling convention as helpers.api, but against the admin Worker. */
export async function adminApi<T = any>(s: Session | null, method: string, path: string, body?: unknown, o: CallOpts = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (s) headers.cookie = s.cookie;
  if (s && o.csrf !== false && !['GET', 'HEAD'].includes(method)) headers['x-csrf-token'] = s.csrf;
  let reqBody: BodyInit | undefined;
  if (o.rawBody !== undefined) { reqBody = o.rawBody; headers['content-type'] = o.contentType ?? 'application/octet-stream'; }
  else if (body !== undefined) { reqBody = JSON.stringify(body); headers['content-type'] = 'application/json'; }
  return toResult<T>(await adminRaw(path, { method, headers, body: reqBody }));
}

export async function adminLoginRaw(email: string, password = PASSWORD): Promise<ApiResult> {
  return toResult(await adminRaw('/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  }));
}

export async function adminLogin(email: string, password = PASSWORD, o: { elevate?: boolean } = {}): Promise<Session> {
  const r = await adminLoginRaw(email, password);
  expect(r.status, `admin login ${email}: ${r.text}`).toBe(200);
  const cookies = setCookies(r.res);
  expect(cookies.na_session, 'na_session cookie set').toBeTruthy();
  expect(cookies.nd_session, 'admin login must not set the tenant cookie').toBeUndefined();
  const csrf = r.body.csrf ?? decodeURIComponent(cookies.na_csrf ?? '');
  // Round 3 (qa3, additive): admin MFA + step-up are mandatory (PLATFORM_API.md S1). Tests that are not about MFA get a
  // session elevated by fixture (mfa_at + step_up_at set in D1), exactly what a completed TOTP verify + step-up would
  // record. The real MFA/step-up flows are exercised in test/identity.test.ts with `elevate: false`.
  if (o.elevate !== false) {
    const t = new Date().toISOString();
    await E.DB.prepare('UPDATE admin_sessions SET mfa_at = ?, step_up_at = ? WHERE id = ?').bind(t, t, await sha256Hex(cookies.na_session)).run();
  }
  return { cookie: `na_session=${cookies.na_session}; na_csrf=${cookies.na_csrf ?? csrf}`, csrf, userId: r.body.admin?.id, email };
}

/** Creates a synthetic user and grants a platform role (fixture via env.DB, like the bootstrap script). */
export async function createPlatformAdmin(role: AdminRole, label = role.toLowerCase()): Promise<{ id: string; email: string }> {
  const email = `${label}.${uid('a').slice(2).toLowerCase().replace(/[^a-z0-9]/g, '')}@platform.test`;
  const id = await createUser(email, `Platform ${label} (test)`);
  await grantPlatformRole(id, role);
  return { id, email };
}

export async function grantPlatformRole(userId: string, role: AdminRole): Promise<void> {
  await E.DB.prepare('INSERT INTO platform_admins (user_id, role, created_at) VALUES (?,?,?)').bind(userId, role, new Date().toISOString()).run();
}

export async function setOrgStatus(orgId: string, status: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED', reason: string | null = null): Promise<void> {
  await E.DB.prepare('UPDATE organizations SET status = ?, status_reason = ? WHERE id = ?').bind(status, reason, orgId).run();
}

export async function setOrgLimits(orgId: string, limits: Record<string, number>): Promise<void> {
  await E.DB.prepare('UPDATE organizations SET limits = ? WHERE id = ?').bind(JSON.stringify(limits), orgId).run();
}

export const errCode = (r: ApiResult) => (r.body as any)?.error?.code as string | undefined;

/** Asserts an error status + `error.code`; the message carries the response for diagnosis. */
export function expectError(r: ApiResult, status: number, code?: string): void {
  expect(r.status, `expected ${status}${code ? ' ' + code : ''}, got ${r.status} ${r.text.slice(0, 300)}`).toBe(status);
  if (code) expect(errCode(r), r.text.slice(0, 300)).toBe(code);
}

/* ---------------- Tenant self-serve signup ---------------- */
export interface SignupResult { session: Session; orgId: string; userId: string; email: string; res: ApiResult }

export function signupBody(tag = uid('s').slice(2).toLowerCase().replace(/[^a-z0-9]/g, '')) {
  return {
    org_name: `Doanh nghiệp thử ${tag} (test)`,
    industry: 'retail',
    name: `Chủ doanh nghiệp ${tag}`,
    email: `owner.${tag}@signup.test`,
    password: PASSWORD,
    profile: { contact_name: `Liên hệ ${tag}`, contact_phone: '0900000000', website: `https://${tag}.signup.test`, company_size: '11-50', use_case: 'Theo dõi lỗ hổng web (thử nghiệm)' },
  };
}

/** Signup is rate limited per client IP hash (cf-connecting-ip); each call gets its own TEST-NET-2 address unless `ip` is given. */
let ipSeq = 0;
export const nextTestIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;

export async function signupRaw(body: unknown, ip = nextTestIp()): Promise<ApiResult> {
  return toResult(await raw('/api/auth/signup', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify(body),
  }));
}

export async function signup(body = signupBody(), o: { verifyEmail?: boolean } = {}): Promise<SignupResult> {
  const r = await signupRaw(body);
  expect([200, 201], `signup: HTTP ${r.status} ${r.text.slice(0, 300)}`).toContain(r.status);
  const cookies = setCookies(r.res);
  expect(cookies.nd_session, 'signup starts a tenant session').toBeTruthy();
  const csrf = r.body.csrf ?? decodeURIComponent(cookies.nd_csrf ?? '');
  const session: Session = { cookie: `nd_session=${cookies.nd_session}; nd_csrf=${cookies.nd_csrf ?? csrf}`, csrf, userId: r.body.user?.id, email: body.email };
  // Round 3 (qa3, additive): signup now requires email verification before org writes. Lifecycle tests that are not
  // about verification mark the address verified by fixture; test/identity.test.ts uses `verifyEmail: false` + the outbox.
  if (o.verifyEmail !== false) {
    await E.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE email = ?').bind(new Date().toISOString(), body.email).run();
  }
  return { session, orgId: r.body.org_id, userId: r.body.user?.id, email: body.email, res: r };
}

/** Latest platform_audit rows for an action (+ optional org/object), newest first. */
export async function platformAuditRows(action: string, f: { orgId?: string; objectId?: string } = {}) {
  let sql = 'SELECT * FROM platform_audit WHERE action = ?';
  const b: unknown[] = [action];
  if (f.orgId) { sql += ' AND org_id = ?'; b.push(f.orgId); }
  if (f.objectId) { sql += ' AND object_id = ?'; b.push(f.objectId); }
  const { results } = await E.DB.prepare(sql + ' ORDER BY at DESC').bind(...b).all<{ admin_user_id: string | null; org_id: string | null; object_type: string | null; object_id: string | null; meta: string; at: string }>();
  return results.map((r) => ({ ...r, metaObj: JSON.parse(r.meta || '{}') as Record<string, unknown> }));
}
