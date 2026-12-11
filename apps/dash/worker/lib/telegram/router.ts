// Telegram update router (POST /api/integrations/telegram/webhook, after the secret-token check).
//
//   parse → rate limit → who is this? → (group? bind-only) → command | button | free text
//
// One gate (`allowed`) guards every command, screen and action: linked chat, bot key of the active business, RBAC,
// and for writes an ACTIVE business + verified email. Whatever happens, the person gets an answer: no silent drops.
import type { Env } from '../types';
import { BOT_KEY_RE, isBotActive } from '../botkey';
import { type Action } from '../rbac';
import { redact } from '../redact';
import { now, parseJson } from '../util';
import { ACTIONS, COMMANDS, SCREENS } from './commands';
import { handleFreeText } from './commands/ai';
import { onBotKey } from './commands/auto';
import { clearPending } from './commands/input';
import { botOffCard, howToLink, LINK_CODE_RE, linkWith } from './commands/start';
import { buildCtx, healChat, type Incoming } from './context';
import { chatRefOf, tgUserRefOf, type TgChatRow } from './link';
import { esc, tgAnswer, tgCall, tgSend } from './render';
import type { Lang, TgCommand, TgCtx } from './types';
import { actions, menu, ORG_ARG, readNav, sameOrg, screenForLabel, screens } from './ui';

export const RATE_PER_MIN = 20;
/** Strangers are answered, but only so often. */
export const STRANGER_PER_MIN = 5;
for (const s of SCREENS) screens.set(s.name, s);
for (const a of ACTIONS) actions.set(a.name, a);
const commands = new Map<string, TgCommand>();
for (const c of COMMANDS) for (const n of [c.name, ...(c.aliases ?? [])]) commands.set(n, c);
export { COMMANDS };

/** Usable before the business has activated its bot key. */
const FREE = {
  command: new Set(['start', 'help', 'link', 'unlink', 'org', 'lang', 'key']),
  action: new Set(['org.set', 'settings.lang', 'unlink.confirm', 'unlink.ask', 'botkey.ask']),
  screen: new Set(['org']),
};

export interface TgUpdate {
  update_id?: number;
  message?: { message_id: number; text?: string; chat: { id: number; type: string; title?: string }; from?: { id: number } };
  callback_query?: { id: string; data?: string; from: { id: number }; message?: { message_id: number; chat: { id: number; type: string } } };
}
/** Who asked what, for the admin request log. Never message text or arguments. */
export interface UpdateInfo { chatRef: string | null; userId: string | null; orgId: string | null; botKeyId: string | null; what: string | null; outcome: string }

async function rateCount(db: D1Database, ref: string): Promise<number> {
  const t = new Date();
  const from = new Date(t.getTime() - 60_000).toISOString();
  const r = await db.prepare(
    `INSERT INTO telegram_rate (chat_ref, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT (chat_ref) DO UPDATE SET count = CASE WHEN telegram_rate.window_start < ?3 THEN 1 ELSE telegram_rate.count + 1 END,
       window_start = CASE WHEN telegram_rate.window_start < ?3 THEN excluded.window_start ELSE telegram_rate.window_start END
     RETURNING count`,
  ).bind(ref, t.toISOString(), from).first<{ count: number }>();
  return r?.count ?? 1;
}

