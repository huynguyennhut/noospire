// Button-first UI kit: buttons, screens, navigation, the persistent keyboard.
//
// Two kinds of inline button:
//   nav    `s:<sig>:<org>|<screen>|<args>`  opens a (read-only) screen. Stateless: the args are in callback_data,
//          signed for this chat with HMAC(bot token), so they cost no D1 write, never expire and cannot be forged.
//   action `t:<token>`                      runs an action. The args stay server-side in tg_callbacks; confirmations
//          are single-use and expire after 2 minutes.
// Either way a press is re-checked like a typed command: link, active org, bot key, RBAC.
import type { Env } from '../types';
import { now, randomToken, safeEqual } from '../util';
import { esc, tgCallResult, tgEdit, type TgButton } from './render';
import { botToken, hmacHex } from './token';
import type { Lang, TgAction, TgCtx, TgScreen } from './types';

export const NAV_TTL_S = 24 * 3600;
export const CONFIRM_TTL_S = 120;
/** Server-side arg holding the org an action button was rendered in. */
export const ORG_ARG = '_org';
export const screens = new Map<string, TgScreen>();
export const actions = new Map<string, TgAction>();

export type ButtonCtx = { env: Env; chatRef: string; user: { id: string } | null; org?: { orgId: string } | null };
type Args = Record<string, unknown>;

/* ---------------- signed navigation ---------------- */
const SAFE = /^[A-Za-z0-9_.:-]*$/;
function packArgs(args: Args): string | null {
  const out: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (!/^[a-z_]{1,16}$/i.test(k)) return null;
    if (v === null) out.push(`${k}=!n`);
    else if (typeof v === 'boolean') out.push(`${k}=!${v ? 1 : 0}`);
    else if (typeof v === 'number' && Number.isFinite(v)) out.push(`${k}=~${v}`);
    else if (typeof v === 'string' && SAFE.test(v)) out.push(`${k}=${v}`);
    else return null;
  }
  return out.join('&');
}
function unpackArgs(s: string): Args {
  const out: Args = {};
  for (const kv of s ? s.split('&') : []) {
    const i = kv.indexOf('=');
    const v = kv.slice(i + 1);
    out[kv.slice(0, i)] = v === '!n' ? null : v === '!1' ? true : v === '!0' ? false : v.startsWith('~') ? Number(v.slice(1)) : v;
  }
  return out;
}
const orgTag = (orgId?: string | null) => (orgId ? orgId.slice(-4) : '-');
const sign = async (env: Env, chatRef: string, body: string) => (await hmacHex((await botToken(env)) ?? 'unset', `nav:${chatRef}:${body}`)).slice(0, 10);

/** A verified nav press, or null when the signature does not match this chat. */
export async function readNav(env: Env, chatRef: string, data: string): Promise<{ org: string; screen: string; args: Args } | null> {
  const m = /^s:([0-9a-f]{10}):(([^|]+)\|([^|]+)\|([^|]*))$/.exec(data);
  if (!m || !safeEqual(m[1], await sign(env, chatRef, m[2]))) return null;
  return { org: m[3], screen: m[4], args: unpackArgs(m[5]) };
}
export const sameOrg = (tag: string, orgId?: string | null) => tag === orgTag(orgId);

/** Opens a screen. Falls back to a stored token when the args do not fit in Telegram's 64 bytes. */
export async function screenButton(ctx: ButtonCtx, label: string, screen: string, args: Args = {}): Promise<TgButton> {
  const packed = packArgs(args);
  if (packed !== null) {
    const body = `${orgTag(ctx.org?.orgId)}|${screen}|${packed}`;
    if (body.length <= 51) return { text: label, data: `s:${await sign(ctx.env, ctx.chatRef, body)}:${body}` };
  }
  return button(ctx, label, 'menu', { screen, args }, { ttlS: 7 * 24 * 3600 });
}

/** Runs an action. The row is stored when the message carrying the button is sent (render.ts). */
export async function button(ctx: ButtonCtx, label: string, action: string, args: Args = {}, o: { singleUse?: boolean; ttlS?: number } = {}): Promise<TgButton> {
  const token = randomToken(12);
  if (ctx.org?.orgId) args = { ...args, [ORG_ARG]: ctx.org.orgId };
  const ttl = o.ttlS ?? (o.singleUse ? CONFIRM_TTL_S : NAV_TTL_S);
  return { text: label, data: `t:${token}`, row: { token, chatRef: ctx.chatRef, userId: ctx.user?.id ?? null, action, args: JSON.stringify(args).slice(0, 2000),
    singleUse: !!o.singleUse, createdAt: now(), expiresAt: new Date(Date.now() + ttl * 1000).toISOString() } };
}

