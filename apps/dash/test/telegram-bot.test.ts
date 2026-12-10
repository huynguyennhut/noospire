// Telegram bot screens/actions — safety properties. LOCAL SYNTHETIC TEST (miniflare D1, FakeNet):
// the Telegram Bot API and the Anthropic API are FakeNet mocks; egress is blocked. The bot token, webhook
// secret and AI key below are fake test-only strings, never real credentials.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addMember, seedFinding, seedOrg, uid, type Fixture } from './helpers';
import { FakeNet } from './helpers-net';
import { E, okr, seedAsset, seedVerified, tapi, tlogin } from './helpers-platform';

const ENV = env as unknown as Record<string, string | undefined>;
const SECRET = 'test-only-webhook-secret';
let net: FakeNet;
let sent: { method: string; body: any }[];
let aiReply: unknown = null;
let aiCalls = 0;

beforeEach(() => {
  net = new FakeNet().install();
  sent = [];
  aiCalls = 0;
  ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
  ENV.TELEGRAM_WEBHOOK_SECRET = SECRET;
  net.route('https://api.telegram.org', async (req) => {
    const method = new URL(req.url).pathname.split('/').pop()!;
    const ct = req.headers.get('content-type') ?? '';
    sent.push({ method, body: ct.includes('json') ? JSON.parse(await req.text()) : {} });
    return Response.json({ ok: true, result: { message_id: 900 } });
  });
  net.route('https://api.anthropic.com/v1/messages', () => {
    aiCalls++;
    return Response.json({
      id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
      content: [{ type: 'text', text: JSON.stringify(aiReply) }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
  });
});
afterEach(() => {
  net.restore();
  delete ENV.TELEGRAM_WEBHOOK_SECRET; delete ENV.TELEGRAM_BOT_TOKEN; delete ENV.ANTHROPIC_API_KEY;
});

let chatSeq = 0;
const newChat = () => 515150000 + Math.floor(Math.random() * 10_000) * 100 + (++chatSeq);
const hook = (body: unknown) => tapi(null, 'POST', '/api/integrations/telegram/webhook', body, { headers: { 'x-telegram-bot-api-secret-token': SECRET } });
const say = (chat: number, text: string) => hook({ update_id: Math.floor(Math.random() * 2e9), message: { message_id: 10, text, chat: { id: chat, type: 'private' }, from: { id: chat } } });
const press = (chat: number, data: string) =>
  hook({ update_id: Math.floor(Math.random() * 2e9), callback_query: { id: uid('cb'), data, from: { id: chat }, message: { message_id: 55, chat: { id: chat, type: 'private' } } } });
const texts = () => sent.filter((x) => x.method === 'sendMessage' || x.method === 'editMessageText');
const lastText = () => texts().at(-1)?.body.text as string;
const lastAnswer = () => sent.filter((x) => x.method === 'answerCallbackQuery').at(-1)?.body.text as string | undefined;
const buttons = (m = texts().at(-1)!) => (m.body.reply_markup?.inline_keyboard ?? []).flat() as { text: string; callback_data: string }[];
const btn = (re: RegExp) => { const b = buttons().find((x) => re.test(x.text)); if (!b) throw new Error(`no button ${re} in: ${buttons().map((x) => x.text).join(' | ')}`); return b.callback_data; };
const runsFor = async (assetId: string) => (await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE asset_id = ?').bind(assetId).first<{ n: number }>())!.n;
const setRole = (fx: Fixture, userId: string, role: string) => E.DB.prepare('UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?').bind(role, fx.orgId, userId).run();

/** Fixture: the org's bot access is ACTIVE (the real issue → activate flow is covered in its own test). */
const activateBot = (orgId: string) => E.DB.prepare(
  `INSERT OR REPLACE INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES ('bk_fx_' || ?1, ?1, 'Fixture', 'fixture:' || ?1, 'fixture0', ?2, ?3)`,
).bind(orgId, new Date().toISOString(), new Date().toISOString()).run();

/** Links a fresh private chat to a user (dash link code → /link) and makes `fx` the chat's active org. */
async function linkChat(fx: Fixture, email: string, userId: string): Promise<number> {
  const chat = newChat();
  const s = await tlogin(email);
  const lc = okr(await tapi(s, 'POST', '/api/integrations/telegram/link-code', {}), 201).telegram;
  okr(await say(chat, `/link ${lc.code}`), 200);
  const r = await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE user_id = ?').bind(fx.orgId, userId).run();
  expect(r.meta.changes).toBeGreaterThan(0);
  await activateBot(fx.orgId);
  return chat;
}

async function scannableAsset(fx: Fixture): Promise<{ id: string; host: string }> {
  const host = `tg-${uid('h').slice(-8).toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`;
  const id = await seedAsset(fx, host, { name: `Web ${host}`, scope: 'IN_SCOPE' });
  await seedVerified(fx, id, host);
  net.site(host, { status: 200, body: 'ok' });
  return { id, host };
}

describe('Telegram bot — access control', () => {
  it('an unlinked chat gets only linking instructions; its button presses do nothing', async () => {
    const chat = newChat();
    okr(await say(chat, '/scan'), 200);
    expect(lastText()).toContain('/link');
    expect(buttons()).toHaveLength(0);
    okr(await press(chat, 't:abcdefghijkl'), 200);
    expect(lastAnswer()).toMatch(/Chưa liên kết|Not linked/);
    expect(sent.at(-1)!.method).toBe('answerCallbackQuery');
  });

  it('callback tokens are bound to their chat and to the org they were rendered in', async () => {
    const a = await seedOrg('tgxa');
    const b = await seedOrg('tgxb');
    const asset = await scannableAsset(a);
    const chatA = await linkChat(a, a.users.owner.email, a.users.owner.id);
    const chatB = await linkChat(b, b.users.owner.email, b.users.owner.id);
    okr(await say(chatA, `/scan ${asset.host} quick`), 200);
    const confirm = btn(/Xác nhận quét|Confirm scan/);

    // org B's chat replays org A's token → refused, no run
    okr(await press(chatB, confirm), 200);
    expect(lastAnswer()).toMatch(/hết hạn|expired/);
    expect(await runsFor(asset.id)).toBe(0);

    // the same user switches the chat to another org they belong to → A's buttons are refused
    await addMember(b.orgId, a.users.owner.id, 'OWNER');
    await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE user_id = ?').bind(b.orgId, a.users.owner.id).run();
    okr(await press(chatA, confirm), 200);
    expect(lastAnswer()).toMatch(/doanh nghiệp khác|another organization/);
    expect(await runsFor(asset.id)).toBe(0);
  });

  it('single-use confirmations work once; expired tokens are refused', async () => {
    const fx = await seedOrg('tgsu');
    const asset = await scannableAsset(fx);
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    okr(await say(chat, `/scan ${asset.host} quick`), 200);
    const confirm = btn(/Xác nhận quét|Confirm scan/);
    okr(await press(chat, confirm), 200);
    expect(await runsFor(asset.id)).toBe(1);
    okr(await press(chat, confirm), 200);
    expect(lastAnswer()).toMatch(/hết hạn|expired/);
    expect(await runsFor(asset.id)).toBe(1);
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND actor = ? AND action = 'telegram.scan'`)
      .bind(fx.orgId, `telegram:${fx.users.owner.id}`).first<{ n: number }>();
    expect(aud!.n).toBe(1);

    // a fresh confirm token that has expired
    okr(await say(chat, `/scan ${asset.host} quick`), 200);
    const stale = btn(/Xác nhận quét|Confirm scan/);
    await E.DB.prepare('UPDATE tg_callbacks SET expires_at = ? WHERE token = ?').bind(new Date(Date.now() - 1000).toISOString(), stale.slice(2)).run();
    okr(await press(chat, stale), 200);
    expect(lastAnswer()).toMatch(/hết hạn|expired/);
    expect(await runsFor(asset.id)).toBe(1);
  });

  it('read-only roles (AUDITOR, BILLING) cannot scan or mark a false positive, including with buttons rendered before a demotion', async () => {
    const fx = await seedOrg('tgrb');
    const asset = await scannableAsset(fx);
    const fnd = await seedFinding(fx, { asset: asset.id, title: 'Thiếu tiêu đề HSTS' });

    const aud = await linkChat(fx, fx.users.auditor.email, fx.users.auditor.id);
    okr(await say(aud, `/scan ${asset.host} quick`), 200);
    expect(lastText()).toMatch(/không có quyền|lack permission/);
    okr(await say(aud, `/fp ${fnd} nhầm`), 200);
    expect(lastText()).toMatch(/không có quyền|lack permission/);
    okr(await say(aud, `/finding ${fnd}`), 200);
    expect(buttons().some((x) => /Báo nhầm|False positive/.test(x.text))).toBe(false);

    // owner renders confirm + false-positive buttons, then is demoted (a refused single-use press still burns
    // the token — fail closed — so fresh buttons are rendered for each role)
    const own = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    for (const role of ['AUDITOR', 'BILLING']) {
      await setRole(fx, fx.users.owner.id, 'OWNER');
      okr(await say(own, `/scan ${asset.host} quick`), 200);
      const confirm = btn(/Xác nhận quét|Confirm scan/);
      okr(await say(own, `/finding ${fnd}`), 200);
      const fp = btn(/Báo nhầm|False positive/);
      await setRole(fx, fx.users.owner.id, role);
      okr(await press(own, confirm), 200);
      expect(lastAnswer()).toMatch(/Không có quyền|Not permitted/);
      okr(await press(own, fp), 200);
      expect(lastAnswer()).toMatch(/Không có quyền|Not permitted/);
    }
    expect(await runsFor(asset.id)).toBe(0);
    expect((await E.DB.prepare('SELECT status FROM findings WHERE id = ?').bind(fnd).first<{ status: string }>())!.status).toBe('NEW');
  });

  it('a scan of an unverified asset is refused with a clear message, even via a token issued while it was verified', async () => {
    const fx = await seedOrg('tguv');
    const host = `tguv-${uid('h').slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`;
    const raw = await seedAsset(fx, host, { name: `Chưa xác minh ${host}`, verification: 'UNVERIFIED', scope: 'IN_SCOPE' });
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    okr(await say(chat, `/scan ${host} quick`), 200);
    expect(lastText()).toMatch(/⛔/);
    expect(lastText()).toMatch(/sở hữu|ownership/i);
    expect(buttons().some((x) => /Xác nhận quét|Confirm scan/.test(x.text))).toBe(false);

    // verified when the card was rendered, unverified when pressed → the orchestrator gate refuses
    const asset = await scannableAsset(fx);
    okr(await say(chat, `/scan ${asset.host} quick`), 200);
    const confirm = btn(/Xác nhận quét|Confirm scan/);
    await E.DB.prepare(`UPDATE assets SET verification_status = 'UNVERIFIED', verified_via = NULL WHERE id = ?`).bind(asset.id).run();
    okr(await press(chat, confirm), 200);
    expect(lastText()).toMatch(/⛔/);
    expect(await runsFor(asset.id)).toBe(0);
    expect(await runsFor(raw)).toBe(0);
    const refused = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'telegram.scan_refused'`).bind(fx.orgId).first<{ n: number }>();
    expect(refused!.n).toBe(1);
  });
});

describe('Telegram bot — AI and evidence', () => {
  it('an AI proposal is only a button: nothing runs until it is pressed; unknown intents are rejected', async () => {
    ENV.ANTHROPIC_API_KEY = 'test-only-platform-key-0000000000000000';
    const fx = await seedOrg('tgai');
    const asset = await scannableAsset(fx);
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);

    aiReply = { intent: 'scan', args: { asset: asset.host, profile: 'quick', severity: null, id: null, run_id: null, op: null, question: null, finding_id: null }, reason: 'Bạn muốn quét trang web.' };
    okr(await say(chat, 'quét giúp tôi trang web công ty'), 200);
    expect(aiCalls).toBe(1);
    expect(lastText()).toMatch(/Ý bạn là|Did you mean/);
    expect(await runsFor(asset.id)).toBe(0);
    const scans = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'telegram.scan'`).bind(fx.orgId).first<{ n: number }>();
    expect(scans!.n).toBe(0);
    // pressing the proposal only opens the confirmation card — still no run
    okr(await press(chat, buttons()[0].callback_data), 200);
    expect(lastText()).toMatch(/Xác nhận quét|Confirm scan/);
    expect(await runsFor(asset.id)).toBe(0);

    // a made-up intent (e.g. a destructive one) never becomes a button
    aiReply = { intent: 'delete_asset', args: { asset: asset.host, profile: null, severity: null, id: null, run_id: null, op: null, question: null, finding_id: null }, reason: 'x' };
    okr(await say(chat, 'xoá hết tài sản đi'), 200);
    expect(lastText()).toMatch(/chưa hiểu|did not understand/);
    expect(buttons().some((x) => /delete|xoá/i.test(x.text))).toBe(false);
    const prop = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'telegram.ai_proposal'`).bind(fx.orgId).first<{ n: number }>();
    expect(prop!.n).toBe(2);
  });

  it('finding evidence shown in chat is redacted', async () => {
    const fx = await seedOrg('tgev');
    const fnd = await seedFinding(fx, { title: 'Lộ khoá API trong mã nguồn' });
    const leak = 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 password=Hunter2Secret! owner@customer.example.com';
    await E.DB.prepare('UPDATE findings SET evidence = ? WHERE id = ?').bind(leak, fnd).run();
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    okr(await say(chat, `/finding ${fnd}`), 200);
    const t = lastText();
    expect(t).toMatch(/Bằng chứng|Evidence/);
    expect(t).toContain('REDACTED');
    for (const secret of ['abcdefghijklmnopqrstuvwxyz0123', 'Hunter2Secret', 'owner@customer.example.com']) expect(t).not.toContain(secret);
  });
});
