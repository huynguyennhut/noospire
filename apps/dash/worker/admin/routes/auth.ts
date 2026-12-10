// OWNER: admin-api agent (WORKPLAN2: login/logout/me), identity agent (WORKPLAN3: mandatory MFA —
// TOTP + recovery codes + passkeys, step-up, password change). Contract: docs/ADMIN_API.md § Auth,
// docs/PLATFORM_API.md § S1 Admin.
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, parseWith, readJsonBody } from '../../lib/errors';
import { hashPassword, verifyPassword } from '../../lib/auth';
import { addHours, id, now, parseJson, safeEqual, sha256Hex } from '../../lib/util';
import { b64urlEncode, decryptString, encryptString, requireDataKey } from '../../lib/crypto';
import { generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, otpauthUri, verifyTotp } from '../../lib/totp';
import { consumeHandoff, issueHandoff, planeUrl } from '../../lib/sso';
import { newChallenge, rpFrom, verifyAssertion, verifyRegistration, type AssertionInput, type RegistrationInput } from '../../lib/webauthn';
import {
  CSRF_HEADER, STEP_UP_MINUTES, createAdminSession, destroyAdminSession, mfaOptional, peekAdminSession, platformAudit,
  requireAdmin, requireRecentAuth, type AdminCtx, type AdminEnv, type AdminRole, type AdminUser,
} from '../lib';

const r = new Hono<AdminEnv>();

const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60_000;

const LoginBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(512),
}).strict();

// Equalises timing for unknown emails / non-admins (always run one PBKDF2).
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hashPassword('noospire-admin-timing-equaliser'));

async function mfaInfo(db: D1Database, userId: string) {
  const p = await db.prepare(`SELECT totp_enabled_at, (SELECT COUNT(*) FROM webauthn_credentials w WHERE w.user_id = ? AND w.plane = 'ADMIN') AS passkeys,
    recovery_codes FROM platform_admins WHERE user_id = ?`).bind(userId, userId).first<{ totp_enabled_at: string | null; passkeys: number; recovery_codes: string | null }>();
  return { totpEnabled: !!p?.totp_enabled_at, passkeys: p?.passkeys ?? 0, recoveryLeft: parseJson<string[]>(p?.recovery_codes, []).length };
}

