// Admin plane auth + platform audit. Separate cookie/session table from the tenant app so a
// tenant session can never reach the admin API (and vice versa).
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Context, MiddlewareHandler } from 'hono';
import type { Env } from '../lib/types';
import { HttpError } from '../lib/errors';
import { addHours, id, now, randomToken, safeEqual, sha256Hex } from '../lib/util';
import { redactValue } from '../lib/redact';

export type AdminRole = 'SUPERADMIN' | 'SUPPORT';
export interface AdminUser { id: string; email: string; name: string; role: AdminRole }
/** Additive (identity): MFA state of the current admin session (set by requireAdmin). */
export interface AdminMfaState { mfaAt: string | null; stepUpAt: string | null; totpEnabled: boolean }
export type AdminEnv = { Bindings: Env; Variables: { admin: AdminUser; adminSessionId: string; adminMfa: AdminMfaState } };
export type AdminCtx = Context<AdminEnv>;

export const ADMIN_COOKIE = 'na_session';
export const ADMIN_CSRF_COOKIE = 'na_csrf';
export const CSRF_HEADER = 'x-csrf-token';
const ADMIN_SESSION_HOURS = 4;
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function createAdminSession(c: AdminCtx, userId: string): Promise<{ csrf: string }> {
  const token = randomToken(40);
  const csrf = randomToken(32);
  const t = now();
  await c.env.DB.prepare('INSERT INTO admin_sessions (id, user_id, csrf, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?,?)')
    .bind(await sha256Hex(token), userId, csrf, t, addHours(t, ADMIN_SESSION_HOURS), t).run();
  const secure = c.env.COOKIE_SECURE !== 'false';
  // SameSite=Strict: the admin plane is never linked to from other sites.
  setCookie(c, ADMIN_COOKIE, token, { httpOnly: true, secure, sameSite: 'Strict', path: '/', maxAge: ADMIN_SESSION_HOURS * 3600 });
  setCookie(c, ADMIN_CSRF_COOKIE, csrf, { httpOnly: false, secure, sameSite: 'Strict', path: '/', maxAge: ADMIN_SESSION_HOURS * 3600 });
  return { csrf };
}

export async function destroyAdminSession(c: AdminCtx): Promise<void> {
  const token = getCookie(c, ADMIN_COOKIE);
  if (token) await c.env.DB.prepare('DELETE FROM admin_sessions WHERE id = ?').bind(await sha256Hex(token)).run();
  deleteCookie(c, ADMIN_COOKIE, { path: '/' });
  deleteCookie(c, ADMIN_CSRF_COOKIE, { path: '/' });
}

/** Valid admin session + still a platform admin + user not disabled; CSRF on unsafe methods. */
export const requireAdmin: MiddlewareHandler<AdminEnv> = async (c, next) => {
  const token = getCookie(c, ADMIN_COOKIE);
  if (!token) throw new HttpError(401, 'unauthenticated', 'Admin sign-in required');
  const sid = await sha256Hex(token);
  const row = await c.env.DB.prepare(
    `SELECT s.csrf, s.expires_at, s.mfa_at, s.step_up_at, u.id AS uid, u.email, u.name, u.disabled_at, p.role, p.totp_enabled_at
       FROM admin_sessions s JOIN users u ON u.id = s.user_id JOIN platform_admins p ON p.user_id = u.id
      WHERE s.id = ?`,
  ).bind(sid).first<{ csrf: string; expires_at: string; mfa_at: string | null; step_up_at: string | null; uid: string; email: string; name: string; disabled_at: string | null; role: AdminRole; totp_enabled_at: string | null }>();
  if (!row || row.disabled_at || row.expires_at < now()) throw new HttpError(401, 'unauthenticated', 'Admin session expired');
  if (UNSAFE.has(c.req.method)) {
    const h = c.req.header(CSRF_HEADER) || '';
    if (!h || !safeEqual(h, row.csrf)) throw new HttpError(403, 'csrf', 'CSRF token missing or invalid');
  }
  c.set('admin', { id: row.uid, email: row.email, name: row.name, role: row.role });
  c.set('adminSessionId', sid);
  c.set('adminMfa', { mfaAt: row.mfa_at, stepUpAt: row.step_up_at, totpEnabled: !!row.totp_enabled_at });
  // Additive (identity): a password-only session may reach only /api/auth/me, /api/auth/mfa/* and /api/auth/logout.
  if (!row.mfa_at && !mfaOptional(c.env) && !MFA_EXEMPT.test(c.req.path)) {
    throw new HttpError(403, 'mfa_required', 'Multi-factor authentication required');
  }
  await next();
};

/* ---------- Additive (identity, round 3): MFA gate + step-up ---------- */
const MFA_EXEMPT = /^\/api\/auth\/(me|logout|mfa\/.*)$/;
export const STEP_UP_MINUTES = 10;

/**
 * MFA/step-up may be relaxed ONLY in the local demo env with ADMIN_MFA_OPTIONAL=true (used by the
 * pre-MFA test-suite). staging/production always enforce.
 */
export function mfaOptional(env: Env): boolean {
  return env.APP_ENV === 'demo' && env.ADMIN_MFA_OPTIONAL === 'true';
}