export async function handleUpdate(env: Env, upd: TgUpdate): Promise<UpdateInfo> {
  const info: UpdateInfo = { chatRef: null, userId: null, orgId: null, botKeyId: null, what: null, outcome: 'ok' };
  const cb = upd.callback_query;
  const msg = upd.message;
  const chat = cb?.message?.chat ?? msg?.chat;
  const fromId = cb?.from.id ?? msg?.from?.id;
  if (!chat) { if (cb) await tgAnswer(env, cb.id); info.outcome = 'ignored'; return info; }
  const chatId = String(chat.id);
  let lang: Lang = 'vi';
  try {
    const chatRef = await chatRefOf(chatId);
    info.chatRef = chatRef;
    const [count, row] = await Promise.all([rateCount(env.DB, chatRef), env.DB.prepare('SELECT * FROM telegram_chats WHERE chat_ref = ?').bind(chatRef).first<TgChatRow>()]);
    if (count > RATE_PER_MIN) {
      info.outcome = 'rate_limited';
      const slow = row?.locale === 'en' ? '⏳ Too many requests. Please wait a minute.' : '⏳ Bạn thao tác hơi nhanh. Vui lòng đợi một phút.';
      if (cb) await tgAnswer(env, cb.id, slow); else if (count === RATE_PER_MIN + 1) await tgSend(env, chatId, slow);
      return info;
    }
    // The chat belongs to the Telegram account that linked it; anyone else is a stranger.
    const link = row && (!row.tg_user_ref || fromId === undefined || row.tg_user_ref === (await tgUserRefOf(fromId))) ? row : null;
    if (link?.locale === 'en') lang = 'en';
    if (!link && count > STRANGER_PER_MIN) { info.outcome = 'rate_limited'; if (cb) await tgAnswer(env, cb.id, '⏳'); return info; }

    const text = (msg?.text ?? '').trim().slice(0, 1000);
    const m = /^\/([a-z_]{1,32})(?:@\w{3,40})?(?:\s+([\s\S]*))?$/i.exec(text);
    const inc: Incoming = { chatId, chatRef, chatType: chat.type, text, args: (m?.[2] ?? '').split(/\s+/).filter(Boolean).slice(0, 10),
      messageId: cb?.message?.message_id ?? null, callbackId: cb?.id ?? null, msgId: msg?.message_id ?? null };
    const name = m?.[1]?.toLowerCase() ?? null;
    info.what = cb ? 'button' : name ? `/${name}` : 'text';

    if (chat.type !== 'private') { await onGroup(env, inc, name, info); return info; }

    if (link) {
      info.userId = link.user_id; info.orgId = link.active_org_id; info.botKeyId = (link as TgChatRow & { bot_key_id?: string | null }).bot_key_id ?? null;
      await Promise.all([
        env.DB.prepare('UPDATE telegram_chats SET last_seen_at = ? WHERE chat_ref = ?').bind(now(), chatRef).run(),
        healChat(env, link, chatId).catch(() => false),
      ]);
    }
    const ctx = await buildCtx(env, link, inc);
    if (cb) await onPress(ctx, cb.data ?? '', info);
    else {
      if (ctx.link) void tgCall(env, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined);
      await onMessage(ctx, name, info);
    }
  } catch (e) {
    info.outcome = 'error';
    console.error('telegram handler', info.what, redact(e instanceof Error ? e.message : String(e), 200));
    const sorry = lang === 'en' ? '⚠️ Something went wrong. Please try again in a moment.' : '⚠️ Có lỗi xảy ra. Vui lòng thử lại sau ít phút.';
    if (cb) await tgAnswer(env, cb.id);
    try { await tgSend(env, chatId, sorry); } catch { /* Telegram itself is unreachable */ }
  }
  return info;
}

/** Groups: only `/start|/link <code>` (binds an org notification channel) does anything. */
async function onGroup(env: Env, inc: Incoming, name: string | null, info: UpdateInfo): Promise<void> {
  info.outcome = 'group';
  if (inc.callbackId) { await tgAnswer(env, inc.callbackId); return; }
  if ((name === 'start' || name === 'link') && inc.args[0]) await linkWith(await buildCtx(env, null, inc), inc.args[0]);
}

type Refusal = 'not_linked' | 'bot_off' | 'no_org' | 'denied' | 'read_only';
async function allowed(ctx: TgCtx, need: { action: Action | null; free?: boolean; write?: boolean; requiresLink?: boolean }): Promise<Refusal | null> {
  if (need.requiresLink !== false && !ctx.link) return 'not_linked';
  if (!need.free && ctx.org && !(await isBotActive(ctx.db, ctx.org.orgId))) return 'bot_off';
  if (need.action && !ctx.org) return 'no_org';
  if (need.action && !ctx.can(need.action)) return 'denied';
  if (need.write && ctx.org && (ctx.org.status !== 'ACTIVE' || !ctx.emailOk)) return 'read_only';
  return null;
}
const refusalText = (ctx: TgCtx, r: Refusal): string => ({
  not_linked: ctx.t('Chưa liên kết', 'Not linked'),
  bot_off: '🔒',
  no_org: ctx.t('Bạn chưa thuộc doanh nghiệp nào đang hoạt động. Dùng /org để chọn.', 'You have no active organization. Use /org to pick one.'),
  denied: ctx.t('Không có quyền', 'Not permitted'),
  read_only: ctx.t('Doanh nghiệp đang chỉ đọc hoặc email chưa xác nhận', 'Organization is read-only or email unverified'),
}[r]);

