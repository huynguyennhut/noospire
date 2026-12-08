// Sessions (HttpOnly cookie + double-submit CSRF), tenant resolution and source tokens.
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv, Ctx, OrgContext, OrgLimits, OrgStatus, Role, SessionUser } from './types';
import { DEFAULT_LIMITS } from './types';
import { importMaxBytes } from './quotas';
import { HttpError } from './errors';
import { addHours, now, parseJson, randomToken, safeEqual, sha256Hex } from './util';

export const SESSION_COOKIE = 'nd_session';
export const CSRF_COOKIE = 'nd_csrf';
export const CSRF_HEADER = 'x-csrf-token';
const SESSION_HOURS = 12;
const PBKDF2_ITER = 100_000; // Workers WebCrypto caps PBKDF2 at 100k iterations.

/* ---------- Passwords ---------- */
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, iter: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITER);
  return `pbkdf2$sha256$${PBKDF2_ITER}$${b64(salt)}$${b64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, algo, iter, salt, hash] = stored.split('$');
  if (scheme !== 'pbkdf2' || algo !== 'sha256') return false;
  const got = await pbkdf2(password, unb64(salt), Number(iter));
  return safeEqual(b64(got), hash);
}

/* ---------- Sessions ---------- */
export async function createSession(c: Ctx, userId: string): Promise<{ csrf: string }> {
  const token = randomToken(40);
  const csrf = randomToken(32);
  const t = now();
  await c.env.DB.prepare('INSERT INTO sessions (id, user_id, csrf, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?,?)')
    .bind(await sha256Hex(token), userId, csrf, t, addHours(t, SESSION_HOURS), t).run();
  const secure = c.env.COOKIE_SECURE !== 'false';
  setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: SESSION_HOURS * 3600 });
  setCookie(c, CSRF_COOKIE, csrf, { httpOnly: false, secure, sameSite: 'Lax', path: '/', maxAge: SESSION_HOURS * 3600 });
  return { csrf };
}

export async function destroySession(c: Ctx): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256Hex(token)).run();
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  deleteCookie(c, CSRF_COOKIE, { path: '/' });
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Requires a valid session; enforces CSRF on unsafe methods. Sets c.var.user / sessionId. */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in required');
  const sid = await sha256Hex(token);
  const row = await c.env.DB.prepare(
    `SELECT s.id, s.csrf, s.expires_at, u.id AS uid, u.email, u.name, u.locale, u.disabled_at
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
  ).bind(sid).first<{ id: string; csrf: string; expires_at: string; uid: string; email: string; name: string; locale: string; disabled_at: string | null }>();
  if (!row || row.disabled_at || row.expires_at < now()) throw new HttpError(401, 'unauthenticated', 'Session expired');
  if (UNSAFE.has(c.req.method)) {
    const header = c.req.header(CSRF_HEADER) || '';
    if (!header || !safeEqual(header, row.csrf)) throw new HttpError(403, 'csrf', 'CSRF token missing or invalid');
  }
  const user: SessionUser = { id: row.uid, email: row.email, name: row.name, locale: row.locale };
  c.set('user', user);
  c.set('sessionId', row.id);
  await next();
};

/**
 * Resolves the tenant from the URL :orgId + the session user's membership.
 * Non-members get 404 (no existence leak). Must run after requireSession.
 */