r.post('/login', async (c) => {
  const body = parseWith(LoginBody, await readJsonBody(c.req, 4 * 1024));
  const db = c.env.DB;
  const emailHash = await sha256Hex(body.email);
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const fails = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_audit WHERE action = 'admin.login_failed' AND object_id = ? AND at > ?`,
  ).bind(emailHash, since).first<{ n: number }>();
  if ((fails?.n ?? 0) >= MAX_FAILURES) throw new HttpError(429, 'rate_limited', 'Too many failed attempts, try again later');

  const row = await db.prepare(
    `SELECT u.id, u.email, u.name, u.password_hash, u.disabled_at, p.role
       FROM users u LEFT JOIN platform_admins p ON p.user_id = u.id WHERE u.email = ?`,
  ).bind(body.email).first<{ id: string; email: string; name: string; password_hash: string; disabled_at: string | null; role: AdminRole | null }>();

  const ok = await verifyPassword(body.password, row?.password_hash ?? await getDummyHash());
  if (!row || !ok || !row.role || row.disabled_at) {
    // Same 401 for unknown email, wrong password, non-admin and disabled user (no enumeration).
    await platformAudit(db, { admin: null, action: 'admin.login_failed', objectType: 'email_hash', objectId: emailHash, meta: {} });
    throw new HttpError(401, 'invalid_credentials', 'Invalid email or password');
  }
  // Step 1 only: the session starts with mfa_at NULL (limited) until TOTP / recovery code / passkey.
  const { csrf } = await createAdminSession(c, row.id);
  const admin = { id: row.id, email: row.email, name: row.name, role: row.role };
  await platformAudit(db, { admin, action: 'admin.login', objectType: 'user', objectId: row.id, meta: { at: now(), step: 'password' } });
  const m = await mfaInfo(db, row.id);
  return c.json({
    admin, csrf,
    mfa_required: m.totpEnabled,
    mfa_enroll_required: !m.totpEnabled,
    methods: { totp: m.totpEnabled, passkey: m.passkeys > 0, recovery: m.recoveryLeft > 0 },
    mfa_optional: mfaOptional(c.env),
  });
});

r.post('/logout', requireAdmin, async (c) => {
  const admin = c.get('admin');
  await destroyAdminSession(c);
  await platformAudit(c.env.DB, { admin, action: 'admin.logout', objectType: 'user', objectId: admin.id, meta: {} });
  return c.json({ ok: true });
});

r.get('/me', requireAdmin, async (c) => {
  const admin = c.get('admin');
  const s = c.get('adminMfa');
  const m = await mfaInfo(c.env.DB, admin.id);
  const stepUntil = s.stepUpAt ? new Date(new Date(s.stepUpAt).getTime() + STEP_UP_MINUTES * 60_000).toISOString() : null;
  return c.json({
    admin,
    mfa: {
      verified: !!s.mfaAt,
      totp_enabled: m.totpEnabled,
      enroll_required: !m.totpEnabled,
      passkeys: m.passkeys,
      recovery_codes_left: m.recoveryLeft,
      step_up_until: stepUntil && stepUntil > now() ? stepUntil : null,
      optional: mfaOptional(c.env),
    },
  });
});

/* ======================= Unified sign-in (0014) ======================= */
// POST /sso       (public) {code}: a code minted by the dash for a signed-in platform admin → admin session.
//                 Same rules as a password login: platform_admins role, not disabled, and MFA still required next.
// POST /sso/dash  (admin session, MFA done) → one-time URL that opens the tenant dash signed in as the same user.
r.post('/sso', async (c) => {
  const b = parseWith(z.object({ code: z.string().trim().max(64) }).strict(), await readJsonBody(c.req, 1024));
  const db = c.env.DB;
  const uid = await consumeHandoff(db, b.code, 'ADMIN');
  const row = uid ? await db.prepare(
    `SELECT u.id, u.email, u.name, u.disabled_at, p.role FROM users u JOIN platform_admins p ON p.user_id = u.id WHERE u.id = ?`,
  ).bind(uid).first<{ id: string; email: string; name: string; disabled_at: string | null; role: AdminRole }>() : null;
  if (!row || row.disabled_at) {
    await platformAudit(db, { admin: null, action: 'admin.login_failed', objectType: 'sso', objectId: uid ?? 'invalid', meta: { via: 'sso' } });
    throw new HttpError(401, 'invalid_code', 'The sign-in link is invalid or has expired');
  }
  const { csrf } = await createAdminSession(c, row.id);
  const admin = { id: row.id, email: row.email, name: row.name, role: row.role };
  await platformAudit(db, { admin, action: 'admin.sso_login', objectType: 'user', objectId: row.id, meta: { from: 'DASH' } });
  const m = await mfaInfo(db, row.id);
  return c.json({
    admin, csrf, mfa_required: m.totpEnabled, mfa_enroll_required: !m.totpEnabled,
    methods: { totp: m.totpEnabled, passkey: m.passkeys > 0, recovery: m.recoveryLeft > 0 }, mfa_optional: mfaOptional(c.env),
  });
});

r.post('/sso/dash', requireAdmin, async (c) => {
  const admin = c.get('admin');
  const h = await issueHandoff(c.env.DB, admin.id, 'DASH');
  await platformAudit(c.env.DB, { admin, action: 'admin.sso_issue', objectType: 'user', objectId: admin.id, meta: { plane: 'DASH' } });
  return c.json({ url: planeUrl(c.env.DASH_URL, '', `/sso#code=${h.code}`), expires_at: h.expires_at });
});

/* ======================= MFA (identity) ======================= */
const secretAad = (userId: string) => `platform_admins.totp:${userId}`;

async function mfaRateLimit(db: D1Database, userId: string, action: 'admin.mfa_failed' | 'admin.step_up_failed' | 'admin.password_change_failed') {
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const f = await db.prepare('SELECT COUNT(*) AS n FROM platform_audit WHERE action = ? AND object_id = ? AND at > ?').bind(action, userId, since).first<{ n: number }>();
  if ((f?.n ?? 0) >= MAX_FAILURES) throw new HttpError(429, 'rate_limited', 'Too many failed attempts, try again later');
}

