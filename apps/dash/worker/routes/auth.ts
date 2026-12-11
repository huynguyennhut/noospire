// OWNER: core agent (round 1), tenant agent (round 2: self-serve signup, org status on /me),
// identity agent (round 3: email verification, password reset/change, OAuth, workspace_type — PLATFORM_API.md § S1).
// Login (public), logout/me (session), invite acceptance (public or session).
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv, Ctx, Env } from '../lib/types';
import { HttpError, notFound, parseWith, readJsonBody, conflict } from '../lib/errors';
import { createSession, destroySession, hashPassword, requireSession, SESSION_COOKIE, verifyPassword } from '../lib/auth';
import { audit, auditStmt } from '../lib/audit';
import { addHours, id, now, randomToken, sha256Hex } from '../lib/util';
import { newOrgStatements } from './orgs';
import { dashBase, sendMail } from '../lib/mailer';
import { hasDataKey } from '../lib/crypto';
import { consumeHandoff, issueHandoff, planeUrl } from '../lib/sso';
import { OAUTH_COOKIE, OAUTH_TTL_S, checkFlow, fetchProfile, providerEnabled, providers, startFlow, type OAuthProvider } from '../lib/oauth';

const r = new Hono<AppEnv>();

const LOGIN_WINDOW_MIN = 15;
const LOGIN_MAX_FAILURES = 10;
// Valid-format hash used to equalise timing when the email is unknown.
const DUMMY_HASH = 'pbkdf2$sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/** `email` also accepts a username (users.username, 0021): no "@", so it can never shadow an address. */
const LoginBody = z.object({ email: z.union([z.string().trim().email().max(254), z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,31}$/)]), password: z.string().min(1).max(200) });

/** Hash of the normalised email; stored in audit_log.object_id (never the email itself). */
const emailKey = async (email: string) => sha256Hex(`login:${email.trim().toLowerCase()}`);

r.post('/login', async (c) => {
  const body = parseWith(LoginBody, await readJsonBody(c.req, 8 * 1024));
  if (!body.email.includes('@')) {
    // Resolved first, so both names share one failed-attempt counter.
    const u = await c.env.DB.prepare('SELECT email FROM users WHERE username = ?').bind(body.email).first<{ email: string }>();
    if (u) body.email = u.email;
  }
  const key = await emailKey(body.email);
  const since = addHours(now(), -LOGIN_WINDOW_MIN / 60);
  const fails = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.login_failed' AND object_type = 'login' AND object_id = ? AND at > ?`,
  ).bind(key, since).first<{ n: number }>();
  if ((fails?.n ?? 0) >= LOGIN_MAX_FAILURES) {
    throw new HttpError(429, 'rate_limited', 'Too many failed attempts, try again later');
  }
  const user = await c.env.DB.prepare(
    'SELECT id, email, name, locale, password_hash, disabled_at FROM users WHERE email = ?',
  ).bind(body.email.trim()).first<{ id: string; email: string; name: string; locale: string; password_hash: string; disabled_at: string | null }>();
  const ok = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok || user.disabled_at) {
    await audit(c.env.DB, { orgId: null, actor: 'anonymous', action: 'auth.login_failed', objectType: 'login', objectId: key, meta: { reason: user ? (user.disabled_at ? 'disabled' : 'bad_password') : 'unknown' } });
    throw new HttpError(401, 'invalid_credentials', 'Invalid email or password');
  }
  const { csrf } = await createSession(c, user.id);
  await audit(c.env.DB, { orgId: null, actor: `user:${user.id}`, actorLabel: user.name, action: 'auth.login', objectType: 'user', objectId: user.id });
  return c.json({ user: { id: user.id, email: user.email, name: user.name, locale: user.locale }, csrf });
});

r.post('/logout', requireSession, async (c) => {
  const user = c.get('user');
  await audit(c.env.DB, { orgId: null, actor: `user:${user.id}`, actorLabel: user.name, action: 'auth.logout', objectType: 'user', objectId: user.id });
  await destroySession(c);
  return c.body(null, 204);
});

