// S5 — notification dispatcher, channels and in-app center. LOCAL SYNTHETIC TEST (miniflare D1, FakeNet):
// every destination (webhooks, Telegram API, DoH) is a FakeNet mock on RFC 2606 names; egress is blocked.
// Telegram token / webhook secret below are fake test-only strings, never real credentials.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrg, uid, type Fixture, type Session } from './helpers';
import { adminApi, adminLogin, createPlatformAdmin } from './helpers-admin';
import { FakeNet } from './helpers-net';
import { E, expectErr, okr, seedAsset, tapi, tlogin } from './helpers-platform';
import { emitEvent } from '../worker/lib/events';
import { CHANNEL_MAX_FAILURES, MAX_ATTEMPTS, dispatchNotifications } from '../worker/lib/notify';
import { hmacHex } from '../worker/lib/channels';

const ENV = env as unknown as Record<string, string | undefined>;
let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); delete ENV.TELEGRAM_WEBHOOK_SECRET; delete ENV.TELEGRAM_BOT_TOKEN; });

interface Ctx { fx: Fixture; s: Session; base: string }
async function setup(label: string): Promise<Ctx> {
  const fx = await seedOrg(label);
  return { fx, s: await tlogin(fx.users.owner.email), base: `/api/orgs/${fx.orgId}` };
}
interface Hit { body: string; headers: Headers }
function hook(url: string, status = 200): Hit[] {
  const got: Hit[] = [];
  net.route(url, async (req) => { got.push({ body: await req.text(), headers: req.headers }); return new Response('ok', { status }); });
  return got;
}
/** Runs the dispatcher until every pending event is fanned out (other test files may have left events behind). */
async function drain(at = new Date()) {
  let total: Record<string, number> = {};
  for (let i = 0; i < 30; i++) {
    const r = await dispatchNotifications(E as any, at, 20_000);
    total = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, (total[k] ?? 0) + v]));
    if (!r.events) break;
  }
  return total;
}
const ev = (orgId: string, o: Record<string, unknown> = {}) => emitEvent(E.DB, {
  orgId, kind: 'finding.new', severity: 'HIGH', title: `Sự kiện thử ${uid('e')}`, data: { title_en: 'Synthetic event' }, ...o,
} as any);
const addMin = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const createWebhook = (c: Ctx, url: string, extra: Record<string, unknown> = {}) =>
  tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'WEBHOOK', name: 'SIEM', url, secret: 'test-only-hmac-secret-0123456789', min_severity: 'INFO', ...extra });
const deliveries = async (channelId: string) =>
  (await E.DB.prepare('SELECT * FROM notification_deliveries WHERE channel_id = ? ORDER BY created_at').bind(channelId).all<Record<string, any>>()).results;