/** Checks a TOTP code for the admin and records the accepted step atomically (replay guard). */
async function checkTotp(c: AdminCtx, userId: string, code: string): Promise<boolean> {
  const db = c.env.DB;
  const p = await db.prepare('SELECT totp_secret_enc, totp_enabled_at, totp_last_step FROM platform_admins WHERE user_id = ?')
    .bind(userId).first<{ totp_secret_enc: string | null; totp_enabled_at: string | null; totp_last_step: number | null }>();
  if (!p?.totp_enabled_at || !p.totp_secret_enc) return false;
  requireDataKey(c.env);
  const secret = await decryptString(c.env, p.totp_secret_enc, secretAad(userId));
  const step = await verifyTotp(secret, code, p.totp_last_step);
  if (step === null) return false;
  const upd = await db.prepare('UPDATE platform_admins SET totp_last_step = ? WHERE user_id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)')
    .bind(step, userId, step).run();
  return upd.meta.changes === 1;
}

/** Consumes one recovery code (atomic compare-and-swap on the hash list). */
async function useRecoveryCode(db: D1Database, userId: string, code: string): Promise<{ ok: boolean; left: number }> {
  const row = await db.prepare('SELECT recovery_codes FROM platform_admins WHERE user_id = ?').bind(userId).first<{ recovery_codes: string | null }>();
  if (!row?.recovery_codes) return { ok: false, left: 0 };
  const list = parseJson<string[]>(row.recovery_codes, []);
  const h = await hashRecoveryCode(code);
  let idx = -1;
  list.forEach((x, i) => { if (safeEqual(x, h)) idx = i; });
  if (idx < 0) return { ok: false, left: list.length };
  const next = list.filter((_, i) => i !== idx);
  const upd = await db.prepare('UPDATE platform_admins SET recovery_codes = ? WHERE user_id = ? AND recovery_codes = ?').bind(JSON.stringify(next), userId, row.recovery_codes).run();
  return { ok: upd.meta.changes === 1, left: next.length };
}

/** Re-enrolment (TOTP already on) needs a fully verified session + recent step-up. */
function guardReenrol(c: AdminCtx) {
  const s = c.get('adminMfa');
  if (!s.totpEnabled) return;
  if (!s.mfaAt && !mfaOptional(c.env)) throw new HttpError(403, 'mfa_required', 'Multi-factor authentication required');
  requireRecentAuth(c);
}

r.post('/mfa/totp/setup', requireAdmin, async (c) => {
  requireDataKey(c.env);
  guardReenrol(c);
  const admin = c.get('admin');
  const secret = generateTotpSecret();
  await c.env.DB.prepare('UPDATE platform_admins SET totp_pending_enc = ? WHERE user_id = ?')
    .bind(await encryptString(c.env, secret, secretAad(admin.id)), admin.id).run();
  return c.json({ otpauth_uri: otpauthUri(secret, admin.email), secret });
});

const CodeBody = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).strict();

r.post('/mfa/totp/confirm', requireAdmin, async (c) => {
  requireDataKey(c.env);
  guardReenrol(c);
  const body = parseWith(CodeBody, await readJsonBody(c.req, 1024));
  const admin = c.get('admin');
  const db = c.env.DB;
  await mfaRateLimit(db, admin.id, 'admin.mfa_failed');
  const p = await db.prepare('SELECT totp_pending_enc FROM platform_admins WHERE user_id = ?').bind(admin.id).first<{ totp_pending_enc: string | null }>();
  if (!p?.totp_pending_enc) throw new HttpError(409, 'no_pending_setup', 'Start TOTP setup first');
  const secret = await decryptString(c.env, p.totp_pending_enc, secretAad(admin.id));
  const step = await verifyTotp(secret, body.code, null);
  if (step === null) {
    await platformAudit(db, { admin, action: 'admin.mfa_failed', objectType: 'user', objectId: admin.id, meta: { method: 'totp_confirm' } });
    throw new HttpError(400, 'invalid_code', 'The code is not valid');
  }
  const { codes, hashes } = await generateRecoveryCodes(10);
  const t = now();
  await db.batch([
    db.prepare(`UPDATE platform_admins SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL, totp_enabled_at = ?, totp_last_step = ?, recovery_codes = ?
                 WHERE user_id = ? AND totp_pending_enc = ?`).bind(t, step, JSON.stringify(hashes), admin.id, p.totp_pending_enc),
    // Enrolling with a valid code completes MFA for this session.
    db.prepare('UPDATE admin_sessions SET mfa_at = ? WHERE id = ?').bind(t, c.get('adminSessionId')),
  ]);
  await platformAudit(db, { admin, action: 'admin.mfa_enrolled', objectType: 'user', objectId: admin.id, meta: { method: 'totp' } });
  return c.json({ recovery_codes: codes });
});