r.get('/me', requireSession, async (c) => {
  const user = c.get('user');
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.name, o.slug, m.role, o.is_demo, o.status, o.status_reason FROM memberships m JOIN organizations o ON o.id = m.org_id
      WHERE m.user_id = ? ORDER BY o.name`,
  ).bind(user.id).all<{ id: string; name: string; slug: string; role: string; is_demo: number; status: string; status_reason: string | null }>();
  const pa = await c.env.DB.prepare('SELECT role FROM platform_admins WHERE user_id = ?').bind(user.id).first<{ role: string }>();
  const ident = await c.env.DB.prepare('SELECT email_verified_at, email_verify_required, password_hash FROM users WHERE id = ?')
    .bind(user.id).first<{ email_verified_at: string | null; email_verify_required: number; password_hash: string }>();
  return c.json({
    user: { id: user.id, email: user.email, name: user.name, locale: user.locale,
      // Additive (identity): false only for self-registered users who have not confirmed yet.
      email_verified: !!ident?.email_verified_at || ident?.email_verify_required !== 1,
      email_verified_at: ident?.email_verified_at ?? null,
      has_password: !!ident && hasUsablePassword(ident.password_hash) },
    orgs: results.map((o) => ({ ...o, is_demo: !!o.is_demo })),
    // Additive (unified sign-in): the same account is a platform admin → the dash offers "Platform admin".
    platform_admin: pa ? { role: pa.role, url: planeUrl(c.env.ADMIN_URL, '/', '/') } : null,
  });
});

/* ---------- Unified sign-in (0014): one account for dash + admin ---------- */
// POST /sso/admin  (session + CSRF, platform admins only) → one-time URL that opens the admin plane signed in
//                  (the admin plane still requires its own MFA step).
// POST /sso/consume (public) {code} → dash session for a code issued by the admin plane.
r.post('/sso/admin', requireSession, async (c) => {
  const user = c.get('user');
  const pa = await c.env.DB.prepare('SELECT role FROM platform_admins WHERE user_id = ?').bind(user.id).first<{ role: string }>();
  if (!pa) throw new HttpError(403, 'forbidden', 'This account is not a platform administrator');
  const h = await issueHandoff(c.env.DB, user.id, 'ADMIN');
  await audit(c.env.DB, { orgId: null, actor: `user:${user.id}`, actorLabel: user.name, action: 'auth.sso_issue', objectType: 'user', objectId: user.id, meta: { plane: 'ADMIN' } });
  return c.json({ url: planeUrl(c.env.ADMIN_URL, '', `/sso#code=${h.code}`), expires_at: h.expires_at });
});

r.post('/sso/consume', async (c) => {
  const b = parseWith(z.object({ code: z.string().trim().max(64) }).strict(), await readJsonBody(c.req, 1024));
  const uid = await consumeHandoff(c.env.DB, b.code, 'DASH');
  const user = uid ? await c.env.DB.prepare('SELECT id, email, name, locale, disabled_at FROM users WHERE id = ?').bind(uid)
    .first<{ id: string; email: string; name: string; locale: string; disabled_at: string | null }>() : null;
  if (!user || user.disabled_at) throw new HttpError(401, 'invalid_code', 'The sign-in link is invalid or has expired');
  const { csrf } = await createSession(c, user.id);
  await audit(c.env.DB, { orgId: null, actor: `user:${user.id}`, actorLabel: user.name, action: 'auth.sso_login', objectType: 'user', objectId: user.id, meta: { from: 'ADMIN' } });
  return c.json({ user: { id: user.id, email: user.email, name: user.name, locale: user.locale }, csrf });
});

/* ---------- Self-serve signup (round 2) ---------- */
const SIGNUP_WINDOW_MIN = 60;
const SIGNUP_MAX_ATTEMPTS = 5;
const opt = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : undefined));