/** Privileged mutations: 403 `step_up_required` unless the session re-authenticated within 10 min. */
export function requireStepUp(c: AdminCtx): void {
  if (mfaOptional(c.env)) return;
  const at = c.get('adminMfa')?.stepUpAt;
  if (!at || Date.now() - new Date(at).getTime() > STEP_UP_MINUTES * 60_000) {
    throw new HttpError(403, 'step_up_required', 'Re-authenticate to continue (password + code)');
  }
}

/** Own-credential changes (passkey add/remove, TOTP re-enrol, new recovery codes): MFA or step-up within 10 min. */
export function requireRecentAuth(c: AdminCtx): void {
  if (mfaOptional(c.env)) return;
  const s = c.get('adminMfa');
  const fresh = (at: string | null | undefined) => !!at && Date.now() - new Date(at).getTime() <= STEP_UP_MINUTES * 60_000;
  if (!fresh(s?.mfaAt) && !fresh(s?.stepUpAt)) throw new HttpError(403, 'step_up_required', 'Re-authenticate to continue (password + code)');
}

/** Reads the admin session behind the cookie without enforcing anything (passkey login). */
export async function peekAdminSession(c: AdminCtx): Promise<{ id: string; userId: string; mfaAt: string | null } | null> {
  const token = getCookie(c, ADMIN_COOKIE);
  if (!token) return null;
  const sid = await sha256Hex(token);
  const row = await c.env.DB.prepare(
    `SELECT s.id, s.user_id, s.mfa_at, s.expires_at, u.disabled_at FROM admin_sessions s JOIN users u ON u.id = s.user_id
       JOIN platform_admins p ON p.user_id = u.id WHERE s.id = ?`,
  ).bind(sid).first<{ id: string; user_id: string; mfa_at: string | null; expires_at: string; disabled_at: string | null }>();
  if (!row || row.disabled_at || row.expires_at < now()) return null;
  return { id: row.id, userId: row.user_id, mfaAt: row.mfa_at };
}

/** SUPPORT is read-only; mutations need SUPERADMIN. */
export function requireSuperadmin(c: AdminCtx): void {
  if (c.get('admin').role !== 'SUPERADMIN') throw new HttpError(403, 'forbidden', 'Superadmin required');
}

export type PlatformAction =
  | 'admin.login' | 'admin.login_failed' | 'admin.logout'
  | 'org.approve' | 'org.reject' | 'org.suspend' | 'org.reactivate' | 'org.plan_set' | 'org.limits_set'
  | 'user.disable' | 'user.enable' | 'user.sessions_revoke' | 'user.email_verify' | 'org.ownership_attest' | 'org.ownership_attest_revoke'
  | 'admin.grant' | 'admin.revoke'
  // Additive (identity, round 3):
  | 'admin.mfa_enrolled' | 'admin.mfa_verified' | 'admin.mfa_failed' | 'admin.recovery_used' | 'admin.recovery_regenerated'
  | 'admin.step_up' | 'admin.step_up_failed' | 'admin.passkey_added' | 'admin.passkey_removed' | 'admin.passkey_failed'
  | 'admin.password_change' | 'admin.password_change_failed'
  // Additive (unified sign-in + bot access, 0014):
  | 'admin.sso_login' | 'admin.sso_issue' | 'org.bot_key_issue' | 'org.bot_key_revoke' | 'bot.admin_action'
  // Additive (platform operations, 0017):
  | 'platform.settings_set' | 'platform.mail_test' | 'platform.mail_resend' | 'bot.broadcast' | 'org.ownership_request_approve' | 'org.ownership_request_reject';

export async function platformAudit(db: D1Database, e: {
  admin: AdminUser | null; action: PlatformAction; orgId?: string | null; objectType?: string; objectId?: string; meta?: Record<string, unknown>;
}): Promise<void> {
  await db.prepare('INSERT INTO platform_audit (id, admin_user_id, admin_label, action, org_id, object_type, object_id, meta, at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(id('pau'), e.admin?.id ?? null, e.admin?.name ?? null, e.action, e.orgId ?? null, e.objectType ?? null, e.objectId ?? null,
      JSON.stringify(redactValue(e.meta ?? {})), now()).run();
}

/* ---- Additive (admin-api agent): statement form for D1 batches. With `onlyIfChanged`, the row is
   inserted only when the previous statement in the same batch changed ≥ 1 row (guards races). ---- */
export function platformAuditStmt(db: D1Database, e: {
  admin: AdminUser | null; action: PlatformAction; orgId?: string | null; objectType?: string; objectId?: string; meta?: Record<string, unknown>;
}, onlyIfChanged = false): D1PreparedStatement {
  const cols = 'INSERT INTO platform_audit (id, admin_user_id, admin_label, action, org_id, object_type, object_id, meta, at)';
  const sql = onlyIfChanged ? `${cols} SELECT ?,?,?,?,?,?,?,?,? WHERE changes() > 0` : `${cols} VALUES (?,?,?,?,?,?,?,?,?)`;
  return db.prepare(sql).bind(id('pau'), e.admin?.id ?? null, e.admin?.name ?? null, e.action, e.orgId ?? null, e.objectType ?? null,
    e.objectId ?? null, JSON.stringify(redactValue(e.meta ?? {})), now());
}
