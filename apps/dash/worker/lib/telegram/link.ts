// OWNER: monitoring/notifications (S5). Telegram chat ↔ NoosPire bindings.
//
// Two bindings, both created by a one-time code (16 random chars, sha256-stored, single use, 10 min) that the
// chat itself sends to the bot (`/start <code>` or `/link <code>`):
//   USER    — issued in the dash to the signed-in user (POST /api/integrations/telegram/link-code). Binds a PRIVATE
//             chat to that user: bot commands run as the user with the RBAC of their membership in the chat's
//             active org (re-resolved on every update). Personal notification channels are per (chat, org).
//   CHANNEL — issued when an org admin creates a TELEGRAM notification channel; binds that org channel (private
//             chat or group) for notifications only.
// Why a code the chat sends (not "paste a chat id"): the chat id is taken from the update Telegram delivers to our
// secret-token webhook, so only the chat that holds the code can bind itself; a pasted chat id would let a tenant
// make the bot message arbitrary third-party chats before anything is confirmed.
// Platform-admin seeding (SUPERADMIN + step-up + platform audit) uses seedUserChat / createBoundOrgChannel below:
// migration-free, nothing hardcoded.
import type { Env, OrgContext, OrgLimits, OrgStatus, Role, SessionUser } from '../types';
import { DEFAULT_LIMITS } from '../types';
import { sealSecret } from '../channels';
import { id as newId, now, parseJson, randomToken, sha256Hex } from '../util';

export const LINK_CODE_MINUTES = 30;
export const chatRefOf = (chatId: string | number) => sha256Hex(`tgchat:${chatId}`);
export const tgUserRefOf = (fromId: string | number) => sha256Hex(`tguser:${fromId}`);

export interface TgChatRow {
  chat_ref: string; chat_id_enc: string; chat_type: string; tg_user_ref: string | null; user_id: string; active_org_id: string | null;
  locale: string; linked_via: string; created_at: string; last_seen_at: string | null;
}

/** Issues a one-time code. USER codes bind a chat to `userId`; CHANNEL codes bind an org channel. */
export async function issueLinkCode(db: D1Database, o: { kind: 'USER' | 'CHANNEL'; userId?: string | null; orgId?: string | null; channelId?: string | null; createdBy: string | null }) {
  const code = randomToken(16);
  const t = now();
  const expires = new Date(Date.now() + LINK_CODE_MINUTES * 60_000).toISOString();
  await db.batch([
    o.kind === 'USER'
      ? db.prepare(`DELETE FROM telegram_link_codes WHERE kind = 'USER' AND user_id = ? AND used_at IS NULL AND expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')`).bind(o.userId ?? '')
      : db.prepare(`DELETE FROM telegram_link_codes WHERE kind = 'CHANNEL' AND channel_id = ? AND used_at IS NULL`).bind(o.channelId ?? ''),
    db.prepare('INSERT INTO telegram_link_codes (code_hash, kind, user_id, org_id, channel_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)')
      .bind(await sha256Hex(code), o.kind, o.userId ?? null, o.orgId ?? null, o.channelId ?? null, o.createdBy, t, expires),
  ]);
  return { code, expires_at: expires };
}

export function linkInstructions(env: Env, code: string) {
  const bot = env.TELEGRAM_BOT_USERNAME?.replace(/^@/, '') || null;
  return { code, command: `/link ${code}`, deep_link: bot ? `https://t.me/${bot}?start=${code}` : null, bot_username: bot };
}

/** Claims a code atomically (single use). */
export async function claimCode(db: D1Database, codeText: string) {
  const t = now();
  return db.prepare(`UPDATE telegram_link_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING kind, user_id, org_id, channel_id`)
    .bind(t, await sha256Hex(codeText), t).first<{ kind: 'USER' | 'CHANNEL'; user_id: string | null; org_id: string | null; channel_id: string | null }>();
}