const SignupBody = z.object({
  // Additive (identity): PERSONAL workspaces need no company fields (org_name defaults from the user's name).
  workspace_type: z.enum(['PERSONAL', 'BUSINESS', 'AGENCY']).default('BUSINESS'),
  org_name: z.string().trim().max(100).optional().transform((v) => (v ? v : undefined)),
  industry: opt(100),
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(12).max(200),
  profile: z.object({
    contact_name: opt(100),
    contact_phone: z.string().trim().max(40).regex(/^[0-9+().\s-]*$/, 'phone').optional().transform((v) => (v ? v : undefined)),
    website: z.string().trim().max(200).optional().transform((v) => (v ? v : undefined))
      .refine((v) => !v || /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(v), 'url'),
    company_size: z.enum(['1-10', '11-50', '51-200', '201-1000', '1000+']).optional(),
    use_case: opt(1000),
  }).strict().default({}),
}).strict().superRefine((b, ctx) => {
  if (b.workspace_type !== 'PERSONAL' && (!b.org_name || b.org_name.length < 2)) {
    ctx.addIssue({ code: z.ZodIssueCode.too_small, minimum: 2, type: 'string', inclusive: true, path: ['org_name'], message: 'org_name is required (≥ 2 characters) for BUSINESS/AGENCY workspaces' });
  }
});

/** Per-IP key (hash only; the IP itself is never stored). */
const ipKey = async (c: Ctx) => sha256Hex(`signup:${c.req.header('cf-connecting-ip') || 'unknown'}`);

r.post('/signup', async (c) => {
  if (c.env.ALLOW_SIGNUP !== 'true') throw new HttpError(404, 'not_found', 'Not found');
  const raw = await readJsonBody(c.req, 16 * 1024);
  const db = c.env.DB;
  const key = await ipKey(c);
  const since = addHours(now(), -SIGNUP_WINDOW_MIN / 60);
  const attempts = await db.prepare(
    `SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.signup_attempt' AND object_type = 'signup_ip' AND object_id = ? AND at > ?`,
  ).bind(key, since).first<{ n: number }>();
  if ((attempts?.n ?? 0) >= SIGNUP_MAX_ATTEMPTS) throw new HttpError(429, 'rate_limited', 'Too many sign-up attempts, try again later');
  // Every attempt that reaches validation counts toward the window (also blocks email probing).
  await audit(db, { orgId: null, actor: 'anonymous', action: 'auth.signup_attempt', objectType: 'signup_ip', objectId: key });
  const body = parseWith(SignupBody, raw);
  if (await db.prepare('SELECT 1 FROM users WHERE email = ?').bind(body.email).first()) {
    throw new HttpError(409, 'account_exists', 'An account with this email already exists — sign in instead');
  }
  const t = now();
  const userId = id('usr');
  const user = { id: userId, email: body.email, name: body.name, locale: 'vi' };
  const profile = Object.fromEntries(Object.entries(body.profile).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const orgName = body.org_name && body.org_name.length >= 2 ? body.org_name : `${body.name} — cá nhân`.slice(0, 100);
  const org = await newOrgStatements(db, { name: orgName, industry: body.industry ?? null, status: 'PENDING', profile, user });
  const passwordHash = await hashPassword(body.password);
  const verify = await newAuthToken('VERIFY_EMAIL', VERIFY_TTL_H);
  try {
    await db.batch([
    db.prepare('INSERT INTO users (id, email, name, password_hash, locale, created_at, email_verify_required) VALUES (?,?,?,?,?,?,1)')
      .bind(userId, body.email, body.name, passwordHash, 'vi', t),
    ...org.stmts,
    db.prepare('UPDATE organizations SET workspace_type = ? WHERE id = ?').bind(body.workspace_type, org.orgId),
    tokenStmt(db, verify, userId),
    auditStmt(db, { orgId: org.orgId, actor: `user:${userId}`, actorLabel: body.name, action: 'auth.signup', objectType: 'user', objectId: userId,
      meta: { profile_fields: Object.keys(profile), industry: body.industry ?? null, workspace_type: body.workspace_type } }),
    ]);
  } catch (e) {
    // Concurrent signup with the same email lost the UNIQUE race.
    if (e instanceof Error && /UNIQUE/i.test(e.message)) throw new HttpError(409, 'account_exists', 'An account with this email already exists — sign in instead');
    throw e;
  }
  await mailVerification(c, { email: body.email, name: body.name, locale: 'vi' }, verify.token);
  const { csrf } = await createSession(c, userId);
  return c.json({ user: { ...user, email_verified: false }, csrf, org_id: org.orgId, status: 'PENDING', workspace_type: body.workspace_type, verification_sent: true }, 201);
});

const AcceptBody = z.object({
  token: z.string().min(16).max(200),
  name: z.string().trim().min(1).max(100).optional(),
  password: z.string().min(10).max(200).optional(),
});

/** Runs requireSession when a session cookie is present; returns false when there is none / it is expired. */
async function optionalSession(c: Ctx): Promise<boolean> {
  if (!getCookie(c, SESSION_COOKIE)) return false;
  try {
    await requireSession(c, async () => {});
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) return false;
    throw e; // CSRF failures surface
  }
}