const VerifyBody = z.union([
  z.object({ code: z.string().trim().regex(/^\d{6}$/) }).strict(),
  z.object({ recovery_code: z.string().trim().min(8).max(40) }).strict(),
]);

r.post('/mfa/verify', requireAdmin, async (c) => {
  const body = parseWith(VerifyBody, await readJsonBody(c.req, 1024));
  const admin = c.get('admin');
  const db = c.env.DB;
  await mfaRateLimit(db, admin.id, 'admin.mfa_failed');
  if (!c.get('adminMfa').totpEnabled) throw new HttpError(409, 'mfa_enroll_required', 'Set up an authenticator first');
  let ok = false;
  let method = 'totp';
  let left: number | undefined;
  if ('code' in body) ok = await checkTotp(c, admin.id, body.code);
  else { method = 'recovery_code'; const r2 = await useRecoveryCode(db, admin.id, body.recovery_code); ok = r2.ok; left = r2.left; }
  if (!ok) {
    await platformAudit(db, { admin, action: 'admin.mfa_failed', objectType: 'user', objectId: admin.id, meta: { method } });
    throw new HttpError(400, 'invalid_code', 'The code is not valid');
  }
  await db.prepare('UPDATE admin_sessions SET mfa_at = ? WHERE id = ?').bind(now(), c.get('adminSessionId')).run();
  await platformAudit(db, { admin, action: method === 'totp' ? 'admin.mfa_verified' : 'admin.recovery_used', objectType: 'user', objectId: admin.id, meta: { method, recovery_codes_left: left ?? null } });
  return c.json({ ok: true, method, recovery_codes_left: left ?? null });
});

r.post('/mfa/recovery-codes', requireAdmin, async (c) => {
  requireRecentAuth(c);
  const admin = c.get('admin');
  if (!c.get('adminMfa').totpEnabled) throw new HttpError(409, 'mfa_enroll_required', 'Set up an authenticator first');
  const { codes, hashes } = await generateRecoveryCodes(10);
  await c.env.DB.prepare('UPDATE platform_admins SET recovery_codes = ? WHERE user_id = ?').bind(JSON.stringify(hashes), admin.id).run();
  await platformAudit(c.env.DB, { admin, action: 'admin.recovery_regenerated', objectType: 'user', objectId: admin.id, meta: {} });
  return c.json({ recovery_codes: codes });
});

/* ---------- Step-up: password + current TOTP code ---------- */
const StepUpBody = z.object({ password: z.string().min(1).max(512), code: z.string().trim().regex(/^\d{6}$/) }).strict();

