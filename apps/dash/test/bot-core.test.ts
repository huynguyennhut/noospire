// Rewritten bot core: it always answers, signed navigation, pasted link codes, webhook secrets, self-repair.
// LOCAL SYNTHETIC TEST (miniflare D1, FakeNet Telegram); tokens and secrets are fake test-only strings.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrg, type Fixture, uid } from './helpers';
import { FakeNet } from './helpers-net';
import { E, okr, tapi, tlogin } from './helpers-platform';
import { chatRefOf } from '../worker/lib/telegram/link';
import { chatIdOf } from '../worker/lib/telegram/context';
import { tgSend } from '../worker/lib/telegram/render';
import { webhookSecretFor } from '../worker/lib/telegram/token';
import { ensureWebhook, hostBeat, hostFailover, hostGone } from '../worker/lib/telegram/webhook';
import { decryptShared, encryptShared, encryptString } from '../worker/lib/crypto';

const ENV = env as unknown as Record<string, string | undefined>;
const TOKEN = '000000:test-only-fake-token';
let net: FakeNet;
let sent: { method: string; body: any }[];
let reply: (method: string, body: any) => Response | null;

beforeEach(() => {
  net = new FakeNet().install();
  sent = [];
  reply = () => null;
  ENV.TELEGRAM_BOT_TOKEN = TOKEN;
  net.route('https://api.telegram.org', async (req) => {
    const method = new URL(req.url).pathname.split('/').pop()!;
    const body = JSON.parse(await req.text());
    sent.push({ method, body });
    return reply(method, body) ?? Response.json({ ok: true, result: { message_id: 900 } });
  });
});
afterEach(() => { net.restore(); delete ENV.TELEGRAM_BOT_TOKEN; });

let seq = 0;
const newChat = () => 616160000 + Math.floor(Math.random() * 10_000) * 100 + ++seq;
const hook = async (body: unknown, secret?: string) =>
  tapi(null, 'POST', '/api/integrations/telegram/webhook', body, { headers: { 'x-telegram-bot-api-secret-token': secret ?? (await webhookSecretFor(TOKEN)) } });
const upd = () => Math.floor(Math.random() * 2e9);
const say = (chat: number, text: string) => hook({ update_id: upd(), message: { message_id: 10, text, chat: { id: chat, type: 'private' }, from: { id: chat } } });
const press = (chat: number, data: string) => hook({ update_id: upd(), callback_query: { id: uid('cb'), data, from: { id: chat }, message: { message_id: 55, chat: { id: chat, type: 'private' } } } });
const texts = () => sent.filter((x) => x.method === 'sendMessage' || x.method === 'editMessageText');
const last = () => texts().at(-1)?.body;
const btns = () => (last()?.reply_markup?.inline_keyboard ?? []).flat() as { text: string; callback_data: string }[];
const btn = (re: RegExp) => btns().find((x) => re.test(x.text))!.callback_data;
const answerText = () => sent.filter((x) => x.method === 'answerCallbackQuery').at(-1)?.body.text as string | undefined;

const newCode = async (fx: Fixture) => okr(await tapi(await tlogin(fx.users.owner.email), 'POST', '/api/integrations/telegram/link-code', {}), 201).telegram.code as string;
async function linked(tag: string): Promise<{ fx: Fixture; chat: number }> {
  const fx = await seedOrg(tag);
  const chat = newChat();
  okr(await say(chat, `/link ${await newCode(fx)}`), 200);
  await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE user_id = ?').bind(fx.orgId, fx.users.owner.id).run();
  await E.DB.prepare(`INSERT INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES ('bk_c_' || ?1, ?1, 'Fixture', 'core:' || ?1, 'fixture0', ?2, ?2)`)
    .bind(fx.orgId, new Date().toISOString()).run();
  return { fx, chat };
}