r.post('/invites/accept', async (c) => {
  const body = parseWith(AcceptBody, await readJsonBody(c.req, 8 * 1024));
  const t = now();
  const invite = await c.env.DB.prepare(
    `SELECT i.id, i.org_id, i.email, i.role, i.project_ids FROM invites i
      WHERE i.token_hash = ? AND i.accepted_at IS NULL AND i.expires_at > ?`,
  ).bind(await sha256Hex(body.token), t).first<{ id: string; org_id: string; email: string; role: string; project_ids: string | null }>();
  if (!invite) throw notFound();

  const hasSession = await optionalSession(c);
  let userId: string;
  let userOut: { id: string; email: string; name: string; locale: string };
  let csrf: string;
  const stmts: D1PreparedStatement[] = [];

  if (hasSession) {
    const u = c.get('user');
    if (u.email.toLowerCase() !== invite.email.toLowerCase()) {
      throw new HttpError(403, 'invite_email_mismatch', 'Invite was issued for a different account');
    }
    userId = u.id;
    userOut = u;
    const s = await c.env.DB.prepare('SELECT csrf FROM sessions WHERE id = ?').bind(c.get('sessionId')).first<{ csrf: string }>();
    csrf = s?.csrf ?? '';
  } else {
    if (!body.name || !body.password) {
      throw new HttpError(422, 'validation', 'name and password (≥ 10 chars) are required', [{ path: ['name'], message: 'required' }, { path: ['password'], message: 'required' }]);
    }
    const existing = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(invite.email).first();
    if (existing) throw new HttpError(409, 'account_exists', 'Account exists — sign in, then accept the invite');
    userId = id('usr');
    userOut = { id: userId, email: invite.email, name: body.name, locale: 'vi' };
    // The invite link reached this mailbox, so the address counts as verified (identity, round 3).
    stmts.push(c.env.DB.prepare('INSERT INTO users (id, email, name, password_hash, locale, created_at, email_verified_at) VALUES (?,?,?,?,?,?,?)')
      .bind(userId, invite.email, body.name, await hashPassword(body.password), 'vi', t, t));
    csrf = '';
  }

  const member = await c.env.DB.prepare('SELECT 1 FROM memberships WHERE org_id = ? AND user_id = ?').bind(invite.org_id, userId).first();
  if (member) throw conflict('Already a member of this organization');

  stmts.push(
    c.env.DB.prepare('INSERT INTO memberships (org_id, user_id, role, project_ids, created_at) VALUES (?,?,?,?,?)')
      .bind(invite.org_id, userId, invite.role, invite.project_ids, t),
    c.env.DB.prepare('UPDATE invites SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL').bind(t, invite.id),
    auditStmt(c.env.DB, { orgId: invite.org_id, actor: `user:${userId}`, actorLabel: userOut.name, action: 'member.join', objectType: 'invite', objectId: invite.id, meta: { role: invite.role } }),
  );
  await c.env.DB.batch(stmts);
  if (!hasSession) csrf = (await createSession(c, userId)).csrf;
  return c.json({ user: userOut, csrf, org_id: invite.org_id });
});