describe('S5 notifications — tenant isolation and write-only secrets', () => {
  it('org B cannot read org A events, channels or deliveries; webhook URL path and secret are never returned', async () => {
    const a = await setup('ntfa');
    const b = await setup('ntfb');
    const url = 'https://hooks.example.net/np/very-secret-path-token';
    hook(url);
    const created = okr(await createWebhook(a, url), 201);
    const chId = created.channel.id;
    const text = JSON.stringify(created);
    expect(text).not.toContain('very-secret-path-token');
    expect(text).not.toContain('test-only-hmac-secret');
    expect(created.channel.host).toBe('hooks.example.net');
    const list = okr(await tapi(a.s, 'GET', `${a.base}/notifications/channels`), 200);
    expect(JSON.stringify(list)).not.toMatch(/very-secret-path-token|test-only-hmac-secret/);
    const row = await E.DB.prepare('SELECT secret_enc FROM notification_channels WHERE id = ?').bind(chId).first<{ secret_enc: string }>();
    expect(row!.secret_enc.startsWith('v1.')).toBe(true);
    expect(row!.secret_enc).not.toContain('very-secret');

    await ev(a.fx.orgId, { title: 'Bí mật của A' });
    const bList = okr(await tapi(b.s, 'GET', `${b.base}/notifications`), 200);
    expect(JSON.stringify(bList)).not.toContain('Bí mật của A');
    const aList = okr(await tapi(a.s, 'GET', `${a.base}/notifications`), 200);
    const aEvent = aList.items.find((x: any) => x.title === 'Bí mật của A');
    expect(aEvent).toBeTruthy();
    expect(okr(await tapi(b.s, 'POST', `${b.base}/notifications/read`, { ids: [aEvent.id] }), 200).marked).toBe(0);
    expect(okr(await tapi(b.s, 'GET', `${b.base}/notifications/channels`), 200).items.find((x: any) => x.id === chId)).toBeUndefined();
    expectErr(await tapi(b.s, 'PATCH', `${b.base}/notifications/channels/${chId}`, { name: 'x' }), 404);
    expectErr(await tapi(b.s, 'GET', `${b.base}/notifications/channels/${chId}/deliveries`), 404);
    expectErr(await tapi(b.s, 'POST', `${b.base}/notifications/channels/${chId}/test`), 404);
    expectErr(await tapi(b.s, 'DELETE', `${b.base}/notifications/channels/${chId}`), 404);
    // B's events and channels never receive A's events
    const bHook = hook('https://hooks.example.org/b');
    okr(await createWebhook(b, 'https://hooks.example.org/b'), 201);
    await drain();
    expect(bHook.every((h) => !h.body.includes('Bí mật của A'))).toBe(true);
  });

  it('RBAC: analyst cannot manage channels; project-scoped engineer sees only events on own-project assets; unread count + mark read', async () => {
    const c = await setup('ntfr');
    const an = await tlogin(c.fx.users.analyst.email);
    expectErr(await tapi(an, 'GET', `${c.base}/notifications/channels`), 403);
    expectErr(await tapi(an, 'POST', `${c.base}/notifications/channels`, { kind: 'EMAIL', name: 'x' }), 403);
    await ev(c.fx.orgId, { title: 'P1 event', assetId: c.fx.assets.web });
    await ev(c.fx.orgId, { title: 'P2 event', assetId: c.fx.assets.p2web });
    await ev(c.fx.orgId, { title: 'Org event' });
    const eng = await tlogin(c.fx.users.engineerP1.email);
    const titles = okr(await tapi(eng, 'GET', `${c.base}/notifications`), 200).items.map((x: any) => x.title);
    expect(titles).toContain('P1 event');
    expect(titles).not.toContain('P2 event');
    expect(titles).not.toContain('Org event');
    const n1 = okr(await tapi(c.s, 'GET', `${c.base}/notifications/unread-count`), 200).unread;
    expect(n1).toBeGreaterThanOrEqual(3);
    const items = okr(await tapi(c.s, 'GET', `${c.base}/notifications?unread=1`), 200).items;
    okr(await tapi(c.s, 'POST', `${c.base}/notifications/read`, { ids: [items[0].id] }), 200);
    expect(okr(await tapi(c.s, 'GET', `${c.base}/notifications/unread-count`), 200).unread).toBe(n1 - 1);
    okr(await tapi(c.s, 'POST', `${c.base}/notifications/read-all`), 200);
    expect(okr(await tapi(c.s, 'GET', `${c.base}/notifications/unread-count`), 200).unread).toBe(0);
    // config changes are audited
    okr(await tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'EMAIL', name: 'Admins' }), 201);
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'integration.channel_create'`).bind(c.fx.orgId).first<{ n: number }>();
    expect(aud!.n).toBe(1);
  });
});

describe('S5 notifications — SSRF-safe destinations', () => {
  it('rejects non-https, IP literals, private DNS answers, userinfo, odd ports and non-vendor hosts; never follows redirects', async () => {
    const c = await setup('ntfs');
    net.a('internal.example.net', '10.1.2.3');
    net.a('meta.example.net', '169.254.169.254');
    for (const url of ['http://hooks.example.net/x', 'https://10.0.0.1/x', 'https://[::1]/x', 'https://internal.example.net/x', 'https://meta.example.net/x',
      'https://user:pw@hooks.example.net/x', 'https://hooks.example.net:8443/x', 'ftp://hooks.example.net/x', 'https://localhost/x']) {
      expectErr(await createWebhook(c, url), 422);
    }
    expectErr(await tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'SLACK', name: 's', url: 'https://hooks.example.net/services/x' }), 422, 'unsafe_destination');
    expectErr(await tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'DISCORD', name: 'd', url: 'https://discord.com/not-webhooks/x' }), 422, 'unsafe_destination');
    expectErr(await createWebhook(c, 'https://hooks.example.net/x', { secret: undefined }), 422);
    expect(await E.DB.prepare('SELECT COUNT(*) AS n FROM notification_channels WHERE org_id = ?').bind(c.fx.orgId).first<{ n: number }>()).toMatchObject({ n: 0 });

    // Redirect at send time → failure (DEAD, not retried) and the redirect target is never contacted.
    net.route('https://redir.example.net/hook', () => new Response(null, { status: 302, headers: { location: 'https://evil.example.org/steal' } }));
    const evil = hook('https://evil.example.org/steal');
    const ch = okr(await createWebhook(c, 'https://redir.example.net/hook'), 201).channel;
    await ev(c.fx.orgId);
    await drain();
    const d = await deliveries(ch.id);
    expect(d).toHaveLength(1);
    expect(d[0].status).toBe('DEAD');
    expect(d[0].last_error).toContain('redirect_refused');
    expect(evil).toHaveLength(0);
    // DNS changed to a private address after configuration → refused at send time, no request to it.
    const okHook = hook('https://rebind.example.net/hook');
    const ch2 = okr(await createWebhook(c, 'https://rebind.example.net/hook'), 201).channel;
    net.clear('rebind.example.net').a('rebind.example.net', '192.168.1.10');
    await ev(c.fx.orgId);
    await drain();
    expect((await deliveries(ch2.id))[0].last_error).toContain('unsafe_target');
    expect(okHook).toHaveLength(0);
  });
});

describe('S5 notifications — delivery, signature, dedupe, digest, retries, auto-disable, test send', () => {
  it('generic webhook is HMAC-SHA256 signed; duplicate dedupe keys and repeated dispatches deliver once', async () => {
    const c = await setup('ntfd');
    const got = hook('https://hooks.example.net/siem');
    const ch = okr(await createWebhook(c, 'https://hooks.example.net/siem'), 201).channel;
    const key = `dup:${uid('k')}`;
    await ev(c.fx.orgId, { title: 'Một lần thôi', dedupeKey: key });
    await ev(c.fx.orgId, { title: 'Một lần thôi', dedupeKey: key });
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM notification_events WHERE org_id = ? AND dedupe_key = ?').bind(c.fx.orgId, key).first<{ n: number }>())!.n).toBe(1);
    await drain();
    await drain();
    expect(got).toHaveLength(1);
    expect((await deliveries(ch.id)).map((d) => d.status)).toEqual(['SENT']);
    const sig = got[0].headers.get('x-noospire-signature')!;
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig)!;
    expect(m).toBeTruthy();
    expect(m[2]).toBe(await hmacHex('test-only-hmac-secret-0123456789', `${m[1]}.${got[0].body}`));
    expect(JSON.parse(got[0].body)).toMatchObject({ type: 'noospire.event', kind: 'finding.new', severity: 'HIGH', title: 'Một lần thôi' });
    // rules: min_severity and kinds filter
    okr(await tapi(c.s, 'PATCH', `${c.base}/notifications/channels/${ch.id}`, { min_severity: 'CRITICAL', kinds: ['finding.new'] }), 200);
    await ev(c.fx.orgId, { severity: 'HIGH', title: 'quá thấp' });
    await ev(c.fx.orgId, { severity: 'CRITICAL', kind: 'scan.failed', title: 'sai loại' });
    await ev(c.fx.orgId, { severity: 'CRITICAL', title: 'khớp' });
    await drain();
    expect(got.map((g) => JSON.parse(g.body).title)).toEqual(['Một lần thôi', 'khớp']);
  });

  it('quiet hours delay immediate deliveries; daily digest sends one message at the digest hour, once per day', async () => {
    const c = await setup('ntfg');
    const got = hook('https://hooks.example.net/digest');
    const ch = okr(await createWebhook(c, 'https://hooks.example.net/digest', { mode: 'DIGEST', digest_hour: 8, timezone: 'Asia/Ho_Chi_Minh' }), 201).channel;
    for (let i = 0; i < 3; i++) await ev(c.fx.orgId, { title: `Bản tin ${i}`, severity: i === 0 ? 'CRITICAL' : 'MEDIUM' });
    const day = new Date().toISOString().slice(0, 10);
    const local = (h: number, m = 0) => new Date(Date.parse(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`) - 7 * 3600_000);
    await drain(local(7, 0));
    expect(got).toHaveLength(0);
    expect((await deliveries(ch.id)).every((d) => d.status === 'DIGEST')).toBe(true);
    await drain(local(8, 5));
    expect(got).toHaveLength(1);
    const body = JSON.parse(got[0].body);
    expect(body.type).toBe('noospire.digest');
    expect(body.items.map((x: any) => x.title)).toEqual(expect.arrayContaining(['Bản tin 0', 'Bản tin 1', 'Bản tin 2']));
    expect((await deliveries(ch.id)).every((d) => d.status === 'SENT')).toBe(true);
    await ev(c.fx.orgId, { title: 'Sau bản tin' });
    await drain(local(9, 0));
    expect(got).toHaveLength(1); // next digest tomorrow

    // quiet hours 22–06 local: an event at 23:00 waits until 06:00; CRITICAL bypasses
    const q = hook('https://hooks.example.net/quiet');
    const qc = okr(await createWebhook(c, 'https://hooks.example.net/quiet', { quiet_start: 22, quiet_end: 6 }), 201).channel;
    await ev(c.fx.orgId, { title: 'Ban đêm', severity: 'HIGH' });
    await ev(c.fx.orgId, { title: 'Khẩn', severity: 'CRITICAL' });
    await drain(local(23, 0));
    expect(q.map((x) => JSON.parse(x.body).title)).toEqual(['Khẩn']);
    const waiting = (await deliveries(qc.id)).find((d) => d.status === 'QUEUED')!;
    expect(waiting.next_attempt_at).toBe(new Date(local(6, 0).getTime() + 86400_000).toISOString());
    await drain(new Date(local(6, 1).getTime() + 86400_000));
    expect(q.map((x) => JSON.parse(x.body).title)).toEqual(['Khẩn', 'Ban đêm']);
  });

  it('retries with backoff then DEAD; consecutive failures auto-disable the channel with an event; test-send works per channel', async () => {
    const c = await setup('ntfx');
    let status = 500;
    const got: number[] = [];
    net.route('https://hooks.example.net/flaky', () => { got.push(status); return new Response('x', { status }); });
    const ch = okr(await createWebhook(c, 'https://hooks.example.net/flaky'), 201).channel;
    await ev(c.fx.orgId, { title: 'Thử lại' });
    const t0 = new Date();
    await drain(t0);
    let d = (await deliveries(ch.id))[0];
    expect(d).toMatchObject({ status: 'QUEUED', attempts: 1 });
    expect(d.next_attempt_at).toBe(addMin(t0, 1).toISOString());
    await drain(addMin(t0, 0.5)); // not due yet
    expect(got).toHaveLength(1);
    let at = t0;
    for (const wait of [2, 6, 16, 61]) { at = addMin(at, wait); await drain(at); }
    d = (await deliveries(ch.id))[0];
    expect(d.status).toBe('DEAD');
    expect(d.attempts).toBe(MAX_ATTEMPTS);
    expect(got).toHaveLength(MAX_ATTEMPTS);
    let chRow = await E.DB.prepare('SELECT status, failure_count FROM notification_channels WHERE id = ?').bind(ch.id).first<{ status: string; failure_count: number }>();
    expect(chRow).toMatchObject({ status: 'ACTIVE', failure_count: MAX_ATTEMPTS });

    // test-send: success resets nothing silently but reports ok; failure → 502 with a code
    status = 200;
    expect(okr(await tapi(c.s, 'POST', `${c.base}/notifications/channels/${ch.id}/test`), 200).ok).toBe(true);
    status = 404;
    const bad = await tapi(c.s, 'POST', `${c.base}/notifications/channels/${ch.id}/test`);
    expect(bad.status).toBe(502);
    expect(bad.body.code).toBe('http_404');

    // auto-disable at CHANNEL_MAX_FAILURES consecutive failures
    status = 500;
    await E.DB.prepare('UPDATE notification_channels SET failure_count = ? WHERE id = ?').bind(CHANNEL_MAX_FAILURES - 1, ch.id).run();
    await ev(c.fx.orgId, { title: 'Giọt nước tràn ly' });
    await ev(c.fx.orgId, { title: 'Bị chặn sau khi tắt', severity: 'LOW' });
    await drain(addMin(at, 300));
    chRow = await E.DB.prepare('SELECT status, failure_count, disabled_reason FROM notification_channels WHERE id = ?').bind(ch.id).first<any>();
    expect(chRow).toMatchObject({ status: 'DISABLED', disabled_reason: 'too_many_failures' });
    const dis = await E.DB.prepare(`SELECT * FROM notification_events WHERE org_id = ? AND kind = 'integration.disabled' AND object_id = ?`).bind(c.fx.orgId, ch.id).all();
    expect(dis.results).toHaveLength(1);
    expect((await deliveries(ch.id)).some((x) => x.status === 'SUPPRESSED')).toBe(true);
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'integration.auto_disable'`).bind(c.fx.orgId).first<{ n: number }>();
    expect(aud!.n).toBe(1);
    expectErr(await tapi(c.s, 'POST', `${c.base}/notifications/channels/${ch.id}/test`), 409, 'channel_inactive');
    // re-enable resets the counter
    const re = okr(await tapi(c.s, 'PATCH', `${c.base}/notifications/channels/${ch.id}`, { enabled: true }), 200).channel;
    expect(re.status).toBe('ACTIVE');
    expect(re.health.failure_count).toBe(0);
  });

  it('email channel writes the outbox only for current members (never free-form addresses)', async () => {
    const c = await setup('ntfm');
    expectErr(await tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'EMAIL', name: 'x', recipients: ['usr_not_a_member'] }), 422);
    okr(await tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'EMAIL', name: 'Admins', recipients: 'ADMINS', min_severity: 'HIGH' }), 201);
    await ev(c.fx.orgId, { title: 'Thư cảnh báo' });
    await drain();
    const mails = (await E.DB.prepare(`SELECT to_email FROM mail_outbox WHERE template = 'notification' AND subject LIKE ?`).bind('%Thư cảnh báo%').all<{ to_email: string }>()).results.map((m) => m.to_email).sort();
    expect(mails).toEqual([c.fx.users.admin.email, c.fx.users.owner.email].sort());
  });
});

describe('S5 Telegram linking', () => {
  it('webhook requires the secret-token header; /start <code> links the chat once; chat id is never returned', async () => {
    const c = await setup('ntft');
    ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
    const sent: any[] = [];
    net.route('https://api.telegram.org', async (req) => { sent.push({ path: new URL(req.url).pathname, body: JSON.parse(await req.text()) }); return Response.json({ ok: true }); });
    const created = okr(await tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'TELEGRAM', name: 'Nhóm SOC', min_severity: 'LOW' }), 201);
    expect(created.channel.status).toBe('PENDING');
    const code = created.telegram.code as string;
    expect(created.telegram.command).toBe(`/link ${code}`);
    const update = (text: string, chatId = 777000111) => ({ update_id: Math.floor(Math.random() * 2e9), message: { message_id: 1, text, chat: { id: chatId, type: 'private', first_name: 'Synthetic' } } });
    const hookCall = (body: unknown, secret?: string) => tapi(null, 'POST', '/api/integrations/telegram/webhook', body, { headers: secret ? { 'x-telegram-bot-api-secret-token': secret } : {} });

    const tok = ENV.TELEGRAM_BOT_TOKEN; delete ENV.TELEGRAM_BOT_TOKEN;
    expectErr(await hookCall(update(`/start ${code}`), 'anything'), 503); // neither a secret nor a token to derive it from
    ENV.TELEGRAM_BOT_TOKEN = tok;
    ENV.TELEGRAM_WEBHOOK_SECRET = 'test-only-webhook-secret';
    expectErr(await hookCall(update(`/start ${code}`)), 401);
    expectErr(await hookCall(update(`/start ${code}`), 'wrong-secret-value-xx'), 401);
    expect((await E.DB.prepare('SELECT status FROM notification_channels WHERE id = ?').bind(created.channel.id).first<{ status: string }>())!.status).toBe('PENDING');

    okr(await hookCall(update(`/start ${code}`), 'test-only-webhook-secret'), 200);
    const ch = okr(await tapi(c.s, 'GET', `${c.base}/notifications/channels`), 200).items.find((x: any) => x.id === created.channel.id);
    expect(ch.status).toBe('ACTIVE');
    expect(JSON.stringify(ch)).not.toContain('777000111');
    expect(sent.at(-1).body.chat_id).toBe('777000111'); // confirmation reply
    // the code is single-use: another chat cannot re-bind the channel
    okr(await hookCall(update(`/start ${code}`, 999), 'test-only-webhook-secret'), 200);
    await ev(c.fx.orgId, { title: 'Gửi Telegram', severity: 'MEDIUM' });
    await drain();
    const delivered = sent.filter((s) => s.body.text?.includes('Gửi Telegram'));
    expect(delivered).toHaveLength(1);
    expect(delivered[0].body.chat_id).toBe('777000111');
    expect(delivered[0].path).toMatch(/^\/bot.+\/sendMessage$/);
  });

  it('platform admin can bind a known chat to an org (SUPERADMIN + step-up, audited); SUPPORT cannot', async () => {
    const c = await setup('ntfadm');
    ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
    const sent: any[] = [];
    net.route('https://api.telegram.org', async (req) => { sent.push(JSON.parse(await req.text())); return Response.json({ ok: true }); });
    const sup = await createPlatformAdmin('SUPPORT', uid('sup'));
    expectErr(await adminApi(await adminLogin(sup.email), 'POST', `/api/admin/notifications/orgs/${c.fx.orgId}/telegram`, { chat_id: '123456', reason: 'owner request in writing' }), 403);
    const su = await createPlatformAdmin('SUPERADMIN', uid('su'));
    const s = await adminLogin(su.email);
    const r = okr(await adminApi(s, 'POST', `/api/admin/notifications/orgs/${c.fx.orgId}/telegram`, { chat_id: '123456', reason: 'owner request in writing', send_test: true }), 201);
    expect(r.test.ok).toBe(true);
    expect(sent[0].chat_id).toBe('123456');
    expect(JSON.stringify(r)).not.toContain('123456');
    const ch = okr(await tapi(c.s, 'GET', `${c.base}/notifications/channels`), 200).items.find((x: any) => x.id === r.channel.id);
    expect(ch).toMatchObject({ kind: 'TELEGRAM', status: 'ACTIVE' });
    const pa = await E.DB.prepare(`SELECT COUNT(*) AS n FROM platform_audit WHERE action = 'org.telegram_link' AND org_id = ?`).bind(c.fx.orgId).first<{ n: number }>();
    expect(pa!.n).toBe(1);
    const health = okr(await adminApi(s, 'GET', '/api/admin/system'), 200);
    expect(health.notifications.deliveries).toHaveProperty('QUEUED');
  });
});

describe('S5 Telegram bot foundation (user binding, registry, buttons)', () => {
  it('links a private chat to a user; unknown/group chats get no commands; buttons are opaque tokens re-checked on every press', async () => {
    const c = await setup('ntfbot');
    ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
    ENV.TELEGRAM_WEBHOOK_SECRET = 'test-only-webhook-secret';
    const sent: any[] = [];
    net.route('https://api.telegram.org', async (req) => { sent.push({ method: new URL(req.url).pathname.split('/').pop(), body: JSON.parse(await req.text()) }); return Response.json({ ok: true }); });
    const CHAT = 424242001;
    const msg = (text: string, chat = CHAT, type = 'private') => ({ update_id: Math.floor(Math.random() * 2e9), message: { message_id: 10, text, chat: { id: chat, type }, from: { id: chat } } });
    const call = (body: unknown) => tapi(null, 'POST', '/api/integrations/telegram/webhook', body, { headers: { 'x-telegram-bot-api-secret-token': 'test-only-webhook-secret' } });
    const lastText = () => sent.filter((x) => x.method === 'sendMessage' || x.method === 'editMessageText').at(-1)?.body.text as string;
    const tokensOf = (m: any) => (m.body.reply_markup?.inline_keyboard ?? []).flat() as { text: string; callback_data: string }[];

    // unknown chat: one linking-instructions reply, commands refused
    okr(await call(msg('/status')), 200);
    expect(lastText()).toContain('/link');
    for (let i = 0; i < 8; i++) okr(await call(msg('/status')), 200);
    expect(sent.filter((x) => x.method === 'sendMessage').length).toBe(5); // strangers: always answered, at most 5 per minute
    await E.DB.prepare('DELETE FROM telegram_rate').run();

    // the dash issues a user code; /link in a group is refused, in private it binds
    const lc = okr(await tapi(c.s, 'POST', '/api/integrations/telegram/link-code', {}), 201).telegram;
    expect(lc.command).toBe(`/link ${lc.code}`);
    okr(await call(msg(`/link ${lc.code}`, -100777, 'group')), 200);
    expect(lastText()).toMatch(/riêng|private/);
    const lc2 = okr(await tapi(c.s, 'POST', '/api/integrations/telegram/link-code', {}), 201).telegram;
    okr(await call(msg(`/link ${lc2.code}`)), 200);
    const row = await E.DB.prepare('SELECT * FROM telegram_chats WHERE user_id = ?').bind(c.fx.users.owner.id).first<any>();
    expect(row).toMatchObject({ chat_type: 'private', active_org_id: expect.any(String) });
    expect(row.chat_id_enc).not.toContain(String(CHAT));
    const mine = okr(await tapi(c.s, 'GET', '/api/integrations/telegram/chats'), 200).items;
    expect(JSON.stringify(mine)).not.toContain(String(CHAT));
    expect(sent.some((x) => x.body.reply_markup?.keyboard)).toBe(true); // persistent reply keyboard
    await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE chat_ref = ?').bind(c.fx.orgId, row.chat_ref).run();
    // 0014: the interactive bot needs the org's bot key activated (fixture)
    await E.DB.prepare(`INSERT OR REPLACE INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES ('bk_fx_' || ?1, ?1, 'Fixture', 'fixture:' || ?1, 'fixture0', ?2, ?3)`)
      .bind(c.fx.orgId, new Date().toISOString(), new Date().toISOString()).run();

    // /status → overview with severity counts (HTML-escaped)
    await E.DB.prepare(`INSERT INTO findings (id,org_id,project_id,asset_id,source_id,fingerprint,title,rule_id,location,severity,status,first_seen_at,last_seen_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(uid('fnd'), c.fx.orgId, c.fx.projects.p1, c.fx.assets.web, c.fx.sources.manual, uid('fp'), '<script>x</script>', 'r', '/', 'CRITICAL', 'NEW',
      new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()).run();
    okr(await call(msg('/status')), 200);
    const status = sent.filter((x) => x.method === 'sendMessage').at(-1)!;
    expect(status.body.parse_mode).toBe('HTML');
    expect(status.body.text).toMatch(/Nghiêm trọng: 1/);
    // reply-keyboard label opens a screen; settings screen offers notification buttons (owner has integration.manage)
    okr(await call(msg('⚙️ Cài đặt')), 200);
    const settings = sent.filter((x) => x.method === 'sendMessage').at(-1)!;
    const on = tokensOf(settings).find((b) => /Bật thông báo/.test(b.text))!;
    expect(on.callback_data).toMatch(/^t:[a-z0-9]{12}$/);
    const press = (data: string, from = CHAT) => call({ update_id: Math.floor(Math.random() * 2e9), callback_query: { id: uid('cb'), data, from: { id: from }, message: { message_id: 55, chat: { id: CHAT, type: 'private' } } } });
    okr(await press(on.callback_data), 200);
    const ch = await E.DB.prepare(`SELECT * FROM notification_channels WHERE org_id = ? AND json_extract(config, '$.chat_ref') = ?`).bind(c.fx.orgId, row.chat_ref).first<any>();
    expect(ch).toMatchObject({ kind: 'TELEGRAM', status: 'ACTIVE' });
    expect(sent.at(-1).method === 'editMessageText' || sent.some((x) => x.method === 'editMessageText')).toBe(true); // menu edited in place
    // forged / foreign tokens do nothing
    const n = sent.length;
    okr(await press('t:aaaaaaaaaaaa'), 200);
    expect(sent.slice(n).every((x) => x.method === 'answerCallbackQuery')).toBe(true);
    // RBAC re-checked on press: demote to AUDITOR → the threshold button is refused
    const edited = sent.filter((x) => x.method === 'editMessageText' || x.method === 'sendMessage').at(-1)!;
    const thr = tokensOf(edited).find((b) => /Chỉ nghiêm trọng|Critical only/.test(b.text))!;
    await E.DB.prepare('UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?').bind('AUDITOR', c.fx.orgId, c.fx.users.owner.id).run();
    okr(await press(thr.callback_data), 200);
    expect((await E.DB.prepare('SELECT min_severity FROM notification_channels WHERE id = ?').bind(ch.id).first<any>()).min_severity).toBe('HIGH');
    expect(sent.at(-1)).toMatchObject({ method: 'answerCallbackQuery' });
    await E.DB.prepare('UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?').bind('OWNER', c.fx.orgId, c.fx.users.owner.id).run();

    // personal channel receives events the user may see
    await ev(c.fx.orgId, { title: 'Đẩy tới chat cá nhân', severity: 'CRITICAL' });
    await drain();
    expect(sent.some((x) => x.method === 'sendMessage' && x.body.chat_id === String(CHAT) && x.body.text.includes('Đẩy tới chat cá nhân'))).toBe(true);
    // commands are audited as telegram:<user>
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND actor = ?`).bind(c.fx.orgId, `telegram:${c.fx.users.owner.id}`).first<{ n: number }>();
    expect(aud!.n).toBeGreaterThan(0);

    // /unlink → single-use confirmation → binding and personal channels removed
    okr(await call(msg('/unlink')), 200);
    const confirm = tokensOf(sent.filter((x) => x.method === 'sendMessage').at(-1)!).find((b) => /Xác nhận/.test(b.text))!;
    okr(await press(confirm.callback_data), 200);
    expect(await E.DB.prepare('SELECT 1 FROM telegram_chats WHERE chat_ref = ?').bind(row.chat_ref).first()).toBeNull();
    expect(await E.DB.prepare('SELECT 1 FROM notification_channels WHERE id = ?').bind(ch.id).first()).toBeNull();
  });

  it('per-chat rate limit drops floods', async () => {
    ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
    ENV.TELEGRAM_WEBHOOK_SECRET = 'test-only-webhook-secret';
    let sends = 0;
    net.route('https://api.telegram.org', () => { sends++; return Response.json({ ok: true }); });
    const chat = 424242999;
    for (let i = 0; i < 25; i++) {
      await tapi(null, 'POST', '/api/integrations/telegram/webhook', { message: { message_id: i, text: '/help', chat: { id: chat, type: 'private' }, from: { id: chat } } },
        { headers: { 'x-telegram-bot-api-secret-token': 'test-only-webhook-secret' } });
    }
    expect(sends).toBeLessThanOrEqual(20);
    const r = await E.DB.prepare('SELECT count FROM telegram_rate ORDER BY window_start DESC LIMIT 50').all<{ count: number }>();
    expect(r.results.some((x) => x.count >= 25)).toBe(true);
  });
});

void seedAsset;