r.post('/step-up', requireAdmin, async (c) => {
  const body = parseWith(StepUpBody, await readJsonBody(c.req, 2048));
  const admin = c.get('admin');
  const db = c.env.DB;
  await mfaRateLimit(db, admin.id, 'admin.step_up_failed');
  if (!c.get('adminMfa').totpEnabled) throw new HttpError(409, 'mfa_enroll_required', 'Set up an authenticator first');
  const u = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(admin.id).first<{ password_hash: string }>();
  const pwOk = await verifyPassword(body.password, u?.password_hash ?? await getDummyHash());
  const codeOk = pwOk && await checkTotp(c, admin.id, body.code);
  if (!pwOk || !codeOk) {
    await platformAudit(db, { admin, action: 'admin.step_up_failed', objectType: 'user', objectId: admin.id, meta: {} });
    throw new HttpError(400, 'invalid_credentials', 'Password or code is not valid');
  }
  const t = now();
  await db.prepare('UPDATE admin_sessions SET step_up_at = ?, mfa_at = COALESCE(mfa_at, ?) WHERE id = ?').bind(t, t, c.get('adminSessionId')).run();
  await platformAudit(db, { admin, action: 'admin.step_up', objectType: 'user', objectId: admin.id, meta: { method: 'password+totp' } });
  return c.json({ ok: true, step_up_until: new Date(Date.now() + STEP_UP_MINUTES * 60_000).toISOString() });
});

/* ---------- Password change ---------- */
const PwBody = z.object({ current: z.string().min(1).max(512), new: z.string().min(12).max(200) }).strict();

r.post('/password/change', requireAdmin, async (c) => {
  const body = parseWith(PwBody, await readJsonBody(c.req, 2048));
  const admin = c.get('admin');
  const db = c.env.DB;
  await mfaRateLimit(db, admin.id, 'admin.password_change_failed');
  const u = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(admin.id).first<{ password_hash: string }>();
  if (!u || !(await verifyPassword(body.current, u.password_hash))) {
    await platformAudit(db, { admin, action: 'admin.password_change_failed', objectType: 'user', objectId: admin.id, meta: {} });
    throw new HttpError(400, 'invalid_password', 'Current password is incorrect');
  }
  if (body.current === body.new) throw new HttpError(422, 'validation', 'The new password must differ from the current one', [{ path: ['new'], message: 'same_as_current' }]);
  await db.batch([
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(body.new), admin.id),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ? AND id != ?').bind(admin.id, c.get('adminSessionId')),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(admin.id),
  ]);
  await platformAudit(db, { admin, action: 'admin.password_change', objectType: 'user', objectId: admin.id, meta: { other_sessions_revoked: true } });
  return c.json({ ok: true });
});

/* ======================= Passkeys (WebAuthn, plane ADMIN) ======================= */
const rpOf = (c: AdminCtx) => rpFrom(c.env.ADMIN_URL, c.req.url);
const CHALLENGE_TTL_MIN = 5;

async function storeChallenge(db: D1Database, purpose: string, userId: string | null): Promise<string> {
  const challenge = newChallenge();
  await db.batch([
    db.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').bind(now()),
    db.prepare('INSERT INTO webauthn_challenges (id, user_id, challenge, purpose, expires_at) VALUES (?,?,?,?,?)')
      .bind(id('wch'), userId, challenge, purpose, addHours(now(), CHALLENGE_TTL_MIN / 60)),
  ]);
  return challenge;
}

/** Single use: the challenge row is deleted when read. */
async function takeChallenge(db: D1Database, challenge: string, purpose: string): Promise<{ user_id: string | null } | null> {
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(challenge)) return null;
  return db.prepare('DELETE FROM webauthn_challenges WHERE challenge = ? AND purpose = ? AND expires_at > ? RETURNING user_id')
    .bind(challenge, purpose, now()).first<{ user_id: string | null }>();
}

function clientChallenge(clientDataJSON: string): string {
  try {
    const s = clientDataJSON.replace(/-/g, '+').replace(/_/g, '/');
    const cd = JSON.parse(atob(s + '='.repeat((4 - (s.length % 4)) % 4))) as { challenge?: string };
    return typeof cd.challenge === 'string' ? cd.challenge : '';
  } catch { return ''; }
}

const b64u = z.string().max(16_384).regex(/^[A-Za-z0-9_-]*={0,2}$/);

