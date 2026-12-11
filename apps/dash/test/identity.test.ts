// Round 3 — acceptance 1 (signup → verification mail → verify → writes), 2 (password reset without
// enumeration, reset kills sessions) and 3 (admin MFA enrolment mandatory, TOTP + passkey, step-up).
// Contract: docs/PLATFORM_API.md § S1. LOCAL SYNTHETIC TEST (miniflare, outbox mail only).
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { app as adminApp } from '../worker/admin/index';
import { E, PASSWORD, api, login, seedOrg, uid, type Fixture, type Session } from './helpers';
import { adminApi, adminLogin, createPlatformAdmin, nextTestIp, setOrgStatus, signup, signupBody, signupRaw } from './helpers-admin';
import { adminPasswordLogin, code, enrolTotp, expectErr, okr, secretOf, tapi, totp } from './helpers-platform';

/* ---------- outbox helpers ---------- */
interface Mail { id: string; to_email: string; template: string; subject: string; body_text: string; status: string; created_at: string }
async function mailsTo(email: string): Promise<Mail[]> {
  const { results } = await E.DB.prepare('SELECT * FROM mail_outbox WHERE to_email = ? ORDER BY created_at DESC').bind(email).all<Mail>();
  return results;
}
/** One-time token from a mail link (`…token=<t>`), e.g. DASH_URL/verify-email?token=… */
function tokenIn(m: Mail): string {
  const t = /[?&#/]token[=/]([A-Za-z0-9_\-.~%]{16,})/.exec(m.body_text)?.[1];
  expect(t, `token link in ${m.template} mail: ${m.body_text.slice(0, 300)}`).toBeTruthy();
  return decodeURIComponent(t!);
}
const verifyMail = async (email: string) => (await mailsTo(email)).find((m) => /verif/i.test(m.template));
const resetMail = async (email: string) => (await mailsTo(email)).find((m) => m.template === 'password_reset');
// forgot sends the mail in waitUntil: call in-process so the test waits for it; a distinct client IP per call (per-IP limit).
const forgot = (email: string) => tapi(null, 'POST', '/api/auth/password/forgot', { email }, { headers: { 'cf-connecting-ip': nextTestIp() } });

const newProject = () => ({ name: `Dự án ${uid('p').slice(-6)}`, key: `k${uid('k').slice(-6).replace(/[^a-z0-9]/g, '')}` });

describe('Acceptance 1 — email verification gates org writes', () => {
  it('identity1: signup queues a verification mail in the outbox (DASH_URL link, no plaintext token stored elsewhere)', async () => {
    const body = signupBody();
    const s = await signup(body, { verifyEmail: false });
    const u = await E.DB.prepare('SELECT email_verified_at FROM users WHERE email = ?').bind(body.email).first<{ email_verified_at: string | null }>();
    expect(u?.email_verified_at).toBeNull();
    const m = await verifyMail(body.email);
    expect(m, 'verification mail queued').toBeTruthy();
    expect(m!.status).toBe('QUEUED');
    expect(m!.body_text).toContain('https://dash.test');
    const tok = tokenIn(m!);
    // auth_tokens stores only sha256(token)
    const rows = await E.DB.prepare(`SELECT id FROM auth_tokens WHERE purpose = 'VERIFY_EMAIL' AND user_id = ?`).bind(s.userId).all<{ id: string }>();
    expect(rows.results.length).toBeGreaterThan(0);
    expect(rows.results.map((r) => r.id)).not.toContain(tok);
  });

  it('identity1: unverified user can sign in, but every org write is 403 email_unverified; verify → writes allowed; token single-use', async () => {
    const body = signupBody();
    const s = await signup(body, { verifyEmail: false });
    await setOrgStatus(s.orgId, 'ACTIVE');
    const again = await login(body.email); // sign-in allowed
    expect((await api(again, 'GET', `/api/orgs/${s.orgId}/me`)).status).toBe(200);
    expectErr(await api(s.session, 'POST', `/api/orgs/${s.orgId}/projects`, newProject()), 403, 'email_unverified');
    const projects = okr(await api(s.session, 'GET', `/api/orgs/${s.orgId}/projects`), 200);
    const pid = (Array.isArray(projects) ? projects : projects.items)[0].id;
    expectErr(await api(s.session, 'POST', `/api/orgs/${s.orgId}/assets`, {
      project_id: pid, name: 'Web', type: 'WEB', identifier: `https://${uid('w').slice(-8).replace(/[^a-z0-9]/g, '')}.identity.test`,
      environment: 'production', criticality: 'MEDIUM', exposure: 'INTERNET', tags: [],
    }), 403, 'email_unverified');

    const tok = tokenIn((await verifyMail(body.email))!);
    expectErr(await api(null, 'POST', '/api/auth/verify-email', { token: 'x'.repeat(40) }), [400, 404, 410, 422]);
    okr(await api(null, 'POST', '/api/auth/verify-email', { token: tok }), [200, 204]);
    const u = await E.DB.prepare('SELECT email_verified_at FROM users WHERE email = ?').bind(body.email).first<{ email_verified_at: string | null }>();
    expect(u?.email_verified_at).toBeTruthy();
    okr(await api(s.session, 'POST', `/api/orgs/${s.orgId}/projects`, newProject()), [200, 201]);
    // single use
    expectErr(await api(null, 'POST', '/api/auth/verify-email', { token: tok }), [400, 404, 409, 410, 422]);
  });

  it('identity1: resend-verification queues a new mail and is rate limited', async () => {
    const body = signupBody();
    const s = await signup(body, { verifyEmail: false });
    const before = (await mailsTo(body.email)).length;
    okr(await api(s.session, 'POST', '/api/auth/resend-verification', {}), [200, 202, 204]);
    expect((await mailsTo(body.email)).length).toBeGreaterThan(before);
    let limited = false;
    for (let i = 0; i < 12 && !limited; i++) limited = (await api(s.session, 'POST', '/api/auth/resend-verification', {})).status === 429;
    expect(limited, 'resend-verification returns 429 after repeated calls').toBe(true);
  });

  it('identity1: workspace_type PERSONAL needs no company fields and is stored on the org', async () => {
    const b = signupBody();
    const r = await signupRaw({ org_name: b.org_name, name: b.name, email: b.email, password: PASSWORD, workspace_type: 'PERSONAL' });
    okr(r, [200, 201]);
    const o = await E.DB.prepare('SELECT workspace_type FROM organizations WHERE id = ?').bind(r.body.org_id).first<{ workspace_type: string }>();
    expect(o?.workspace_type).toBe('PERSONAL');
    expectErr(await signupRaw({ ...signupBody(), workspace_type: 'GOVERNMENT' }), 422);
  });

  it('identity1: OAuth providers are disabled without client id/secret env', async () => {
    const p = okr(await api(null, 'GET', '/api/auth/providers'), 200);
    expect(p).toMatchObject({ github: false, google: false });
    const r = await api(null, 'GET', '/api/auth/oauth/github/start');
    expect([400, 404, 503], r.text).toContain(r.status);
  });
});

describe('Acceptance 2 — password reset without enumeration; reset kills sessions', () => {
  let T: Fixture;
  beforeAll(async () => { T = await seedOrg('idreset'); });

  it('identity2: forgot returns the same 202 for known and unknown emails; only the known one gets a mail', async () => {
    const unknown = `nobody.${uid('n').slice(-8)}@identity.test`;
    const a = await forgot(T.users.analyst.email);
    const b = await forgot(unknown);
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(JSON.stringify(a.body ?? null)).toBe(JSON.stringify(b.body ?? null));
    expect(await resetMail(T.users.analyst.email)).toBeTruthy();
    expect((await mailsTo(unknown)).length).toBe(0);
  });

  it('identity2: reset sets the new password, revokes every session of the user, token is single use; short password 422', async () => {
    const email = T.users.engineer.email;
    const s1 = await login(email);
    const s2 = await login(email);
    okr(await forgot(email), 202);
    const tok = tokenIn((await resetMail(email))!);
    expectErr(await api(null, 'POST', '/api/auth/password/reset', { token: tok, password: 'short' }), 422);
    const newPw = 'Reset-only-Passw0rd!#1';
    okr(await api(null, 'POST', '/api/auth/password/reset', { token: tok, password: newPw }), [200, 204]);
    for (const s of [s1, s2]) expect((await api(s, 'GET', '/api/auth/me')).status).toBe(401);
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').bind(T.users.engineer.id).first<{ n: number }>();
    expect(n?.n).toBe(0);
    expect((await api(null, 'POST', '/api/auth/login', { email, password: PASSWORD })).status).toBe(401);
    await login(email, newPw);
    expectErr(await api(null, 'POST', '/api/auth/password/reset', { token: tok, password: 'Another-Passw0rd!#2' }), [400, 404, 409, 410, 422]);
  });

  it('identity2: password change needs the current password', async () => {
    const s = await login(T.users.auditor.email);
    expectErr(await api(s, 'POST', '/api/auth/password/change', { current: 'wrong-password-123', new: 'Changed-Passw0rd!#3' }), [400, 401, 403, 422]);
    okr(await api(s, 'POST', '/api/auth/password/change', { current: PASSWORD, new: 'Changed-Passw0rd!#3' }), [200, 204]);
    await login(T.users.auditor.email, 'Changed-Passw0rd!#3');
  });
});

describe('Acceptance 3 — admin MFA mandatory, TOTP, recovery codes, passkeys, step-up', () => {
  it('admin3: a password-only session must enrol; everything except me/mfa/logout is 403 mfa_required', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'mfaenrol');
    const { s, body } = await adminPasswordLogin(a.email);
    expect(body.mfa_enroll_required).toBe(true);
    okr(await adminApi(s, 'GET', '/api/auth/me'), 200);
    for (const p of ['/api/admin/overview', '/api/admin/orgs', '/api/admin/users', '/api/admin/audit']) {
      expectErr(await adminApi(s, 'GET', p), 403, 'mfa_required');
    }
    const T = await seedOrg('mfagate');
    await setOrgStatus(T.orgId, 'PENDING');
    expectErr(await adminApi(s, 'POST', `/api/admin/orgs/${T.orgId}/approve`, { note: 'thử' }), 403, 'mfa_required');
    const row = await E.DB.prepare('SELECT status FROM organizations WHERE id = ?').bind(T.orgId).first<{ status: string }>();
    expect(row?.status).toBe('PENDING');
  });

  it('admin3: TOTP setup encrypts the secret at rest; confirm returns 10 recovery codes once; a wrong code is refused', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'totpsetup');
    const { s } = await adminPasswordLogin(a.email);
    const setup = okr(await adminApi(s, 'POST', '/api/auth/mfa/totp/setup', {}));
    const secret = secretOf(setup);
    expect(setup.otpauth_uri).toMatch(/^otpauth:\/\/totp\//);
    // pending secret (encrypted) until confirmed
    const row = await E.DB.prepare('SELECT totp_pending_enc, totp_secret_enc, totp_enabled_at FROM platform_admins WHERE user_id = ?').bind(a.id).first<{ totp_pending_enc: string | null; totp_secret_enc: string | null; totp_enabled_at: string | null }>();
    expect(row?.totp_pending_enc).toBeTruthy();
    expect(row!.totp_pending_enc).not.toContain(secret);
    expect(row?.totp_enabled_at).toBeNull();
    const bad = (Number(await totp(secret)) + 1) % 1_000_000;
    expectErr(await adminApi(s, 'POST', '/api/auth/mfa/totp/confirm', { code: String(bad).padStart(6, '0') }), [400, 401, 403, 422]);
    const conf = okr(await adminApi(s, 'POST', '/api/auth/mfa/totp/confirm', { code: await totp(secret) }));
    expect(conf.recovery_codes).toHaveLength(10);
    const after = await E.DB.prepare('SELECT totp_enabled_at, totp_secret_enc, recovery_codes FROM platform_admins WHERE user_id = ?').bind(a.id).first<{ totp_enabled_at: string | null; totp_secret_enc: string | null; recovery_codes: string }>();
    expect(after?.totp_enabled_at).toBeTruthy();
    expect(after?.totp_secret_enc).toBeTruthy();
    expect(after!.totp_secret_enc).not.toContain(secret);
    // enrolment with a valid code completes MFA for the session
    okr(await adminApi(s, 'GET', '/api/admin/overview'), 200);
    for (const rc of conf.recovery_codes as string[]) expect(after!.recovery_codes).not.toContain(rc);
  });

  it('admin3: TOTP login — password gives mfa_required; verify with a code (or a single-use recovery code) unlocks the admin API', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'totplogin');
    const { secret, recovery } = await enrolTotp(a.email);
    const { s, body } = await adminPasswordLogin(a.email);
    expect(body.mfa_required).toBe(true);
    expectErr(await adminApi(s, 'GET', '/api/admin/overview'), 403, 'mfa_required');
    expectErr(await adminApi(s, 'POST', '/api/auth/mfa/verify', { code: '000000' === (await totp(secret)) ? '111111' : '000000' }), [400, 401, 403, 422]);
    okr(await adminApi(s, 'POST', '/api/auth/mfa/verify', { code: await totp(secret, Date.now(), 1) }), [200, 204]);
    okr(await adminApi(s, 'GET', '/api/admin/overview'), 200);

    const r1 = await adminPasswordLogin(a.email);
    okr(await adminApi(r1.s, 'POST', '/api/auth/mfa/verify', { recovery_code: recovery[0] }), [200, 204]);
    okr(await adminApi(r1.s, 'GET', '/api/admin/orgs'), 200);
    const r2 = await adminPasswordLogin(a.email);
    expectErr(await adminApi(r2.s, 'POST', '/api/auth/mfa/verify', { recovery_code: recovery[0] }), [400, 401, 403, 422]);
    expectErr(await adminApi(r2.s, 'GET', '/api/admin/orgs'), 403, 'mfa_required');
  });

  it('admin3: without DATA_KEY the admin worker refuses TOTP setup with 503 data_key_missing', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'nokey');
    const { s } = await adminPasswordLogin(a.email);
    const noKeyEnv = { ...(env as unknown as Record<string, unknown>), DATA_KEY: undefined };
    const ctx = createExecutionContext();
    const res = await adminApp.fetch(new Request('https://admin.test/api/auth/mfa/totp/setup', {
      method: 'POST', headers: { cookie: s.cookie, 'x-csrf-token': s.csrf, 'content-type': 'application/json' }, body: '{}',
    }), noKeyEnv as any, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe('data_key_missing');
  });

  it('admin3: step-up — privileged ops need step_up_at within 10 min; wrong password/code refused; stale step-up refused again', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'stepup');
    const { secret } = await enrolTotp(a.email);
    const { s } = await adminPasswordLogin(a.email);
    // MFA completed by fixture here so the next TOTP step is still unused for the step-up (replay-safe servers).
    await E.DB.prepare('UPDATE admin_sessions SET mfa_at = ? WHERE user_id = ?').bind(new Date().toISOString(), a.id).run();
    const T = await seedOrg('stepup');
    await setOrgStatus(T.orgId, 'PENDING');
    expectErr(await adminApi(s, 'POST', `/api/admin/orgs/${T.orgId}/approve`, { note: 'cần step-up' }), 403, 'step_up_required');
    expectErr(await adminApi(s, 'POST', '/api/auth/step-up', { password: 'wrong-password-1', code: await totp(secret) }), [400, 401, 403, 422]);
    okr(await adminApi(s, 'POST', '/api/auth/step-up', { password: PASSWORD, code: await totp(secret, Date.now(), 1) }), [200, 204]);
    okr(await adminApi(s, 'POST', `/api/admin/orgs/${T.orgId}/approve`, { note: 'đã step-up' }), 200);
    // age the step-up beyond 10 minutes
    await E.DB.prepare('UPDATE admin_sessions SET step_up_at = ? WHERE user_id = ?').bind(new Date(Date.now() - 11 * 60_000).toISOString(), a.id).run();
    expectErr(await adminApi(s, 'POST', `/api/admin/orgs/${T.orgId}/suspend`, { reason: 'thử step-up cũ' }), 403, 'step_up_required');
    // reads never need step-up
    okr(await adminApi(s, 'GET', `/api/admin/orgs/${T.orgId}`), 200);
  });

  it('admin3: privileged ops covered by step-up: reject, suspend, plan, user disable, admin grant/revoke', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'stepall');
    const s = await adminLogin(a.email);
    await E.DB.prepare('UPDATE admin_sessions SET step_up_at = NULL WHERE user_id = ?').bind(a.id).run();
    const T = await seedOrg('stepall');
    const victim = await createPlatformAdmin('SUPPORT', 'stepvictim');
    const calls: [string, string, unknown][] = [
      ['POST', `/api/admin/orgs/${T.orgId}/suspend`, { reason: 'cần step-up' }],
      ['PATCH', `/api/admin/orgs/${T.orgId}/plan`, { plan: 'FREE' }],
      ['POST', `/api/admin/users/${T.users.analyst.id}/disable`, { reason: 'cần step-up' }],
      ['POST', '/api/admin/users/admins', { email: T.users.owner.email, role: 'SUPPORT' }],
      ['DELETE', `/api/admin/users/admins/${victim.id}`, undefined],
    ];
    for (const [m, p, b] of calls) expectErr(await adminApi(s, m, p, b), 403, 'step_up_required');
    const pending = await seedOrg('steprej');
    await setOrgStatus(pending.orgId, 'PENDING');
    expectErr(await adminApi(s, 'POST', `/api/admin/orgs/${pending.orgId}/reject`, { reason: 'cần step-up' }), 403, 'step_up_required');
  });

  it('admin3: mail outbox is SUPERADMIN-only and masks tokens', async () => {
    const body = signupBody();
    await signup(body, { verifyEmail: false });
    const tok = tokenIn((await verifyMail(body.email))!);
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'outbox')).email);
    const r = okr(await adminApi(sup, 'GET', '/api/admin/mail-outbox?size=100'), 200);
    const txt = JSON.stringify(r);
    expect(txt).toContain(body.email);
    expect(txt).not.toContain(tok);
    const support = await adminLogin((await createPlatformAdmin('SUPPORT', 'outboxsp')).email);
    expectErr(await adminApi(support, 'GET', '/api/admin/mail-outbox'), 403);
  });

  it('admin3: passkey (ES256) registration and login; a passkey login counts as MFA', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'passkey');
    const { secret } = await enrolTotp(a.email);
    const { s } = await adminPasswordLogin(a.email);
    okr(await adminApi(s, 'POST', '/api/auth/mfa/verify', { code: await totp(secret, Date.now(), 1) }), [200, 204]);
    const auth = await TestAuthenticator.create();
    const regOpts = okr(await adminApi(s, 'POST', '/api/auth/passkey/register/options', {}));
    const cred = await auth.register(unwrap(regOpts));
    okr(await adminApi(s, 'POST', '/api/auth/passkey/register/verify', cred));
    const stored = await E.DB.prepare(`SELECT plane FROM webauthn_credentials WHERE user_id = ?`).bind(a.id).all<{ plane: string }>();
    expect(stored.results.map((r) => r.plane)).toContain('ADMIN');

    // second sign-in: password, then passkey instead of TOTP
    const { s: s2 } = await adminPasswordLogin(a.email);
    expectErr(await adminApi(s2, 'GET', '/api/admin/overview'), 403, 'mfa_required');
    const lo = okr(await adminApi(s2, 'POST', '/api/auth/passkey/login/options', { email: a.email }));
    const assertion = await auth.assert(unwrap(lo));
    okr(await adminApi(s2, 'POST', '/api/auth/passkey/login/verify', assertion));
    okr(await adminApi(s2, 'GET', '/api/admin/overview'), 200);

    // a tampered signature is refused
    const { s: s3 } = await adminPasswordLogin(a.email);
    const lo3 = okr(await adminApi(s3, 'POST', '/api/auth/passkey/login/options', { email: a.email }));
    const bad = await auth.assert(unwrap(lo3), { tamper: true });
    expectErr(await adminApi(s3, 'POST', '/api/auth/passkey/login/verify', bad), [400, 401, 403, 422]);
    expectErr(await adminApi(s3, 'GET', '/api/admin/overview'), 403, 'mfa_required');
  });
});