/** Binds (or re-binds) a chat to a user. Active org = previous one if still a member, else the first membership. */
export async function bindUserChat(env: Env, o: { chatId: string; chatType: string; fromId?: string | number | null; userId: string; orgId?: string | null; via: 'code' | 'platform_admin' }) {
  const ref = await chatRefOf(o.chatId);
  const enc = await sealSecret(env, `tgchat:${ref}`, { chat_id: o.chatId });
  const org = o.orgId ?? (await env.DB.prepare('SELECT org_id FROM memberships WHERE user_id = ? ORDER BY created_at LIMIT 1').bind(o.userId).first<{ org_id: string }>())?.org_id ?? null;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO telegram_chats (chat_ref, chat_id_enc, chat_type, tg_user_ref, user_id, active_org_id, linked_via, created_at, last_seen_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT (chat_ref) DO UPDATE SET chat_id_enc = excluded.chat_id_enc, chat_type = excluded.chat_type, tg_user_ref = excluded.tg_user_ref,
       user_id = excluded.user_id, active_org_id = excluded.active_org_id, linked_via = excluded.linked_via, last_seen_at = excluded.last_seen_at`,
  ).bind(ref, enc, o.chatType, o.fromId != null ? await tgUserRefOf(o.fromId) : null, o.userId, org, o.via, t, t).run();
  // A chat re-bound to another user must not keep the previous user's personal channels.
  await env.DB.prepare(`DELETE FROM notification_channels WHERE kind = 'TELEGRAM' AND json_extract(config, '$.chat_ref') = ? AND json_extract(config, '$.user_id') <> ?`)
    .bind(ref, o.userId).run();
  return ref;
}

/** Stores the chat id (encrypted) on an org channel and activates it. Never stores the user's name. */
export async function bindOrgChannel(env: Env, orgId: string, channelId: string, chat: { id: string | number; type?: string; title?: string }): Promise<void> {
  const chatId = String(chat.id);
  if (!/^-?\d{1,20}$/.test(chatId)) throw new Error('bad_chat_id');
  const enc = await sealSecret(env, channelId, { chat_id: chatId });
  const type = chat.type ?? 'private';
  await env.DB.prepare(
    `UPDATE notification_channels SET secret_enc = ?, status = 'ACTIVE', failure_count = 0, disabled_reason = NULL,
            config = json_set(json_set(config, '$.chat_type', ?), '$.chat_title', ?), updated_at = ? WHERE id = ? AND org_id = ? AND kind = 'TELEGRAM'`,
  ).bind(enc, type, type !== 'private' ? (chat.title ?? '').slice(0, 80) || null : null, now(), channelId, orgId).run();
}

/** Admin path: an ACTIVE org-level Telegram channel bound to a known chat. */
export async function createBoundOrgChannel(env: Env, orgId: string, name: string, chatId: string, rule: { min_severity?: string }): Promise<string> {
  const id = newId('nch');
  const t = now();
  await env.DB.prepare(
    `INSERT INTO notification_channels (id, org_id, kind, name, status, config, kinds, min_severity, mode, created_at, updated_at)
     VALUES (?,?, 'TELEGRAM', ?, 'PENDING', '{"locale":"vi","linked_by":"platform_admin"}', '[]', ?, 'IMMEDIATE', ?, ?)`,
  ).bind(id, orgId, name, rule.min_severity ?? 'MEDIUM', t, t).run();
  await bindOrgChannel(env, orgId, id, { id: chatId, type: 'private' });
  return id;
}

/** The personal (chat, org) notification channel of a user-bound chat, if any. */
export async function personalChannel(db: D1Database, orgId: string, chatRef: string) {
  return db.prepare(`SELECT * FROM notification_channels WHERE org_id = ? AND kind = 'TELEGRAM' AND json_extract(config, '$.chat_ref') = ?`)
    .bind(orgId, chatRef).first<import('../channels').ChannelRow>();
}

/** Creates the personal channel (ACTIVE) for (chat, org) — notifications filtered by the user's own visibility. */
export async function ensurePersonalChannel(env: Env, o: { orgId: string; chatRef: string; chatId: string; userId: string; locale: string; minSeverity?: string }) {
  const cur = await personalChannel(env.DB, o.orgId, o.chatRef);
  if (cur) return cur;
  const id = newId('nch');
  const t = now();
  const cfg = JSON.stringify({ locale: o.locale === 'en' ? 'en' : 'vi', user_id: o.userId, chat_ref: o.chatRef, personal: true, chat_type: 'private' });
  await env.DB.prepare(
    `INSERT INTO notification_channels (id, org_id, kind, name, status, config, secret_enc, kinds, min_severity, mode, created_by, created_at, updated_at)
     VALUES (?,?, 'TELEGRAM', 'Telegram (cá nhân)', 'ACTIVE', ?, ?, '[]', ?, 'IMMEDIATE', ?, ?, ?)`,
  ).bind(id, o.orgId, cfg, await sealSecret(env, id, { chat_id: o.chatId }), o.minSeverity ?? 'HIGH', o.userId, t, t).run();
  return (await personalChannel(env.DB, o.orgId, o.chatRef))!;
}

/** Removes a chat binding and its personal channels in every org. */
export async function unbindChat(db: D1Database, chatRef: string): Promise<{ orgs: string[] }> {
  const orgs = (await db.prepare(`SELECT DISTINCT org_id FROM notification_channels WHERE kind = 'TELEGRAM' AND json_extract(config, '$.chat_ref') = ?`).bind(chatRef).all<{ org_id: string }>()).results.map((x) => x.org_id);
  await db.batch([
    db.prepare(`DELETE FROM notification_channels WHERE kind = 'TELEGRAM' AND json_extract(config, '$.chat_ref') = ?`).bind(chatRef),
    db.prepare('DELETE FROM telegram_chats WHERE chat_ref = ?').bind(chatRef),
    db.prepare('DELETE FROM tg_callbacks WHERE chat_ref = ?').bind(chatRef),
  ]);
  return { orgs };
}

/** Membership context for a user in an org (null when not a member / disabled / org not usable). */
export async function memberContext(db: D1Database, userId: string, orgId: string): Promise<{ org: OrgContext; user: SessionUser; orgName: string; emailOk: boolean } | null> {
  const r = await db.prepare(
    `SELECT m.role, m.project_ids, o.name AS org_name, o.status, o.plan, o.limits, o.settings, u.id, u.email, u.name, u.locale, u.disabled_at,
            u.email_verify_required, u.email_verified_at
       FROM memberships m JOIN organizations o ON o.id = m.org_id JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.user_id = ?`,
  ).bind(orgId, userId).first<{ role: Role; project_ids: string | null; org_name: string; status: OrgStatus; plan: string; limits: string; settings: string;
    id: string; email: string; name: string; locale: string; disabled_at: string | null; email_verify_required: number; email_verified_at: string | null }>();
  if (!r || r.disabled_at || r.status === 'PENDING' || r.status === 'REJECTED') return null;
  return {
    org: { orgId, role: r.role, projectIds: r.project_ids === null ? null : parseJson<string[]>(r.project_ids, []), settings: parseJson(r.settings, {}),
      status: r.status, plan: r.plan, limits: { ...DEFAULT_LIMITS, ...parseJson<Partial<OrgLimits>>(r.limits, {}) } },
    user: { id: r.id, email: r.email, name: r.name, locale: r.locale }, orgName: r.org_name,
    emailOk: !(r.email_verify_required === 1 && !r.email_verified_at),
  };
}
