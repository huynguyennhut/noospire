// The ONE place the bot talks to Telegram: transport (call) + message rendering (send / edit / document).
// - Fixed host, no redirects. The token only appears in the request URL; errors carry the method name only.
// - A reply must reach the user: HTML Telegram rejects is resent as plain text, "message is not modified" is a
//   success, and a short 429 is waited out once.
// - Buttons that need server-side state carry their tg_callbacks row with them; the rows of exactly the buttons in
//   this message are stored in one batch before it is sent. No module-level state (Workers forbid sharing I/O
//   objects between requests).
import type { Env } from '../types';
import { ChannelError, channelNet, TELEGRAM_API_HOST } from '../channels';
import { botToken } from './token';

export const TG_MAX = 4096;
export interface TokenRow { token: string; chatRef: string; userId: string | null; action: string; args: string; singleUse: boolean; createdAt: string; expiresAt: string }
export interface TgButton { text: string; data?: string; url?: string; row?: TokenRow }

export const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const b = (s: unknown) => `<b>${esc(s)}</b>`;
export const code = (s: unknown) => `<code>${esc(s)}</code>`;
/** Rendered HTML → readable plain text (fallback when Telegram rejects the markup). */
export const plain = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Splits already-rendered HTML into chunks ≤ max chars, preferring line breaks. Tags must not span lines. */
export function chunk(html: string, max = TG_MAX): string[] {
  const out: string[] = [];
  let cur = '';
  for (const line of html.split('\n')) {
    const parts = line.length > max ? line.match(new RegExp(`[\\s\\S]{1,${max}}`, 'g')) ?? [''] : [line];
    for (const p of parts) {
      if (cur && cur.length + 1 + p.length > max) { out.push(cur); cur = p; } else cur = cur ? `${cur}\n${p}` : p;
    }
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

/* ---------------- transport ---------------- */
interface ApiReply { ok?: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } }
const MAX_WAIT_S = 3;

async function post(token: string, method: string, body: string | FormData, timeoutMs: number): Promise<{ status: number; reply: ApiReply | null }> {
  const f = channelNet.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await f(`https://${TELEGRAM_API_HOST}/bot${token}/${method}`, {
      method: 'POST', redirect: 'manual', body, signal: AbortSignal.timeout(timeoutMs),
      headers: typeof body === 'string' ? { 'content-type': 'application/json' } : undefined,
    });
  } catch { throw new ChannelError('telegram_unreachable', `Telegram ${method}: unreachable`, true); }
  let reply: ApiReply | null = null;
  try { reply = JSON.parse((await res.text()).slice(0, 65_536)) as ApiReply; } catch { /* not JSON */ }
  return { status: res.status, reply };
}

/** Calls a Bot API method and returns its `result`. Throws ChannelError (`telegram_http_<status>`). */
export async function tgCallResult<T = Record<string, unknown>>(env: Env, method: string, payload: Record<string, unknown>, o: { token?: string } = {}): Promise<T | null> {
  const token = o.token ?? (await botToken(env));
  if (!token) throw new ChannelError('telegram_not_configured', 'The Telegram bot token is not configured', false);
  if (!/^[a-zA-Z]{3,40}$/.test(method)) throw new ChannelError('telegram_bad_method', 'bad method', false);
  let { status, reply } = await post(token, method, JSON.stringify(payload), 10_000);
  if (status === 429 && reply?.parameters?.retry_after && reply.parameters.retry_after <= MAX_WAIT_S) {
    await new Promise((r) => setTimeout(r, reply!.parameters!.retry_after! * 1000));
    ({ status, reply } = await post(token, method, JSON.stringify(payload), 10_000));
  }
  if (status >= 200 && status < 300) return (reply?.result as T) ?? null;
  const why = reply?.description ?? '';
  if (status === 400 && /message is not modified/i.test(why)) return null;
  if (status === 400 && payload.parse_mode && typeof payload.text === 'string' && /can't parse entities|tag/i.test(why)) {
    const { parse_mode: _mode, ...rest } = payload;
    return tgCallResult<T>(env, method, { ...rest, text: plain(payload.text).slice(0, TG_MAX) }, { token });
  }
  throw new ChannelError(`telegram_http_${status}`, `Telegram ${method}: HTTP ${status}`, status === 429 || status >= 500);
}
export async function tgCall(env: Env, method: string, payload: Record<string, unknown>): Promise<void> { await tgCallResult(env, method, payload); }