describe('bot core — webhook secret', () => {
  it('accepts the secret derived from the bot token and refuses any other', async () => {
    expect((await hook({ update_id: upd() }, 'wrong')).status).toBe(401);
    expect((await hook({ update_id: upd() })).status).toBe(200);
  });

  it('repairs a webhook that points elsewhere or is rejected, and leaves a healthy one alone', async () => {
    const e = { ...E, DASH_URL: 'https://dash.example.com' } as any;
    const state = async (info: object) => { sent = []; reply = (m) => (m === 'getWebhookInfo' ? Response.json({ ok: true, result: info }) : null); return ensureWebhook(e); };
    const url = 'https://dash.example.com/api/integrations/telegram/webhook';
    expect(await state({ url: 'https://old-staging.example.com/x' })).toBe('repaired');
    expect(sent.at(-1)).toMatchObject({ method: 'setWebhook', body: { url, secret_token: await webhookSecretFor(TOKEN) } });
    expect(await state({ url, last_error_message: 'Wrong response from the webhook: 401 Unauthorized', last_error_date: Math.floor(Date.now() / 1000) })).toBe('repaired');
    expect(await state({ url })).toBe('ok');
    expect(sent.some((x) => x.method === 'setWebhook')).toBe(false);
  });
});

describe('bot core — it always answers', () => {
  it('an unlinked chat is answered every time, not only the first', async () => {
    const chat = newChat();
    for (let i = 0; i < 3; i++) { sent = []; okr(await say(chat, 'xin chào'), 200); expect(last().text).toMatch(/Liên kết/); }
  });

  it('going over the rate limit is said once', async () => {
    const { chat } = await linked('bcrl');
    sent = [];
    await E.DB.prepare('INSERT OR REPLACE INTO telegram_rate (chat_ref, window_start, count) VALUES (?,?,20)').bind(await chatRefOf(chat), new Date().toISOString()).run();
    okr(await say(chat, '/help'), 200);
    okr(await say(chat, '/help'), 200);
    expect(texts()).toHaveLength(1);
    expect(last().text).toMatch(/nhanh/);
  });

  it('an unknown command gets a hint', async () => {
    const { chat } = await linked('bcuk');
    okr(await say(chat, '/khongco'), 200);
    expect(last().text).toContain('/khongco');
  });

  it('HTML that Telegram refuses is resent as plain text; "not modified" is not an error', async () => {
    reply = (m, b) => (m === 'sendMessage' && b.parse_mode ? Response.json({ ok: false, description: "Bad Request: can't parse entities" }, { status: 400 }) : null);
    await tgSend(E as any, '123', '<b>Chào</b> &lt;bạn&gt;');
    expect(last()).toMatchObject({ text: 'Chào <bạn>' });
    const { chat } = await linked('bcnm');
    reply = (m) => (m === 'editMessageText' ? Response.json({ ok: false, description: 'Bad Request: message is not modified' }, { status: 400 }) : null);
    okr(await say(chat, '/menu'), 200);
    const data = btn(/Tổng quan/);
    sent = [];
    okr(await press(chat, data), 200);
    expect(sent.filter((x) => x.method === 'sendMessage')).toHaveLength(0);
  });
});

describe('bot core — linking', () => {
  it('a pasted code links; a newer code does not kill the older one; a repeated code is explained', async () => {
    const fx = await seedOrg('bclk');
    const older = await newCode(fx);
    await newCode(fx);
    const chat = newChat();
    okr(await say(chat, older), 200);
    expect(last().text).toMatch(/Đã liên kết/);
    okr(await say(chat, `/start ${older}`), 200);
    expect(last().text).toMatch(/đã liên kết rồi/);
    okr(await say(newChat(), `/start ${older}`), 200);
    expect(last().text).toMatch(/đã được dùng/);
  });
});

