// OWNER: platform (0017). Messages to platform staff and to an org's people outside the per-org notification
// dispatcher: SUPERADMIN alerts (Telegram private chats of SUPERADMIN users + outbox mail) and org-user notices.
// Telegram text is HTML-escaped by the callers; chat ids are decrypted only to send and never returned.
import type { Env } from './types';
import type { TgChatRow } from './telegram/link';
import { openSecret } from './channels';
import { tgSend } from './telegram/render';
import { botToken } from './telegram/token';
import { sendMail, type MailTemplate } from './mailer';

async function chatId(env: Env, c: TgChatRow): Promise<string | null> {
  try { const id = (await openSecret(env, { id: `tgchat:${c.chat_ref}`, secret_enc: c.chat_id_enc })).chat_id; return id ? String(id) : null; }
  catch { return null; }
}

/** Telegram (private chats) of the given users; returns how many messages went out. Never throws. */
export async function tgToUsers(env: Env, userIds: string[], html: (lang: 'vi' | 'en') => string): Promise<number> {
  if (!userIds.length || !(await botToken(env))) return 0;
  const ph = userIds.map(() => '?').join(',');
  const rows = (await env.DB.prepare(`SELECT * FROM telegram_chats WHERE chat_type = 'private' AND user_id IN (${ph}) LIMIT 50`).bind(...userIds).all<TgChatRow>()).results;
  let n = 0;
  for (const c of rows) {
    const id = await chatId(env, c);
    if (!id) continue;
    try { await tgSend(env, id, html(c.locale === 'en' ? 'en' : 'vi')); n++; } catch { /* blocked / stale chat */ }
  }
  return n;
}

/** Alerts every active SUPERADMIN: Telegram (if linked) + outbox mail. */
export async function notifySuperadmins(env: Env, o: { html: (lang: 'vi' | 'en') => string; mail?: { template: MailTemplate; vars: Record<string, string> } }): Promise<{ telegram: number; mail: number }> {
  const admins = (await env.DB.prepare(`SELECT u.id, u.email, u.locale FROM platform_admins p JOIN users u ON u.id = p.user_id
      WHERE p.role = 'SUPERADMIN' AND u.disabled_at IS NULL LIMIT 20`).all<{ id: string; email: string; locale: string | null }>()).results;
  const telegram = await tgToUsers(env, admins.map((a) => a.id), o.html).catch(() => 0);
  let mail = 0;
  if (o.mail) for (const a of admins) { try { await sendMail(env, { to: a.email, template: o.mail.template, vars: o.mail.vars, locale: a.locale }); mail++; } catch { /* outbox */ } }
  return { telegram, mail };
}

/** Sends one HTML message to every private chat whose active org is `orgId` (org broadcast). */
export async function tgToOrgChats(env: Env, orgId: string, html: string): Promise<{ chats: number; sent: number; failed: number }> {
  const rows = (await env.DB.prepare(`SELECT * FROM telegram_chats WHERE chat_type = 'private' AND active_org_id = ? LIMIT 200`).bind(orgId).all<TgChatRow>()).results;
  let sent = 0, failed = 0;
  for (const c of rows) {
    const id = await chatId(env, c);
    if (!id) { failed++; continue; }
    try { await tgSend(env, id, html); sent++; } catch { failed++; }
  }
  return { chats: rows.length, sent, failed };
}