/* ---------------- minimal WebAuthn test authenticator (ES256, attestation "none") ---------------- */
const unwrap = (o: any) => o?.publicKey ?? o?.options ?? o;
const b64u = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>));

function cbor(v: unknown): Uint8Array {
  const head = (major: number, n: number): Uint8Array => {
    if (n < 24) return new Uint8Array([(major << 5) | n]);
    if (n < 256) return new Uint8Array([(major << 5) | 24, n]);
    if (n < 65536) return new Uint8Array([(major << 5) | 25, n >> 8, n & 255]);
    return new Uint8Array([(major << 5) | 26, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  };
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') { const b = new TextEncoder().encode(v); return cat(head(3, b.length), b); }
  if (v instanceof Uint8Array) return cat(head(2, v.length), v);
  if (v instanceof Map) return cat(head(5, v.size), ...[...v.entries()].flatMap(([k, x]) => [cbor(k), cbor(x)]));
  if (Array.isArray(v)) return cat(head(4, v.length), ...v.map(cbor));
  if (v && typeof v === 'object') return cbor(new Map(Object.entries(v)));
  throw new Error('cbor: unsupported');
}
function rawToDer(sig: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; let x = b.slice(i); if (x[0] & 0x80) x = cat(new Uint8Array([0]), x); return cat(new Uint8Array([2, x.length]), x); };
  const r = int(sig.slice(0, 32)), s = int(sig.slice(32));
  return cat(new Uint8Array([0x30, r.length + s.length]), r, s);
}

class TestAuthenticator {
  private counter = 0;
  constructor(private keys: CryptoKeyPair, readonly credId: Uint8Array) {}
  static async create() {
    const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    return new TestAuthenticator(keys, crypto.getRandomValues(new Uint8Array(32)));
  }
  private origin(rpId: string) { return rpId === 'admin.test' || !rpId ? 'https://admin.test' : `https://${rpId}`; }
  async register(o: any) {
    const rpId: string = o.rp?.id ?? 'admin.test';
    const jwk = await crypto.subtle.exportKey('jwk', this.keys.publicKey);
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, fromB64u(jwk.x!)], [-3, fromB64u(jwk.y!)]]));
    const credLen = new Uint8Array([0, this.credId.length]);
    const authData = cat(await sha256(new TextEncoder().encode(rpId)), new Uint8Array([0x45]), new Uint8Array([0, 0, 0, 0]),
      new Uint8Array(16), credLen, this.credId, cose);
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: o.challenge, origin: this.origin(rpId), crossOrigin: false }));
    const attestationObject = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    const id = b64u(this.credId);
    return { id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(attestationObject), transports: ['internal'] } };
  }
  async assert(o: any, opt: { tamper?: boolean } = {}) {
    const rpId: string = o.rpId ?? 'admin.test';
    this.counter++;
    const authData = cat(await sha256(new TextEncoder().encode(rpId)), new Uint8Array([0x05]),
      new Uint8Array([(this.counter >>> 24) & 255, (this.counter >>> 16) & 255, (this.counter >>> 8) & 255, this.counter & 255]));
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge: o.challenge, origin: this.origin(rpId), crossOrigin: false }));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.keys.privateKey, cat(authData, await sha256(clientDataJSON))));
    if (opt.tamper) sig[10] ^= 0xff;
    const id = b64u(this.credId);
    return { id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(rawToDer(sig)), userHandle: null } };
  }
}