describe('bot core — signed navigation', () => {
  it('opens screens without storing a token; forged, foreign and other-org buttons are refused', async () => {
    const { fx, chat } = await linked('bcnav');
    const other = await linked('bcnav2');
    okr(await say(chat, '/menu'), 200);
    const data = btn(/Lỗ hổng/);
    expect(data).toMatch(/^s:/);
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM tg_callbacks WHERE chat_ref = ?').bind(await chatRefOf(chat)).first<{ n: number }>();
    expect(n!.n).toBe(0);
    okr(await press(chat, data), 200);
    expect(sent.at(-1)!.method).toBe('editMessageText');

    okr(await press(chat, data.replace('findings', 'assets')), 200); // args/screen changed
    expect(answerText()).toMatch(/hết hạn/);
    okr(await press(other.chat, data), 200); // someone else's chat
    expect(answerText()).toMatch(/hết hạn/);

    const b = await seedOrg('bcnav3');
    await E.DB.prepare(`INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?,?,'OWNER',?)`).bind(b.orgId, fx.users.owner.id, new Date().toISOString()).run().catch(() =>
      E.DB.prepare(`INSERT INTO memberships (id, org_id, user_id, role, created_at) VALUES (?,?,?,'OWNER',?)`).bind(uid('mbr'), b.orgId, fx.users.owner.id, new Date().toISOString()).run());
    await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE chat_ref = ?').bind(b.orgId, await chatRefOf(chat)).run();
    okr(await press(chat, data), 200);
    expect(answerText()).toMatch(/doanh nghiệp khác/);
  });

  it('every button fits Telegram\'s 64-byte limit', async () => {
    const { chat } = await linked('bc64');
    for (const c of ['/menu', '/status', '/assets', '/findings', '/scan', '/auto', '/news', '/engines', '/org', '/notify', '/tasks', '/posture', '/help', '/report']) {
      okr(await say(chat, c), 200);
      for (const x of btns()) expect(new TextEncoder().encode(x.callback_data).length, `${c} ${x.text}`).toBeLessThanOrEqual(64);
    }
  });

  it('an internal row (pending input) can never be pressed as a button', async () => {
    const { fx, chat } = await linked('bcint');
    await E.DB.prepare(`INSERT INTO tg_callbacks (token, chat_ref, user_id, action, args, single_use, created_at, expires_at) VALUES ('abcdefghij00', ?, ?, 'input:fp', '{}', 1, ?, '2999-01-01T00:00:00.000Z')`)
      .bind(await chatRefOf(chat), fx.users.owner.id, new Date().toISOString()).run();
    okr(await press(chat, 't:abcdefghij00'), 200);
    expect(answerText()).toMatch(/hết hạn/);
  });
});

describe('bot core — secrets', () => {
  it('a chat id sealed with another key is repaired by the next message', async () => {
    const { chat } = await linked('bcheal');
    const ref = await chatRefOf(chat);
    const foreign = await encryptString({ DATA_KEY: btoa('x'.repeat(32)) }, JSON.stringify({ chat_id: String(chat) }), `notification_channel:tgchat:${ref}`);
    await E.DB.prepare('UPDATE telegram_chats SET chat_id_enc = ? WHERE chat_ref = ?').bind(foreign, ref).run();
    okr(await say(chat, '/menu'), 200);
    const row = await E.DB.prepare('SELECT chat_ref, chat_id_enc FROM telegram_chats WHERE chat_ref = ?').bind(ref).first<any>();
    expect(await chatIdOf(E as any, row)).toBe(String(chat));
  });

  it('values sealed with the shared key are readable by both Workers; older DATA_KEY values still open', async () => {
    const shared = btoa('s'.repeat(32));
    const admin = { DATA_KEY: btoa('a'.repeat(32)), DATA_KEY_SHARED: shared };
    const tenant = { DATA_KEY: btoa('t'.repeat(32)), DATA_KEY_SHARED: shared };
    expect(await decryptShared(tenant, await encryptShared(admin, 'v', 'k'), 'k')).toBe('v');
    expect(await decryptShared(tenant, await encryptString(tenant, 'old', 'k'), 'k')).toBe('old');
  });
});

describe('bot core — bot host failover', () => {
  it('leaves a live host alone and puts the webhook back once it goes quiet', async () => {
    const e = { ...E, DASH_URL: 'https://dash.example.com' } as any;
    reply = (m) => (m === 'getWebhookInfo' ? Response.json({ ok: true, result: { url: '' } }) : null);
    await hostGone(e);
    expect(await hostFailover(e)).toBe('none');
    await hostBeat(e);
    expect(await hostFailover(e)).toBe('alive');
    expect(await ensureWebhook(e)).toBe('hosted');
    expect(sent).toHaveLength(0);
    await E.DB.prepare(`UPDATE platform_settings SET value = ? WHERE key = 'bot_host_seen_at'`).bind(new Date(Date.now() - 6 * 60_000).toISOString()).run();
    expect(await hostFailover(e)).toBe('repaired');
    expect(sent.at(-1)!.method).toBe('setWebhook');
    expect(await hostFailover(e)).toBe('none');
  });
});
