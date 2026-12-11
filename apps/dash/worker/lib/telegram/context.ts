// Per-update context: who is asking (chat → user), in which business, and what they may do. Re-resolved from D1
// on every update; nothing about the user comes from Telegram except the chat and sender ids.
import type { Env } from '../types';
import { can, type Action } from '../rbac';
import { auditStmt, type AuditAction } from '../audit';
import { openSecret, sealSecret } from '../channels';
import { now } from '../util';
import { tgEdit, tgSend } from './render';
import { memberContext, type TgChatRow } from './link';
import { replyKeyboard } from './ui';
import type { Lang, TgCtx } from './types';

export interface Incoming {
  chatId: string; chatRef: string; chatType: string; text: string; args: string[];
  /** Button press: the message it sits on, and the callback id. */
  messageId: number | null; callbackId: string | null;
  /** Id of the user's own message (to delete a pasted secret). */
  msgId: number | null;
}

export async function buildCtx(env: Env, link: TgChatRow | null, m: Incoming): Promise<TgCtx> {
  const db = env.DB;
  const mc = link?.active_org_id ? await memberContext(db, link.user_id, link.active_org_id) : null;
  let user = mc?.user ?? null;
  if (link && !user) {
    user = await db.prepare('SELECT id, email, name, locale FROM users WHERE id = ? AND disabled_at IS NULL').bind(link.user_id)
      .first<{ id: string; email: string; name: string; locale: string }>();
  }
  const ctx: TgCtx = {
    env, db, chatId: m.chatId, chatRef: m.chatRef, chatType: m.chatType, lang: link?.locale === 'en' ? 'en' : 'vi',
    link: user ? link : null, user, org: mc?.org ?? null, orgName: mc?.orgName ?? null, emailOk: mc?.emailOk ?? true,
    text: m.text, args: m.args, messageId: m.messageId, callbackId: m.callbackId, msgId: m.msgId,
    t: (vi, en) => (ctx.lang === 'en' ? en : vi),
    can: (a: Action) => !!ctx.org && can(ctx.org, a),
    reply: async (html, r = {}) => { await tgSend(env, m.chatId, html, { buttons: r.buttons, ...(r.keyboard ? { replyMarkup: replyKeyboard(ctx.lang as Lang) } : {}) }); },
    edit: async (html, buttons = []) => {
      // Only the pressed message is edited; if it is gone or too old the screen arrives as a new message.
      if (m.messageId !== null) { try { await tgEdit(env, m.chatId, m.messageId, html, buttons); return; } catch { /* send instead */ } }
      await tgSend(env, m.chatId, html, { buttons });
    },
    audit: async (action, meta = {}) => {
      if (!ctx.org || !ctx.user) return;
      await auditStmt(db, { orgId: ctx.org.orgId, actor: `telegram:${ctx.user.id}`, actorLabel: `${ctx.user.name} (Telegram)`, action: action as AuditAction,
        objectType: 'telegram_chat', objectId: m.chatRef.slice(0, 16), meta }).run();
    },
  };
  return ctx;
}

/** Opens the encrypted chat id of a user-bound chat (for pushes from other modules). */
export async function chatIdOf(env: Env, link: Pick<TgChatRow, 'chat_ref' | 'chat_id_enc'>): Promise<string | null> {
  return (await openSecret(env, { id: `tgchat:${link.chat_ref}`, secret_enc: link.chat_id_enc })).chat_id ?? null;
}

/**
 * Self-repair: a chat that writes to us proves its chat id. If the stored (encrypted) id cannot be opened any more
 * — a changed DATA_KEY, or a chat bound by the other Worker — seal it again, so pushes to this chat work.
 */
export async function healChat(env: Env, link: TgChatRow, chatId: string): Promise<boolean> {
  try { if ((await chatIdOf(env, link)) === chatId) return false; } catch { /* unreadable → repair below */ }
  if (!env.DATA_KEY) return false;
  const t = now();
  await env.DB.prepare('UPDATE telegram_chats SET chat_id_enc = ? WHERE chat_ref = ?').bind(await sealSecret(env, `tgchat:${link.chat_ref}`, { chat_id: chatId }), link.chat_ref).run();
  const chs = (await env.DB.prepare(`SELECT id, status, disabled_reason FROM notification_channels WHERE kind = 'TELEGRAM' AND json_extract(config, '$.chat_ref') = ?`)
    .bind(link.chat_ref).all<{ id: string; status: string; disabled_reason: string | null }>()).results;
  for (const c of chs) {
    // A channel the user switched off stays off; one switched off by repeated send failures comes back.
    await env.DB.prepare('UPDATE notification_channels SET secret_enc = ?, failure_count = 0, last_error = NULL, status = ?, updated_at = ? WHERE id = ?')
      .bind(await sealSecret(env, c.id, { chat_id: chatId }), c.disabled_reason === 'user' ? c.status : 'ACTIVE', t, c.id).run();
  }
  return true;
}