export const requireOrg: MiddlewareHandler<AppEnv> = async (c, next) => {
  const orgId = c.req.param('orgId');
  if (!orgId) throw new HttpError(400, 'bad_request', 'orgId required');
  const row = await c.env.DB.prepare(
    `SELECT m.role, m.project_ids, o.settings, o.status, o.plan, o.limits FROM memberships m JOIN organizations o ON o.id = m.org_id
      WHERE m.org_id = ? AND m.user_id = ?`,
  ).bind(orgId, c.get('user').id).first<{ role: Role; project_ids: string | null; settings: string; status: OrgStatus; plan: string; limits: string }>();
  if (!row) throw new HttpError(404, 'not_found', 'Not found');
  const org: OrgContext = {
    orgId,
    role: row.role,
    projectIds: row.project_ids === null ? null : parseJson<string[]>(row.project_ids, []),
    settings: parseJson(row.settings, {}),
    status: row.status,
    plan: row.plan,
    limits: { ...DEFAULT_LIMITS, ...parseJson<Partial<OrgLimits>>(row.limits, {}) },
  };
  // Lifecycle gate. PENDING/REJECTED: only GET /me (to show the waiting/rejected screen).
  // SUSPENDED: read-only. ACTIVE: normal.
  const isMe = /\/api\/orgs\/[^/]+\/me\/?$/.test(c.req.path);
  if ((row.status === 'PENDING' || row.status === 'REJECTED') && !(isMe && c.req.method === 'GET')) {
    throw new HttpError(403, row.status === 'PENDING' ? 'org_pending' : 'org_rejected',
      row.status === 'PENDING' ? 'Organization is awaiting platform approval' : 'Organization was not approved');
  }
  if (row.status === 'SUSPENDED' && UNSAFE.has(c.req.method)) {
    throw new HttpError(403, 'org_suspended', 'Organization is suspended (read-only)');
  }
  // Additive (identity, round 3): self-registered users must verify their email before org writes.
  if (UNSAFE.has(c.req.method)) await assertEmailVerified(c);
  c.set('org', org);
  await next();
};

/** Additive (identity): 403 `email_unverified` while a self-registered user has not confirmed their email. */
export async function assertEmailVerified(c: Ctx): Promise<void> {
  const u = await c.env.DB.prepare('SELECT email_verify_required AS req, email_verified_at AS at FROM users WHERE id = ?')
    .bind(c.get('user').id).first<{ req: number; at: string | null }>();
  if (u && u.req === 1 && !u.at) throw new HttpError(403, 'email_unverified', 'Confirm your email address before making changes');
}

/* ---------- Source tokens (ingestion API, no session/CSRF) ---------- */
export const TOKEN_RE = /^nst_([a-z0-9]{8})_([a-z0-9]{32,})$/;

export async function mintSourceToken(): Promise<{ token: string; prefix: string; hash: string }> {
  const prefix = randomToken(8);
  const token = `nst_${prefix}_${randomToken(40)}`;
  return { token, prefix, hash: await sha256Hex(token) };
}

/** Authenticates `Authorization: Bearer nst_…`. Sets c.var.tokenActor. */
export const requireSourceToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = c.req.header('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  const m = TOKEN_RE.exec(token);
  if (!m) throw new HttpError(401, 'unauthenticated', 'Source token required');
  const row = await c.env.DB.prepare(
    `SELECT t.id, t.prefix, t.secret_hash, t.org_id, t.source_id, t.project_ids, t.revoked_at, s.archived_at, o.status AS org_status, o.limits AS org_limits
       FROM source_tokens t JOIN sources s ON s.id = t.source_id JOIN organizations o ON o.id = t.org_id WHERE t.prefix = ?`,
  ).bind(m[1]).first<{ id: string; prefix: string; secret_hash: string; org_id: string; source_id: string; project_ids: string; revoked_at: string | null; archived_at: string | null; org_status: OrgStatus; org_limits: string }>();
  if (!row || row.revoked_at || row.archived_at || !safeEqual(await sha256Hex(token), row.secret_hash)) {
    throw new HttpError(401, 'unauthenticated', 'Invalid or revoked token');
  }
  if (row.org_status !== 'ACTIVE') throw new HttpError(403, 'org_inactive', 'Organization is not active');
  c.set('tokenActor', { tokenId: row.id, prefix: row.prefix, orgId: row.org_id, sourceId: row.source_id, projectIds: parseJson<string[]>(row.project_ids, []),
    maxImportBytes: importMaxBytes({ ...DEFAULT_LIMITS, ...parseJson<Partial<OrgLimits>>(row.org_limits, {}) }) });
  c.executionCtx.waitUntil(c.env.DB.prepare('UPDATE source_tokens SET last_used_at = ? WHERE id = ?').bind(now(), row.id).run());
  await next();
};

export const actorOf = (c: Ctx): string => {
  const ta = c.get('tokenActor');
  return ta ? `token:${ta.prefix}` : `user:${c.get('user').id}`;
};