/* ======================= S1 identity (round 3, owner: identity) ======================= */
const VERIFY_TTL_H = 48;
const RESET_TTL_MIN = 60;
const RESEND_MAX_PER_HOUR = 3;
const RESET_MAX_PER_HOUR = 3;
const FORGOT_IP_MAX_PER_HOUR = 10;
const CHANGE_MAX_FAILURES = 5;
const OAUTH_PASSWORD = 'oauth$none'; // not a pbkdf2 hash: verifyPassword() always fails

function hasUsablePassword(hash: string): boolean { return hash.startsWith('pbkdf2$'); }

interface NewToken { token: string; hash: string; expiresAt: string; purpose: 'VERIFY_EMAIL' | 'RESET_PASSWORD' }
async function newAuthToken(purpose: NewToken['purpose'], ttlHours: number): Promise<NewToken> {
  const token = randomToken(40);
  return { token, hash: await sha256Hex(token), expiresAt: addHours(now(), ttlHours), purpose };
}
const tokenStmt = (db: D1Database, t: NewToken, userId: string) =>
  db.prepare('INSERT INTO auth_tokens (id, user_id, purpose, created_at, expires_at) VALUES (?,?,?,?,?)').bind(t.hash, userId, t.purpose, now(), t.expiresAt);

async function recentTokens(db: D1Database, userId: string, purpose: NewToken['purpose']): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM auth_tokens WHERE user_id = ? AND purpose = ? AND created_at > ?')
    .bind(userId, purpose, addHours(now(), -1)).first<{ n: number }>();
  return r?.n ?? 0;
}

/** Links carry the token in the URL fragment so it never reaches server logs or Referer headers. */
async function mailVerification(c: Ctx, u: { email: string; name: string; locale: string }, token: string) {
  const link = `${dashBase(c.env, c.req.url)}/verify-email#token=${token}`;
  await sendMail(c.env, { to: u.email, template: 'verify_email', locale: u.locale, vars: { name: u.name, link, hours: String(VERIFY_TTL_H) } });
}