void code; void uid; void ({} as Session);

describe('Admin manual email confirmation (no mail provider yet)', () => {
  it('identity-admin: SUPERADMIN + step-up + reason confirms email; SUPPORT cannot; audited; second call 409', async () => {
    const body = signupBody();
    const s = await signup(body, { verifyEmail: false });
    await setOrgStatus(s.orgId, 'ACTIVE');
    expectErr(await api(s.session, 'POST', `/api/orgs/${s.orgId}/projects`, newProject()), 403, 'email_unverified');
    const sup = await adminLogin((await createPlatformAdmin('SUPPORT', 'vfsupport')).email);
    expectErr(await adminApi(sup, 'POST', `/api/admin/users/${s.userId}/verify-email`, { reason: 'mail chưa gửi được' }), 403);
    const sa = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'vfsuper')).email);
    expectErr(await adminApi(sa, 'POST', `/api/admin/users/${s.userId}/verify-email`, {}), 422);
    okr(await adminApi(sa, 'POST', `/api/admin/users/${s.userId}/verify-email`, { reason: 'mail chưa gửi được' }), 200);
    okr(await api(s.session, 'POST', `/api/orgs/${s.orgId}/projects`, newProject()), [200, 201]);
    expectErr(await adminApi(sa, 'POST', `/api/admin/users/${s.userId}/verify-email`, { reason: 'mail chưa gửi được' }), 409);
    const a = await E.DB.prepare(`SELECT COUNT(*) AS n FROM platform_audit WHERE action = 'user.email_verify' AND object_id = ?`).bind(s.userId).first<{ n: number }>();
    expect(a?.n).toBe(1);
  });
});