r.post('/passkey/register/options', requireAdmin, async (c) => {
  requireRecentAuth(c);
  const admin = c.get('admin');
  const db = c.env.DB;
  const { results } = await db.prepare(`SELECT id, transports FROM webauthn_credentials WHERE user_id = ? AND plane = 'ADMIN'`).bind(admin.id).all<{ id: string; transports: string | null }>();
  const challenge = await storeChallenge(db, 'ADMIN_REGISTER', admin.id);
  const rp = rpOf(c);
  return c.json({
    publicKey: {
      challenge,
      rp: { id: rp.rpId, name: 'NoosPire Admin' },
      user: { id: b64urlEncode(new TextEncoder().encode(admin.id)), name: admin.email, displayName: admin.name },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      timeout: 120_000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', requireResidentKey: false, userVerification: 'required' },
      excludeCredentials: results.map((x) => ({ type: 'public-key', id: x.id, transports: parseJson<string[]>(x.transports, []) })),
    },
  });
});

const RegisterBody = z.object({
  id: b64u, rawId: b64u.optional(), type: z.literal('public-key').optional(),
  response: z.object({ clientDataJSON: b64u, attestationObject: b64u, transports: z.array(z.string().max(20)).max(10).optional() }).passthrough(),
  transports: z.array(z.string().max(20)).max(10).optional(),
  name: z.string().trim().max(60).optional(),
}).passthrough();

r.post('/passkey/register/verify', requireAdmin, async (c) => {
  requireRecentAuth(c);
  const body = parseWith(RegisterBody, await readJsonBody(c.req, 32 * 1024));
  const admin = c.get('admin');
  const db = c.env.DB;
  const ch = await takeChallenge(db, clientChallenge(body.response.clientDataJSON), 'ADMIN_REGISTER');
  if (!ch || ch.user_id !== admin.id) throw new HttpError(400, 'invalid_challenge', 'Challenge expired or unknown');
  let v;
  try {
    v = await verifyRegistration(body as unknown as RegistrationInput, clientChallenge(body.response.clientDataJSON), rpOf(c));
  } catch (e) {
    await platformAudit(db, { admin, action: 'admin.passkey_failed', objectType: 'user', objectId: admin.id, meta: { step: 'register', reason: e instanceof Error ? e.message : 'error' } });
    throw new HttpError(400, 'passkey_invalid', 'The passkey could not be verified');
  }
  if (await db.prepare('SELECT 1 FROM webauthn_credentials WHERE id = ?').bind(v.credentialId).first()) throw new HttpError(409, 'conflict', 'Passkey already registered');
  const transports = body.response.transports ?? body.transports ?? [];
  const name = body.name || 'Passkey';
  await db.prepare(`INSERT INTO webauthn_credentials (id, user_id, plane, public_key, counter, transports, name, created_at) VALUES (?,?, 'ADMIN', ?,?,?,?,?)`)
    .bind(v.credentialId, admin.id, v.publicKey, v.signCount, JSON.stringify(transports), name, now()).run();
  await platformAudit(db, { admin, action: 'admin.passkey_added', objectType: 'passkey', objectId: v.credentialId, meta: { name, alg: v.alg, fmt: v.fmt } });
  return c.json({ id: v.credentialId, name }, 201);
});

r.post('/passkey/login/options', async (c) => {
  const db = c.env.DB;
  const s = await peekAdminSession(c);
  const challenge = await storeChallenge(db, 'ADMIN_LOGIN', s?.userId ?? null);
  let allow: { type: string; id: string; transports: string[] }[] = [];
  if (s) {
    const { results } = await db.prepare(`SELECT id, transports FROM webauthn_credentials WHERE user_id = ? AND plane = 'ADMIN'`).bind(s.userId).all<{ id: string; transports: string | null }>();
    allow = results.map((x) => ({ type: 'public-key', id: x.id, transports: parseJson<string[]>(x.transports, []) }));
  }
  return c.json({ publicKey: { challenge, rpId: rpOf(c).rpId, timeout: 120_000, userVerification: 'required', allowCredentials: allow } });
});

const AssertBody = z.object({
  id: b64u, rawId: b64u.optional(), type: z.literal('public-key').optional(),
  response: z.object({ clientDataJSON: b64u, authenticatorData: b64u, signature: b64u, userHandle: b64u.nullable().optional() }).passthrough(),
}).passthrough();

/**
 * With a password-only session: completes MFA for that session (and counts as step-up).
 * Without a session: discoverable passkey sign-in (user verification required) → new session with MFA.
 */