/** Consumes a one-time token (single use, unexpired). Returns its user or null. */
async function consumeToken(db: D1Database, token: string, purpose: NewToken['purpose']) {
  if (!/^[a-z0-9]{20,100}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  const t = now();
  const row = await db.prepare(
    `SELECT a.id, a.user_id, u.email, u.name, u.locale, u.disabled_at FROM auth_tokens a JOIN users u ON u.id = a.user_id
      WHERE a.id = ? AND a.purpose = ? AND a.used_at IS NULL AND a.expires_at > ?`,
  ).bind(hash, purpose, t).first<{ id: string; user_id: string; email: string; name: string; locale: string; disabled_at: string | null }>();
  if (!row || row.disabled_at) return null;
  // Atomic single use: only the request that flips used_at wins.
  const upd = await db.prepare('UPDATE auth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(t, hash).run();
  return upd.meta.changes === 1 ? row : null;
}

const invalidToken = () => new HttpError(400, 'invalid_token', 'This link is invalid, expired or already used');

/* ---------- Email verification ---------- */
const TokenBody = z.object({ token: z.string().trim().min(1).max(200) }).strict();

r.post('/verify-email', async (c) => {
  const body = parseWith(TokenBody, await readJsonBody(c.req, 4 * 1024));
  const row = await consumeToken(c.env.DB, body.token, 'VERIFY_EMAIL');
  if (!row) throw invalidToken();
  const db = c.env.DB;
  await db.batch([
    db.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?').bind(now(), row.user_id),
    auditStmt(db, { orgId: null, actor: `user:${row.user_id}`, actorLabel: row.name, action: 'auth.email_verified', objectType: 'user', objectId: row.user_id }),
  ]);
  return c.json({ ok: true, email_verified: true });
});

r.post('/resend-verification', requireSession, async (c) => {
  const user = c.get('user');
  const db = c.env.DB;
  const u = await db.prepare('SELECT email_verified_at, email_verify_required FROM users WHERE id = ?').bind(user.id).first<{ email_verified_at: string | null; email_verify_required: number }>();
  if (u?.email_verified_at || u?.email_verify_required !== 1) return c.json({ ok: true, already_verified: true });
  if ((await recentTokens(db, user.id, 'VERIFY_EMAIL')) >= RESEND_MAX_PER_HOUR) throw new HttpError(429, 'rate_limited', 'Too many verification emails, try again later');
  const tok = await newAuthToken('VERIFY_EMAIL', VERIFY_TTL_H);
  await db.batch([
    tokenStmt(db, tok, user.id),
    auditStmt(db, { orgId: null, actor: `user:${user.id}`, actorLabel: user.name, action: 'auth.verify_resend', objectType: 'user', objectId: user.id }),
  ]);
  await mailVerification(c, user, tok.token);
  return c.json({ ok: true, sent: true }, 202);
});

/* ---------- Password: forgot / reset / change ---------- */
const ForgotBody = z.object({ email: z.string().trim().toLowerCase().email().max(254) }).strict();
const NewPassword = z.string().min(12).max(200);

r.post('/password/forgot', async (c) => {
  const body = parseWith(ForgotBody, await readJsonBody(c.req, 4 * 1024));
  const db = c.env.DB;
  const ipHash = await sha256Hex(`forgot:${c.req.header('cf-connecting-ip') || 'unknown'}`);
  const n = await db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.password_forgot' AND object_type = 'forgot_ip' AND object_id = ? AND at > ?`)
    .bind(ipHash, addHours(now(), -1)).first<{ n: number }>();
  if ((n?.n ?? 0) >= FORGOT_IP_MAX_PER_HOUR) throw new HttpError(429, 'rate_limited', 'Too many requests, try again later');
  await audit(db, { orgId: null, actor: 'anonymous', action: 'auth.password_forgot', objectType: 'forgot_ip', objectId: ipHash });
  // Same 202 and the same timing whether or not the account exists: the work happens after the response.
  const work = (async () => {
    const u = await db.prepare('SELECT id, email, name, locale, disabled_at FROM users WHERE email = ?').bind(body.email)
      .first<{ id: string; email: string; name: string; locale: string; disabled_at: string | null }>();
    if (!u || u.disabled_at) return;
    if ((await recentTokens(db, u.id, 'RESET_PASSWORD')) >= RESET_MAX_PER_HOUR) return;
    const tok = await newAuthToken('RESET_PASSWORD', RESET_TTL_MIN / 60);
    await tokenStmt(db, tok, u.id).run();
    const link = `${dashBase(c.env, c.req.url)}/reset-password#token=${tok.token}`;
    await sendMail(c.env, { to: u.email, template: 'password_reset', locale: u.locale, vars: { name: u.name, link, minutes: String(RESET_TTL_MIN) } });
  })().catch((e) => console.error('password_forgot', e instanceof Error ? e.message : String(e)));
  c.executionCtx.waitUntil(work);
  return c.json({ ok: true }, 202);
});

const ResetBody = z.object({ token: z.string().trim().min(1).max(200), password: NewPassword }).strict();

r.post('/password/reset', async (c) => {
  const body = parseWith(ResetBody, await readJsonBody(c.req, 4 * 1024));
  const row = await consumeToken(c.env.DB, body.token, 'RESET_PASSWORD');
  if (!row) throw invalidToken();
  const db = c.env.DB;
  const t = now();
  await db.batch([
    // Reaching the mailbox also proves the address.
    db.prepare('UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?').bind(await hashPassword(body.password), t, row.user_id),
    db.prepare(`UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = 'RESET_PASSWORD' AND used_at IS NULL`).bind(t, row.user_id),
    // Every session (tenant and admin plane) of this user is revoked.
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.user_id),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').bind(row.user_id),
    auditStmt(db, { orgId: null, actor: `user:${row.user_id}`, actorLabel: row.name, action: 'auth.password_reset', objectType: 'user', objectId: row.user_id, meta: { sessions_revoked: true } }),
  ]);
  await sendMail(c.env, { to: row.email, template: 'password_changed', locale: row.locale, vars: { name: row.name, at: t.slice(0, 16).replace('T', ' ') } });
  return c.json({ ok: true });
});

const ChangeBody = z.object({ current: z.string().max(200).optional(), new: NewPassword }).strict();

r.post('/password/change', requireSession, async (c) => {
  const body = parseWith(ChangeBody, await readJsonBody(c.req, 4 * 1024));
  const user = c.get('user');
  const db = c.env.DB;
  const fails = await db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.password_change_failed' AND object_id = ? AND at > ?`)
    .bind(user.id, addHours(now(), -LOGIN_WINDOW_MIN / 60)).first<{ n: number }>();
  if ((fails?.n ?? 0) >= CHANGE_MAX_FAILURES) throw new HttpError(429, 'rate_limited', 'Too many failed attempts, try again later');
  const u = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first<{ password_hash: string }>();
  if (!u) throw new HttpError(401, 'unauthenticated', 'Session expired');
  // Accounts created through OAuth have no password yet and may set one without `current`.
  if (hasUsablePassword(u.password_hash) && !(await verifyPassword(body.current ?? '', u.password_hash))) {
    await audit(db, { orgId: null, actor: `user:${user.id}`, actorLabel: user.name, action: 'auth.password_change_failed', objectType: 'user', objectId: user.id });
    throw new HttpError(400, 'invalid_password', 'Current password is incorrect');
  }
  if (body.current && body.current === body.new) throw new HttpError(422, 'validation', 'The new password must differ from the current one', [{ path: ['new'], message: 'same_as_current' }]);
  const t = now();
  await db.batch([
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(body.new), user.id),
    // Other sessions are signed out; this one stays.
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').bind(user.id, c.get('sessionId')),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').bind(user.id),
    auditStmt(db, { orgId: null, actor: `user:${user.id}`, actorLabel: user.name, action: 'auth.password_change', objectType: 'user', objectId: user.id }),
  ]);
  await sendMail(c.env, { to: user.email, template: 'password_changed', locale: user.locale, vars: { name: user.name, at: t.slice(0, 16).replace('T', ' ') } });
  return c.json({ ok: true });
});

