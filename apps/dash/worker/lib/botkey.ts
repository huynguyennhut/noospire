import { auditStmt } from './audit';
import { HttpError } from './errors';
// Telegram bot access keys. 0014: one admin-issued key per business; 0018: many keys per business (`bot_keys`), each
// with a label (team/person), issued by a platform admin (`nbk_<prefix>_<secret>`, shown once, sha256 stored),
// activated by a business OWNER/ADMIN (dash or bot), revocable one by one. The bot is ON for a business while at
// least one key is activated and not revoked. A chat remembers the key its user activated (requests are attributed).
// Notification pushes to linked chats are not affected (they are channels, configured separately).
import { now, randomToken, sha256Hex } from './util';

export const BOT_KEY_RE = /^nbk_([a-z0-9]{8})_([a-z0-9]{40})$/;
export const MAX_KEYS_PER_ORG = 20;
export type BotAccessState = 'NONE' | 'ISSUED' | 'ACTIVE' | 'REVOKED';
export type BotKeyState = 'ISSUED' | 'ACTIVE' | 'REVOKED';

export interface BotKeyRow {
  id: string; org_id: string; label: string; key_hash: string; key_prefix: string; issued_by: string | null; issued_at: string; note: string | null;
  activated_at: string | null; activated_by: string | null; last_used_at: string | null; revoked_at: string | null; revoked_by: string | null;
}

export const keyState = (k: BotKeyRow): BotKeyState => (k.revoked_at ? 'REVOKED' : k.activated_at ? 'ACTIVE' : 'ISSUED');

export function botAccessState(keys: BotKeyRow[]): BotAccessState {
  if (!keys.length) return 'NONE';
  if (keys.some((k) => keyState(k) === 'ACTIVE')) return 'ACTIVE';
  if (keys.some((k) => keyState(k) === 'ISSUED')) return 'ISSUED';
  return 'REVOKED';
}

/** Public view: never the hash. `keys` lists every key with its own state. */
export function keyView(k: BotKeyRow) {
  return { id: k.id, label: k.label, key_prefix: k.key_prefix, state: keyState(k), issued_at: k.issued_at, note: k.note,
    activated_at: k.revoked_at ? null : k.activated_at, last_used_at: k.last_used_at, revoked_at: k.revoked_at };
}
export function botAccessView(keys: BotKeyRow[]) {
  const live = keys.find((k) => keyState(k) === 'ACTIVE') ?? keys.find((k) => keyState(k) === 'ISSUED') ?? keys[0] ?? null;
  return {
    state: botAccessState(keys), key_prefix: live?.key_prefix ?? null, issued_at: live?.issued_at ?? null, note: live?.note ?? null,
    activated_at: live && !live.revoked_at ? live.activated_at : null, revoked_at: live?.revoked_at ?? null,
    counts: { total: keys.length, active: keys.filter((k) => keyState(k) === 'ACTIVE').length, issued: keys.filter((k) => keyState(k) === 'ISSUED').length },
    keys: keys.map(keyView),
  };
}

export const loadBotAccess = async (db: D1Database, orgId: string): Promise<BotKeyRow[]> =>
  (await db.prepare('SELECT * FROM bot_keys WHERE org_id = ? ORDER BY revoked_at IS NOT NULL, issued_at DESC LIMIT 100').bind(orgId).all<BotKeyRow>()).results;

export async function isBotActive(db: D1Database, orgId: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS x FROM bot_keys WHERE org_id = ? AND activated_at IS NOT NULL AND revoked_at IS NULL LIMIT 1').bind(orgId).first());
}

export async function mintBotKey(): Promise<{ key: string; prefix: string; hash: string }> {
  const prefix = randomToken(8);
  const key = `nbk_${prefix}_${randomToken(40)}`;
  return { key, prefix, hash: await sha256Hex(`botkey:${key}`) };
}

/** Adds a new key for the business (existing keys keep working). */
export function issueBotKeyStmt(db: D1Database, orgId: string, k: { prefix: string; hash: string }, by: string, label: string, note: string | null): D1PreparedStatement {
  return db.prepare('INSERT INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_by, issued_at, note) VALUES (?,?,?,?,?,?,?,?)')
    .bind(`bk_${k.prefix}`, orgId, label, k.hash, k.prefix, by, now(), note);
}

/** The business's not-revoked key matching a typed key, or null. Lookup by the sha256 of a 40-char random secret. */
export async function findBotKey(db: D1Database, orgId: string, typed: string): Promise<BotKeyRow | null> {
  const k = typed.trim();
  if (!BOT_KEY_RE.test(k)) return null;
  return db.prepare('SELECT * FROM bot_keys WHERE key_hash = ? AND org_id = ? AND revoked_at IS NULL').bind(await sha256Hex(`botkey:${k}`), orgId).first<BotKeyRow>();
}

/** Shared by the dash route and the bot (/key): 5 failed attempts per business per 15 minutes, audited both ways. */
export const BOT_KEY_FAILS_PER_15MIN = 5;
export async function activateBotKey(db: D1Database, orgId: string, userId: string, actor: { actor: string; actorLabel?: string | null }, key: string) {
  const since = new Date(Date.now() - 15 * 60_000).toISOString();
  const fails = await db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'bot.activate_failed' AND at > ?`).bind(orgId, since).first<{ n: number }>();
  if ((fails?.n ?? 0) >= BOT_KEY_FAILS_PER_15MIN) throw new HttpError(429, 'rate_limited', 'Too many failed attempts, try again later');
  const row = await findBotKey(db, orgId, key);
  if (!row) {
    await auditStmt(db, { orgId, ...actor, action: 'bot.activate_failed', objectType: 'org', objectId: orgId, meta: {} }).run();
    throw new HttpError(400, 'invalid_bot_key', 'The secret key is not valid for this organization');
  }
  const t = now();
  await db.batch([
    db.prepare('UPDATE bot_keys SET activated_at = COALESCE(activated_at, ?), activated_by = COALESCE(activated_by, ?), last_used_at = ? WHERE id = ?').bind(t, userId, t, row.id),
    // the user's chats in this business are attributed to the key they entered
    db.prepare('UPDATE telegram_chats SET bot_key_id = ? WHERE user_id = ? AND active_org_id = ?').bind(row.id, userId, orgId),
    auditStmt(db, { orgId, ...actor, action: 'bot.activate', objectType: 'bot_key', objectId: row.id, meta: { prefix: row.key_prefix, label: row.label } }),
  ]);
  return { ...botAccessView(await loadBotAccess(db, orgId)), activated_key: { id: row.id, label: row.label } };
}