/** Navigation row present on every screen: [◀️ Quay lại] [🏠 Menu]. */
export async function navRow(ctx: TgCtx, back?: { screen: string; args?: Args }): Promise<TgButton[]> {
  const row: TgButton[] = [];
  if (back && back.screen !== 'main') row.push(await screenButton(ctx, ctx.t('◀️ Quay lại', '◀️ Back'), back.screen, back.args ?? {}));
  row.push(await screenButton(ctx, '🏠 Menu', 'main'));
  return row;
}

/** Shows a screen: edits the pressed message in place, or sends a new one. RBAC re-checked. */
export async function menu(ctx: TgCtx, screen: string, args: Args = {}): Promise<void> {
  const s = screens.get(screen);
  if (!s) { await ctx.edit(esc(ctx.t('Mục này không còn. Mở lại menu nhé.', 'This item no longer exists. Open the menu again.')), [await navRow(ctx)]); return; }
  if (s.action && !ctx.org) {
    await ctx.edit(esc(ctx.t('Tài khoản của bạn chưa thuộc doanh nghiệp nào đang hoạt động. Dùng /org để chọn.', 'Your account has no active organization. Use /org to pick one.')), [await navRow(ctx)]);
    return;
  }
  if (s.action && !ctx.can(s.action)) {
    await ctx.edit(esc(ctx.t('Bạn không có quyền xem mục này trong doanh nghiệp hiện tại.', 'You do not have permission for this in the current organization.')), [await navRow(ctx)]);
    return;
  }
  const r = await s.render(ctx, args);
  await ctx.edit(r.html, r.buttons);
}

/* ---------------- persistent reply keyboard ---------------- */
export const KEYBOARD: { screen: string; vi: string; en: string }[][] = [
  [{ screen: 'overview', vi: '📊 Tổng quan', en: '📊 Overview' }, { screen: 'assets', vi: '🌐 Tài sản', en: '🌐 Assets' }, { screen: 'findings', vi: '🚨 Lỗ hổng', en: '🚨 Findings' }],
  [{ screen: 'scan', vi: '📡 Quét', en: '📡 Scan' }, { screen: 'ai', vi: '✨ Hỏi AI', en: '✨ Ask AI' }, { screen: 'main', vi: '🏠 Menu', en: '🏠 Menu' }],
];
/** Labels of earlier keyboards still shown on users' phones. */
const LEGACY: Record<string, string> = { 'tin bảo mật': 'news', 'security news': 'news', engine: 'engines', engines: 'engines', 'báo cáo': 'report', reports: 'report', 'cài đặt': 'settings', settings: 'settings' };
export const replyKeyboard = (lang: Lang) => ({ keyboard: KEYBOARD.map((row) => row.map((k) => ({ text: k[lang] }))), resize_keyboard: true, is_persistent: true });
const bare = (s: string) => s.trim().replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase();
export function screenForLabel(text: string): string | null {
  const s = bare(text);
  if (!s) return null;
  for (const row of KEYBOARD) for (const k of row) if (s === bare(k.vi) || s === bare(k.en)) return k.screen;
  return LEGACY[s] ?? null;
}

/** Sends "⏳ …" now and returns a function that replaces it with the final message. */
export async function thinking(ctx: TgCtx, label?: string): Promise<(html: string, buttons?: TgButton[][]) => Promise<void>> {
  const html = `⏳ <i>${esc(label ?? ctx.t('Đang chuẩn bị câu trả lời…', 'Preparing the answer…'))}</i>`;
  const r = await tgCallResult<{ message_id: number }>(ctx.env, 'sendMessage', { chat_id: ctx.chatId, text: html, parse_mode: 'HTML' }).catch(() => null);
  return async (out, buttons = []) => {
    if (r?.message_id) { try { await tgEdit(ctx.env, ctx.chatId, r.message_id, out, buttons); return; } catch { /* gone → new message */ } }
    await ctx.reply(out, { buttons });
  };
}