/* ---------- OAuth (GitHub, Google) ---------- */
r.get('/providers', (c) => c.json(providers(c.env)));

const asProvider = (p: string): OAuthProvider | null => (p === 'github' || p === 'google' ? p : null);
const safeNextPath = (n: string | undefined) => (n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/api') && n.length < 500 ? n : '/');
const callbackUrl = (env: Env, reqUrl: string, p: OAuthProvider) => `${dashBase(env, reqUrl)}/api/auth/oauth/${p}/callback`;
const oauthFail = (c: Ctx, code: string) => c.redirect(`/login?oauth_error=${encodeURIComponent(code)}`, 302);

r.get('/oauth/:provider/start', async (c) => {
  const p = asProvider(c.req.param('provider'));
  if (!p || !providerEnabled(c.env, p)) throw new HttpError(404, 'provider_disabled', 'This sign-in provider is not enabled');
  if (!hasDataKey(c.env)) return oauthFail(c, 'unavailable');
  const { url, cookie } = await startFlow(c.env, p, callbackUrl(c.env, c.req.url, p), safeNextPath(c.req.query('next')));
  setCookie(c, OAUTH_COOKIE, cookie, { httpOnly: true, secure: c.env.COOKIE_SECURE !== 'false', sameSite: 'Lax', path: '/api/auth/oauth', maxAge: OAUTH_TTL_S });
  return c.redirect(url, 302);
});

r.get('/oauth/:provider/callback', async (c) => {
  const p = asProvider(c.req.param('provider'));
  if (!p || !providerEnabled(c.env, p)) return oauthFail(c, 'provider_disabled');
  const flow = hasDataKey(c.env) ? await checkFlow(c.env, p, getCookie(c, OAUTH_COOKIE), c.req.query('state')) : null;
  deleteCookie(c, OAUTH_COOKIE, { path: '/api/auth/oauth' });
  if (!flow) return oauthFail(c, 'state');
  if (c.req.query('error')) return oauthFail(c, 'denied');
  const code = c.req.query('code');
  if (!code || code.length > 2000) return oauthFail(c, 'state');
  const db = c.env.DB;
  const PROVIDER = p === 'github' ? 'GITHUB' : 'GOOGLE';
  let profile;
  try {
    profile = await fetchProfile(c.env, p, code, flow.verifier, callbackUrl(c.env, c.req.url, p));
  } catch (e) {
    await audit(db, { orgId: null, actor: 'anonymous', action: 'auth.oauth_failed', objectType: 'oauth', objectId: PROVIDER, meta: { reason: e instanceof Error ? e.message : 'error' } });
    return oauthFail(c, 'provider_error');
  }
  const t = now();
  let userId: string;
  let label: string;
  const linked = await db.prepare(
    'SELECT u.id, u.name, u.disabled_at FROM oauth_identities o JOIN users u ON u.id = o.user_id WHERE o.provider = ? AND o.subject = ?',
  ).bind(PROVIDER, profile.subject).first<{ id: string; name: string; disabled_at: string | null }>();
  if (linked) {
    if (linked.disabled_at) return oauthFail(c, 'account_disabled');
    userId = linked.id; label = linked.name;
    await audit(db, { orgId: null, actor: `user:${userId}`, actorLabel: label, action: 'auth.oauth_login', objectType: 'user', objectId: userId, meta: { provider: PROVIDER } });
  } else {
    if (!profile.email) return oauthFail(c, 'no_email');
    // Only a provider-verified address may be linked to, or create, an account.
    if (!profile.emailVerified) return oauthFail(c, 'email_unverified');
    const existing = await db.prepare('SELECT id, name, disabled_at FROM users WHERE email = ?').bind(profile.email).first<{ id: string; name: string; disabled_at: string | null }>();
    if (existing) {
      if (existing.disabled_at) return oauthFail(c, 'account_disabled');
      userId = existing.id; label = existing.name;
      await db.batch([
        db.prepare('INSERT INTO oauth_identities (provider, subject, user_id, email, created_at) VALUES (?,?,?,?,?)').bind(PROVIDER, profile.subject, userId, profile.email, t),
        db.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?').bind(t, userId),
        auditStmt(db, { orgId: null, actor: `user:${userId}`, actorLabel: label, action: 'auth.oauth_link', objectType: 'user', objectId: userId, meta: { provider: PROVIDER } }),
      ]);
    } else {
      if (c.env.ALLOW_SIGNUP !== 'true') return oauthFail(c, 'signup_disabled');
      userId = id('usr'); label = profile.name;
      await db.batch([
        db.prepare('INSERT INTO users (id, email, name, password_hash, locale, created_at, email_verified_at) VALUES (?,?,?,?,?,?,?)')
          .bind(userId, profile.email, profile.name, OAUTH_PASSWORD, 'vi', t, t),
        db.prepare('INSERT INTO oauth_identities (provider, subject, user_id, email, created_at) VALUES (?,?,?,?,?)').bind(PROVIDER, profile.subject, userId, profile.email, t),
        auditStmt(db, { orgId: null, actor: `user:${userId}`, actorLabel: label, action: 'auth.signup', objectType: 'user', objectId: userId, meta: { provider: PROVIDER } }),
      ]);
    }
  }
  await createSession(c, userId);
  return c.redirect(flow.next, 302);
});

export default r;
