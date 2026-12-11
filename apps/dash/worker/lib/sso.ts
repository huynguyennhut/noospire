// Unified sign-in between the tenant dash and the platform admin plane. Both planes share the `users` table, so
// "one account" is simply the same user row; this module adds a one-time handoff so a signed-in user can open the
// other plane without typing the password again.
//   - issue: the source plane (with a valid session) mints a random code; only sha256(code) is stored; TTL 60 s.
//   - consume: the target plane exchanges the code once (atomic UPDATE … WHERE used_at IS NULL) for a new session.
// The admin plane still applies its own rules after a handoff: platform_admins role required and mandatory MFA
// (the new admin session starts with mfa_at = NULL, exactly like a password login).
import { now, randomToken, sha256Hex } from './util';

export const SSO_TTL_S = 60;
export type SsoPlane = 'ADMIN' | 'DASH';
const CODE_RE = /^[a-z0-9]{40}$/;

export async function issueHandoff(db: D1Database, userId: string, plane: SsoPlane): Promise<{ code: string; expires_at: string }> {
  const code = randomToken(40);
  const t = new Date();
  const expires_at = new Date(t.getTime() + SSO_TTL_S * 1000).toISOString();
  await db.batch([
    db.prepare('DELETE FROM sso_handoffs WHERE expires_at < ?').bind(new Date(t.getTime() - 3600_000).toISOString()),
    db.prepare('INSERT INTO sso_handoffs (code_hash, user_id, plane, created_at, expires_at) VALUES (?,?,?,?,?)')
      .bind(await sha256Hex(`sso:${code}`), userId, plane, t.toISOString(), expires_at),
  ]);
  return { code, expires_at };
}

/** Returns the user id for a valid, unused, unexpired code for `plane` (and burns it), else null. */
export async function consumeHandoff(db: D1Database, code: string, plane: SsoPlane): Promise<string | null> {
  if (!CODE_RE.test(code)) return null;
  const t = now();
  const row = await db.prepare(
    `UPDATE sso_handoffs SET used_at = ? WHERE code_hash = ? AND plane = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id`,
  ).bind(t, await sha256Hex(`sso:${code}`), plane, t).first<{ user_id: string }>();
  return row?.user_id ?? null;
}

export function planeUrl(base: string | undefined, fallback: string, path: string): string {
  return `${(base?.trim() || fallback).replace(/\/+$/, '')}${path}`;
}