/* ---------------- messages ---------------- */
export async function saveButtons(db: D1Database, buttons: TgButton[][] = []): Promise<void> {
  const rows = buttons.flat().flatMap((x) => (x.row ? [x.row] : []));
  if (!rows.length) return;
  await db.batch(rows.map((r) => db.prepare('INSERT OR IGNORE INTO tg_callbacks (token, chat_ref, user_id, action, args, single_use, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(r.token, r.chatRef, r.userId, r.action, r.args, r.singleUse ? 1 : 0, r.createdAt, r.expiresAt)));
}
export const inlineMarkup = (buttons: TgButton[][]) => ({
  inline_keyboard: buttons.filter((row) => row.length).map((row) => row.map((x) => (x.url ? { text: x.text, url: x.url } : { text: x.text, callback_data: (x.data ?? '-').slice(0, 64) }))),
});
const checkChat = (chatId: string) => { if (!/^-?\d{1,20}$/.test(chatId)) throw new ChannelError('telegram_bad_chat', 'Invalid chat id', false); };

/** Sends HTML (chunked); buttons / reply markup go on the last chunk. Returns the last message id. */
export async function tgSend(env: Env, chatId: string, html: string, o: { buttons?: TgButton[][]; replyMarkup?: Record<string, unknown> } = {}): Promise<number | null> {
  checkChat(chatId);
  await saveButtons(env.DB, o.buttons);
  const parts = chunk(html);
  let id: number | null = null;
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    const r = await tgCallResult<{ message_id?: number }>(env, 'sendMessage', {
      chat_id: chatId, text: parts[i], parse_mode: 'HTML', disable_web_page_preview: true,
      ...(last && o.buttons?.length ? { reply_markup: inlineMarkup(o.buttons) } : last && o.replyMarkup ? { reply_markup: o.replyMarkup } : {}),
    });
    id = r?.message_id ?? null;
  }
  return id;
}
export const tgSendText = (env: Env, chatId: string, text: string) => tgSend(env, chatId, esc(text));

/** Edits a message in place (over-long screens are cut with an ellipsis). */
export async function tgEdit(env: Env, chatId: string, messageId: number, html: string, buttons: TgButton[][] = []): Promise<void> {
  checkChat(chatId);
  await saveButtons(env.DB, buttons);
  await tgCall(env, 'editMessageText', { chat_id: chatId, message_id: messageId, text: html.length > TG_MAX ? `${chunk(html, TG_MAX - 2)[0]}\n…` : html,
    parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: inlineMarkup(buttons) });
}

/** Stops the button spinner. Best effort: an old callback id is not an error. */
export async function tgAnswer(env: Env, callbackId: string, text?: string): Promise<void> {
  try { await tgCall(env, 'answerCallbackQuery', { callback_query_id: callbackId, ...(text ? { text: text.slice(0, 190) } : {}) }); } catch { /* ignore */ }
}

/** Reports are capped well below Telegram's 50 MB upload limit. */
export const TG_DOC_MAX_BYTES = 20 * 1024 * 1024;
export async function tgSendDocument(env: Env, chatId: string, bytes: Uint8Array, filename: string, o: { caption?: string; mime?: string } = {}): Promise<void> {
  await upload(env, chatId, bytes, filename, o);
}
/** Turns an existing text message into the document (Telegram: editMessageMedia can add media to a text message). */
export async function tgEditToDocument(env: Env, chatId: string, messageId: number, bytes: Uint8Array, filename: string, o: { caption?: string; mime?: string } = {}): Promise<void> {
  await upload(env, chatId, bytes, filename, { ...o, messageId });
}
async function upload(env: Env, chatId: string, bytes: Uint8Array, filename: string, o: { caption?: string; mime?: string; messageId?: number }): Promise<void> {
  const token = await botToken(env);
  if (!token) throw new ChannelError('telegram_not_configured', 'The Telegram bot token is not configured', false);
  checkChat(chatId);
  if (bytes.byteLength > TG_DOC_MAX_BYTES) throw new ChannelError('telegram_file_too_large', 'File exceeds the Telegram upload cap', false);
  const form = new FormData();
  const file = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: o.mime ?? 'application/octet-stream' });
  const name = filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  const caption = o.caption ? { caption: o.caption.slice(0, 1000), parse_mode: 'HTML' } : {};
  form.set('chat_id', chatId);
  const method = o.messageId ? 'editMessageMedia' : 'sendDocument';
  if (o.messageId) {
    form.set('message_id', String(o.messageId));
    form.set('media', JSON.stringify({ type: 'document', media: 'attach://file', ...caption }));
    form.set('file', file, name);
  } else {
    for (const [k, v] of Object.entries(caption)) form.set(k, v);
    form.set('document', file, name);
  }
  const { status } = await post(token, method, form, 30_000);
  if (status < 200 || status >= 300) throw new ChannelError(`telegram_http_${status}`, `Telegram ${method}: HTTP ${status}`, status === 429 || status >= 500);
}