async function onMessage(ctx: TgCtx, name: string | null, info: UpdateInfo): Promise<void> {
  const cmd = name ? commands.get(name) : undefined;
  if (cmd) {
    info.what = `/${cmd.name}`;
    const no = await allowed(ctx, { action: cmd.action, free: FREE.command.has(cmd.name), requiresLink: cmd.requiresLink });
    if (no) {
      info.outcome = no;
      if (no === 'not_linked') await ctx.reply(howToLink(ctx.lang));
      else if (no === 'bot_off') await botOffCard(ctx);
      else if (no === 'denied') await ctx.reply(`🔒 ${esc(ctx.t('Bạn không có quyền dùng lệnh này trong doanh nghiệp hiện tại (/org để đổi).', 'You lack permission for this command in the current organization (/org to switch).'))}`);
      else await ctx.reply(esc(refusalText(ctx, no)));
      return;
    }
    await cmd.handle(ctx);
    await ctx.audit('telegram.command', { command: cmd.name, args: ctx.args.length });
    return;
  }
  // A link code pasted on its own works as `/link <code>`.
  if (!ctx.link) {
    if (LINK_CODE_RE.test(ctx.text.toLowerCase())) { info.what = 'link code'; await linkWith(ctx, ctx.text); return; }
    info.outcome = 'not_linked';
    await ctx.reply(howToLink(ctx.lang));
    return;
  }
  // A pasted bot key is handled before the bot gate and deleted from the chat.
  if (BOT_KEY_RE.test(ctx.text)) { info.what = 'secret key'; await clearPending(ctx); await onBotKey(ctx, ctx.text); return; }
  if (ctx.org && !(await isBotActive(ctx.db, ctx.org.orgId))) { info.outcome = 'bot_off'; await botOffCard(ctx); return; }
  const screen = screenForLabel(ctx.text);
  if (screen) { info.what = `menu:${screen}`; await clearPending(ctx); await menu(ctx, screen); return; }
  if (ctx.text && !name && (await handleFreeText(ctx))) return;
  await ctx.reply(esc(name
    ? ctx.t(`Không có lệnh /${name}. Gõ /help để xem danh sách, hoặc bấm nút bên dưới.`, `There is no /${name} command. Type /help for the list, or tap a button below.`)
    : ctx.t('Mình chỉ đọc được tin nhắn chữ. Chọn một mục bên dưới hoặc gõ /help.', 'Pick an item below or type /help.')), { keyboard: true });
}

async function onPress(ctx: TgCtx, data: string, info: UpdateInfo): Promise<void> {
  const answer = (t?: string) => tgAnswer(ctx.env, ctx.callbackId!, t);
  if (!ctx.link) { info.outcome = 'not_linked'; await answer(refusalText(ctx, 'not_linked')); return; }
  const p = await readPress(ctx, data);
  if (p === 'expired') { info.outcome = 'expired'; await answer(ctx.t('Nút đã hết hạn — mở lại menu.', 'This button expired — open the menu again.')); return; }
  if (p === 'other_org') { info.outcome = 'other_org'; await answer(ctx.t('Nút này thuộc doanh nghiệp khác — mở lại menu.', 'This button belongs to another organization — open the menu again.')); return; }

  if (p.screen) {
    info.what = `menu:${p.screen}`;
    if (!FREE.screen.has(p.screen) && ctx.org && !(await isBotActive(ctx.db, ctx.org.orgId))) { info.outcome = 'bot_off'; await answer('🔒'); await botOffCard(ctx); return; }
    await answer();
    await menu(ctx, p.screen, p.args);
    return;
  }
  info.what = `action:${p.action}`;
  const act = actions.get(p.action!);
  if (!act) { info.outcome = 'expired'; await answer(ctx.t('Nút đã hết hạn — mở lại menu.', 'This button expired — open the menu again.')); return; }
  const no = await allowed(ctx, { action: act.action, free: FREE.action.has(act.name), write: act.write });
  if (no) { info.outcome = no; await answer(refusalText(ctx, no)); if (no === 'bot_off') await botOffCard(ctx); return; }
  await answer(ctx.t('⏳ Đang xử lý…', '⏳ Working…'));
  await act.handle(ctx, p.args);
  if (act.write) await ctx.audit('telegram.action', { action: act.name });
}

type Press = { screen?: string; action?: string; args: Record<string, unknown> };
async function readPress(ctx: TgCtx, data: string): Promise<Press | 'expired' | 'other_org'> {
  if (data.startsWith('s:')) {
    const nav = await readNav(ctx.env, ctx.chatRef, data);
    if (!nav) return 'expired';
    // The menu and the org picker are safe from any business; everything else belongs to the one it was drawn in.
    if (!sameOrg(nav.org, ctx.org?.orgId) && !['main', 'org', 'settings'].includes(nav.screen)) return 'other_org';
    return { screen: nav.screen, args: nav.args };
  }
  const token = /^t:([a-z0-9]{8,32})$/.exec(data)?.[1];
  if (!token) return 'expired';
  const t = now();
  // Tokens belong to this chat + user; single-use ones are claimed atomically.
  const row = await ctx.db.prepare(
    `UPDATE tg_callbacks SET used_at = CASE WHEN single_use = 1 THEN ?1 ELSE used_at END
      WHERE token = ?2 AND chat_ref = ?3 AND (user_id IS NULL OR user_id = ?4) AND expires_at > ?1 AND used_at IS NULL RETURNING action, args`,
  ).bind(t, token, ctx.chatRef, ctx.user?.id ?? '').first<{ action: string; args: string }>();
  // Server-internal rows (scan.watch, input:*) share the table but are never buttons.
  if (!row || row.action === 'scan.watch' || row.action.startsWith('input:')) return 'expired';
  const args = parseJson<Record<string, unknown>>(row.args, {});
  if (typeof args[ORG_ARG] === 'string' && args[ORG_ARG] !== ctx.org?.orgId) return 'other_org';
  delete args[ORG_ARG];
  if (row.action === 'menu') return { screen: String(args.screen ?? 'main'), args: (args.args as Record<string, unknown>) ?? {} };
  return { action: row.action, args };
}