r.post('/passkey/login/verify', async (c) => {
  const body = parseWith(AssertBody, await readJsonBody(c.req, 32 * 1024));
  const db = c.env.DB;
  const s = await peekAdminSession(c);
  if (s) {
    const row = await db.prepare('SELECT csrf FROM admin_sessions WHERE id = ?').bind(s.id).first<{ csrf: string }>();
    const h = c.req.header(CSRF_HEADER) || '';
    if (!row || !h || !safeEqual(h, row.csrf)) throw new HttpError(403, 'csrf', 'CSRF token missing or invalid');
  }
  const fail = async (reason: string, userId: string | null) => {
    await platformAudit(db, { admin: null, action: 'admin.passkey_failed', objectType: 'user', objectId: userId ?? 'unknown', meta: { step: 'login', reason } });
    return new HttpError(401, 'passkey_invalid', 'The passkey could not be verified');
  };
  const challenge = clientChallenge(body.response.clientDataJSON);
  const ch = await takeChallenge(db, challenge, 'ADMIN_LOGIN');
  if (!ch) throw await fail('challenge', s?.userId ?? null);
  const cred = await db.prepare(
    `SELECT w.id, w.user_id, w.public_key, w.counter, u.email, u.name, u.disabled_at, p.role FROM webauthn_credentials w
       JOIN users u ON u.id = w.user_id JOIN platform_admins p ON p.user_id = w.user_id WHERE w.id = ? AND w.plane = 'ADMIN'`,
  ).bind(body.id).first<{ id: string; user_id: string; public_key: string; counter: number; email: string; name: string; disabled_at: string | null; role: AdminRole }>();
  if (!cred || cred.disabled_at) throw await fail('unknown_credential', s?.userId ?? null);
  if ((ch.user_id && ch.user_id !== cred.user_id) || (s && s.userId !== cred.user_id)) throw await fail('user_mismatch', cred.user_id);
  let signCount: number;
  try {
    ({ signCount } = await verifyAssertion(body as unknown as AssertionInput, challenge, rpOf(c), { publicKey: cred.public_key, counter: cred.counter }));
  } catch (e) {
    throw await fail(e instanceof Error ? e.message : 'error', cred.user_id);
  }
  const upd = await db.prepare('UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ?').bind(signCount, now(), cred.id, cred.counter).run();
  if (upd.meta.changes !== 1) throw await fail('counter_race', cred.user_id);
  const admin: AdminUser = { id: cred.user_id, email: cred.email, name: cred.name, role: cred.role };
  const t = now();
  let csrf: string | undefined;
  if (s) {
    await db.prepare('UPDATE admin_sessions SET mfa_at = ?, step_up_at = ? WHERE id = ?').bind(t, t, s.id).run();
  } else {
    csrf = (await createAdminSession(c, cred.user_id)).csrf;
    // createAdminSession sets the cookie on the response; mark the new row as MFA-complete.
    await db.prepare(`UPDATE admin_sessions SET mfa_at = ? WHERE user_id = ? AND csrf = ?`).bind(t, cred.user_id, csrf).run();
  }
  await platformAudit(db, { admin, action: s ? 'admin.mfa_verified' : 'admin.login', objectType: 'user', objectId: admin.id, meta: { method: 'passkey' } });
  return c.json({ ok: true, admin, ...(csrf ? { csrf } : {}) });
});

r.get('/passkeys', requireAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT id, name, created_at, last_used_at FROM webauthn_credentials WHERE user_id = ? AND plane = 'ADMIN' ORDER BY created_at`)
    .bind(c.get('admin').id).all();
  return c.json({ items: results });
});

r.delete('/passkeys/:id', requireAdmin, async (c) => {
  requireRecentAuth(c);
  const admin = c.get('admin');
  const res = await c.env.DB.prepare(`DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ? AND plane = 'ADMIN'`).bind(c.req.param('id'), admin.id).run();
  if (res.meta.changes !== 1) throw new HttpError(404, 'not_found', 'Not found');
  await platformAudit(c.env.DB, { admin, action: 'admin.passkey_removed', objectType: 'passkey', objectId: c.req.param('id'), meta: {} });
  return c.json({ ok: true });
});

export default r;
