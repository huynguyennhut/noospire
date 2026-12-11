// Platform-admin TOTP check usable outside the admin plane (the Telegram bot's infra actions). Same rules as the
// admin plane's checkTotp: the secret is decrypted with DATA_KEY (AAD bound to the user), the accepted step is
// recorded atomically so a code cannot be replayed, and failures are rate-limited through platform_audit.
import type { Env } from './types';
import { decryptString, hasDataKey } from './crypto';
import { verifyTotp } from './totp';

export const ADMIN_TOTP_MAX_FAILURES = 5;

export async function platformAdminRole(db: D1Database, userId: string): Promise<'SUPERADMIN' | 'SUPPORT' | null> {
  const r = await db.prepare(`SELECT p.role FROM platform_admins p JOIN users u ON u.id = p.user_id WHERE p.user_id = ? AND u.disabled_at IS NULL`)
    .bind(userId).first<{ role: 'SUPERADMIN' | 'SUPPORT' }>();
  return r?.role ?? null;
}

export async function adminTotpLocked(db: D1Database, userId: string): Promise<boolean> {
  const since = new Date(Date.now() - 15 * 60_000).toISOString();
  const f = await db.prepare(`SELECT COUNT(*) AS n FROM platform_audit WHERE action = 'admin.mfa_failed' AND object_id = ? AND at > ?`).bind(userId, since).first<{ n: number }>();
  return (f?.n ?? 0) >= ADMIN_TOTP_MAX_FAILURES;
}

/** true when `code` is a fresh, valid TOTP for this platform admin (and records the step). */
export async function verifyAdminTotp(env: Env, userId: string, code: string): Promise<boolean> {
  if (!/^\d{6}$/.test(code.trim()) || !hasDataKey(env)) return false;
  const db = env.DB;
  const p = await db.prepare('SELECT totp_secret_enc, totp_enabled_at, totp_last_step FROM platform_admins WHERE user_id = ?')
    .bind(userId).first<{ totp_secret_enc: string | null; totp_enabled_at: string | null; totp_last_step: number | null }>();
  if (!p?.totp_enabled_at || !p.totp_secret_enc) return false;
  const secret = await decryptString(env, p.totp_secret_enc, `platform_admins.totp:${userId}`);
  const step = await verifyTotp(secret, code.trim(), p.totp_last_step);
  if (step === null) return false;
  const upd = await db.prepare('UPDATE platform_admins SET totp_last_step = ? WHERE user_id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)').bind(step, userId, step).run();
  return upd.meta.changes === 1;
}
