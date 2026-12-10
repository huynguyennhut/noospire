// 0015 — scan-all batches, engine selection, org automation (interval auto-scan + security-news check), bot key
// pasted in Telegram, welcome, vulnerability report. LOCAL SYNTHETIC TEST (miniflare D1, FakeNet): Telegram and all
// scanned hosts are FakeNet mocks under example.com; tokens and keys are fake test-only strings.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFinding, seedOrg, uid, type Fixture } from './helpers';
import { adminApi, adminLogin, createPlatformAdmin } from './helpers-admin';
import { FakeNet } from './helpers-net';
import { E, okr, seedAsset, seedVerified, tapi, tlogin } from './helpers-platform';
import { pumpBatches, runAutomationTick, runNewsCheck } from '../worker/lib/automation';

const ENV = env as unknown as Record<string, string | undefined>;
const SECRET = 'test-only-webhook-secret';
let net: FakeNet;
let sent: { method: string; body: any }[];
beforeEach(() => {
  net = new FakeNet().install();
  sent = [];
  ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
  ENV.TELEGRAM_WEBHOOK_SECRET = SECRET;
  net.route('https://api.telegram.org', async (req) => {
    const method = new URL(req.url).pathname.split('/').pop()!;
    const text = await req.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* multipart (sendDocument) */ }
    sent.push({ method, body });
    return Response.json({ ok: true, result: { message_id: 777 } });
  });
});
afterEach(() => { net.restore(); delete ENV.TELEGRAM_BOT_TOKEN; delete ENV.TELEGRAM_WEBHOOK_SECRET; });

const hook = (body: unknown) => tapi(null, 'POST', '/api/integrations/telegram/webhook', body, { headers: { 'x-telegram-bot-api-secret-token': SECRET } });
let mid = 100;
const say = (chat: number, text: string) => hook({ update_id: Math.floor(Math.random() * 2e9), message: { message_id: ++mid, text, chat: { id: chat, type: 'private' }, from: { id: chat } } });
const press = (chat: number, data: string) =>
  hook({ update_id: Math.floor(Math.random() * 2e9), callback_query: { id: uid('cb'), data, from: { id: chat }, message: { message_id: 55, chat: { id: chat, type: 'private' } } } });
const texts = () => sent.filter((x) => x.method === 'sendMessage' || x.method === 'editMessageText');
const lastText = () => texts().at(-1)?.body.text as string;
const buttons = () => (texts().at(-1)?.body.reply_markup?.inline_keyboard ?? []).flat() as { text: string; callback_data: string }[];
const btn = (re: RegExp) => { const x = buttons().find((y) => re.test(y.text)); if (!x) throw new Error(`no button ${re}: ${buttons().map((y) => y.text).join(' | ')}`); return x.callback_data; };
let chatSeq = 0;
const newChat = () => 717170000 + Math.floor(Math.random() * 10_000) * 100 + (++chatSeq);
const activate = (orgId: string) => E.DB.prepare(
  `INSERT OR REPLACE INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES ('bk_fx_' || ?1, ?1, 'Fixture', 'fixture:' || ?1, 'fixture0', ?2, ?3)`,
).bind(orgId, new Date().toISOString(), new Date().toISOString()).run();

async function linkChat(fx: Fixture, email: string, userId: string): Promise<number> {
  const chat = newChat();
  const s = await tlogin(email);
  const lc = okr(await tapi(s, 'POST', '/api/integrations/telegram/link-code', {}), 201).telegram;
  okr(await say(chat, `/link ${lc.code}`), 200);
  await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE user_id = ?').bind(fx.orgId, userId).run();
  return chat;
}
async function scannable(fx: Fixture): Promise<string> {
  const host = `au-${uid('h').slice(-8).toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`;
  const id = await seedAsset(fx, host, { name: `Web ${host}`, scope: 'IN_SCOPE' });
  await seedVerified(fx, id, host);
  net.site(host, { status: 200, body: 'ok' });
  return id;
}
const finishRuns = (orgId: string) => E.DB.prepare(`UPDATE scan_runs SET status = 'SUCCEEDED', finished_at = ? WHERE org_id = ? AND status IN ('QUEUED','RUNNING')`)
  .bind(new Date().toISOString(), orgId).run();

describe('scan-all batches + engine selection', () => {
  it('queues every scannable asset through createRun, two at a time, and finishes', async () => {
    const fx = await seedOrg('bat');
    const ids = [await scannable(fx), await scannable(fx), await scannable(fx)];
    const s = await tlogin(fx.users.analyst.email);
    const b = okr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/scan-batches`, { profile_id: 'QUICK' }), 201).batch;
    expect(b.total).toBeGreaterThanOrEqual(3);
    expect(b.queued).toBe(2); // MAX_ACTIVE_RUNS
    expect((await tapi(s, 'POST', `/api/orgs/${fx.orgId}/scan-batches`, { profile_id: 'QUICK' })).status).toBe(409);
    for (let i = 0; i < 6; i++) { await finishRuns(fx.orgId); await pumpBatches(E as never); }
    const v = okr(await tapi(s, 'GET', `/api/orgs/${fx.orgId}/scan-batches/${b.id}`));
    expect(v.batch.status).toBe('DONE');
    expect(v.batch.items.filter((x: any) => x.run_id).map((x: any) => x.asset_id)).toEqual(expect.arrayContaining(ids));
    const runs = (await E.DB.prepare(`SELECT idempotency_key FROM scan_runs WHERE org_id = ?`).bind(fx.orgId).all<{ idempotency_key: string }>()).results;
    expect(runs.every((r) => r.idempotency_key.startsWith(`batch:${b.id}:`))).toBe(true);
    // an auditor cannot start a batch; STANDARD without consent is refused
    expect((await tapi(await tlogin(fx.users.auditor.email), 'POST', `/api/orgs/${fx.orgId}/scan-batches`, { profile_id: 'QUICK' })).status).toBe(403);
    expect((await tapi(s, 'POST', `/api/orgs/${fx.orgId}/scan-batches`, { profile_id: 'STANDARD' })).body.error.code).toBe('consent_required');
  });

  it('the daily quota stops a batch and reports the rest as skipped', async () => {
    const fx = await seedOrg('batq');
    await E.DB.prepare(`UPDATE organizations SET limits = '{"max_scans_per_day":1}' WHERE id = ?`).bind(fx.orgId).run();
    await scannable(fx); await scannable(fx);
    const s = await tlogin(fx.users.owner.email);
    const b = okr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/scan-batches`, { profile_id: 'QUICK' }), 201).batch;
    await finishRuns(fx.orgId); await pumpBatches(E as never);
    const v = okr(await tapi(s, 'GET', `/api/orgs/${fx.orgId}/scan-batches/${b.id}`));
    expect(v.batch.status).toBe('STOPPED');
    expect(v.batch.stop_reason).toBe('quota_scans');
    expect(v.results.refused.quota_scans).toBeGreaterThanOrEqual(1);
  });

  it('a scan can be narrowed to selected engines of its profile, never widened', async () => {
    const fx = await seedOrg('eng');
    const a = await scannable(fx);
    const s = await tlogin(fx.users.analyst.email);
    const r = okr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/scans`, { asset_id: a, profile_id: 'QUICK', engines: ['http_config'] }), 201).run;
    const jobs = (await E.DB.prepare('SELECT engine_id FROM scan_jobs WHERE run_id = ?').bind(r.id).all<{ engine_id: string }>()).results.map((x) => x.engine_id);
    expect(jobs).toEqual(['http_config']);
    await finishRuns(fx.orgId);
    const bad = await tapi(s, 'POST', `/api/orgs/${fx.orgId}/scans`, { asset_id: a, profile_id: 'QUICK', engines: ['zap_baseline'] });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('no_engines');
  });
});

describe('org automation', () => {
  it('auto-scan every 6 h starts a SCHEDULE batch when due and moves the next slot', async () => {
    const fx = await seedOrg('auto');
    await scannable(fx);
    const owner = await tlogin(fx.users.owner.email);
    expect((await tapi(await tlogin(fx.users.auditor.email), 'PUT', `/api/orgs/${fx.orgId}/automation`, { scan_enabled: true })).status).toBe(403);
    expect((await tapi(owner, 'PUT', `/api/orgs/${fx.orgId}/automation`, { scan_enabled: true, interval_hours: 5 })).status).toBe(422);
    expect((await tapi(owner, 'PUT', `/api/orgs/${fx.orgId}/automation`, { scan_enabled: true, interval_hours: 6, profile_id: 'STANDARD' })).body.error.code).toBe('consent_required');
    const a = okr(await tapi(owner, 'PUT', `/api/orgs/${fx.orgId}/automation`, { scan_enabled: true, interval_hours: 6, profile_id: 'QUICK' })).automation;
    expect(a.scan_enabled).toBe(true);
    expect(Date.parse(a.next_scan_at) - Date.now()).toBeLessThan(5 * 60_000);
    await E.DB.prepare('UPDATE org_automation SET next_scan_at = ? WHERE org_id = ?').bind(new Date(Date.now() - 1000).toISOString(), fx.orgId).run();
    const out = await runAutomationTick(E as never);
    expect(out.started).toBeGreaterThanOrEqual(1);
    const g = okr(await tapi(owner, 'GET', `/api/orgs/${fx.orgId}/automation`));
    expect(g.last_batch.source).toBe('SCHEDULE');
    expect(Date.parse(g.automation.next_scan_at) - Date.now()).toBeGreaterThan(5.5 * 3600_000);
    expect((await E.DB.prepare(`SELECT trigger FROM scan_runs WHERE org_id = ? LIMIT 1`).bind(fx.orgId).first<{ trigger: string }>())!.trigger).toBe('SCHEDULE');
  });

  it('the news check sends new KEV advisories to linked bot chats once, only while the bot is active', async () => {
    const fx = await seedOrg('news');
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    okr(await tapi(await tlogin(fx.users.owner.email), 'PUT', `/api/orgs/${fx.orgId}/automation`, { news_enabled: true }));
    const cve = `CVE-2099-${String(Math.floor(Math.random() * 9000) + 1000)}`;
    const t = new Date(Date.now() + 1000).toISOString();
    await E.DB.prepare(`INSERT INTO intel_advisories (id, cve, sources, title, affected, kev, kev_date_added, cvss, created_at, updated_at) VALUES (?,?,'["KEV"]','Synthetic test advisory','[]',1,?,9.8,?,?)`)
      .bind(cve, cve, t.slice(0, 10), t, t).run();
    let n = sent.length;
    await runNewsCheck(E as never, new Date('2099-01-01T01:30:00Z'));
    expect(sent.slice(n).some((x) => x.method === 'sendMessage')).toBe(false); // bot not activated → nothing
    await E.DB.prepare('UPDATE org_automation SET news_last_at = ? WHERE org_id = ?').bind(new Date(Date.now() - 60_000).toISOString(), fx.orgId).run();
    await activate(fx.orgId);
    n = sent.length;
    await runNewsCheck(E as never, new Date('2099-01-01T05:00:00Z')); // noon in Viet Nam: general news waits for 08:00
    expect(sent.slice(n).some((x) => x.method === 'sendMessage')).toBe(false);
    await runNewsCheck(E as never, new Date('2099-01-01T01:30:00Z'));
    const msg = sent.slice(n).find((x) => x.method === 'sendMessage');
    expect(msg?.body.text).toContain(cve);
    expect(String(msg?.body.chat_id)).toBe(String(chat));
    n = sent.length;
    await runNewsCheck(E as never, new Date('2099-01-01T01:30:00Z'));
    expect(sent.slice(n).some((x) => x.method === 'sendMessage' && String(x.body.text).includes(cve))).toBe(false);
  });
});

describe('Telegram bot — 0015', () => {
  it('/start shows the welcome; a pasted key is deleted and activates the bot; wrong keys are refused', async () => {
    const fx = await seedOrg('tgk');
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    okr(await say(chat, '/start'), 200);
    expect(texts().some((x) => /Empire Team × NoosForge Lab/.test(x.body.text))).toBe(true);
    expect(lastText()).toMatch(/chưa được kích hoạt/);
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'tgksup')).email);
    const { key } = okr(await adminApi(sup, 'POST', `/api/admin/bot/orgs/${fx.orgId}/key`, {}), 201);
    okr(await say(chat, `nbk_aaaaaaaa_${'d'.repeat(40)}`), 200);
    expect(sent.some((x) => x.method === 'deleteMessage')).toBe(true);
    expect(lastText()).toMatch(/không đúng/);
    const n = sent.length;
    okr(await say(chat, key), 200);
    expect(sent.slice(n).some((x) => x.method === 'deleteMessage' && x.body.message_id === mid)).toBe(true);
    expect(texts().some((x) => /Đã kích hoạt bot/.test(x.body.text))).toBe(true);
    expect((await E.DB.prepare(`SELECT actor FROM audit_log WHERE org_id = ? AND action = 'bot.activate'`).bind(fx.orgId).first<{ actor: string }>())!.actor).toBe(`telegram:${fx.users.owner.id}`);
    // an analyst cannot activate (integration.manage)
    expect(texts().every((x) => !String(x.body.text).includes(key))).toBe(true);
  });

  it('scan all from the bot, auto-scan settings and a vulnerability report', async () => {
    const fx = await seedOrg('tgs');
    await activate(fx.orgId);
    await scannable(fx); await scannable(fx);
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    okr(await say(chat, '/scan'), 200);
    okr(await press(chat, btn(/Quét tất cả/)), 200);
    okr(await press(chat, btn(/Kiểm tra nhanh/)), 200);
    expect(lastText()).toMatch(/Xác nhận quét tất cả/);
    okr(await press(chat, btn(/Chọn engine/)), 200);
    okr(await press(chat, btn(/HTTP|http/)), 200);
    okr(await press(chat, btn(/Xong/)), 200);
    expect(lastText()).toMatch(/http_config/);
    okr(await press(chat, btn(/^✅ Quét tất cả/)), 200);
    expect(sent.some((x) => x.method === 'answerCallbackQuery' && /Đang xử lý/.test(x.body.text ?? ''))).toBe(true);
    expect(lastText()).toMatch(/quét tất cả/i);
    const jobs = (await E.DB.prepare('SELECT DISTINCT engine_id FROM scan_jobs WHERE org_id = ?').bind(fx.orgId).all<{ engine_id: string }>()).results.map((x) => x.engine_id);
    expect(jobs).toEqual(['http_config']);
    // finishing the batch edits the same Telegram message with the result
    for (let i = 0; i < 4; i++) { await finishRuns(fx.orgId); await pumpBatches(E as never); }
    expect(texts().some((x) => /Hoàn tất quét tất cả/.test(x.body.text))).toBe(true);

    // …and then becomes one report for the whole batch
    const reports = (await E.DB.prepare('SELECT message_id, request FROM telegram_report_jobs WHERE org_id = ?').bind(fx.orgId).all<{ message_id: number; request: string }>()).results;
    expect(reports).toHaveLength(1);
    expect(reports[0].message_id).toBe(55);
    expect(JSON.parse(reports[0].request)).toEqual({ kind: 'TECHNICAL', filters: {} });
    await E.DB.prepare('DELETE FROM telegram_report_jobs WHERE org_id = ?').bind(fx.orgId).run();

    okr(await say(chat, '/auto'), 200);
    okr(await press(chat, btn(/^6h$/)), 200);
    expect(lastText()).toMatch(/mỗi 6 giờ/);
    okr(await press(chat, btn(/Bật tin tự động/)), 200);
    expect((await E.DB.prepare('SELECT scan_enabled, interval_hours, news_enabled FROM org_automation WHERE org_id = ?').bind(fx.orgId).first())).toMatchObject({ scan_enabled: 1, interval_hours: 6, news_enabled: 1 });

    const f = await seedFinding(fx, { severity: 'MEDIUM', title: 'Synthetic missing header' });
    const pdf = await tapi(await tlogin(fx.users.analyst.email), 'GET', `/api/orgs/${fx.orgId}/findings/${f}/bug-report`);
    expect(pdf.status).toBe(200);
    expect(pdf.text.startsWith('%PDF')).toBe(true);
    const md = await tapi(await tlogin(fx.users.analyst.email), 'GET', `/api/orgs/${fx.orgId}/findings/${f}/bug-report?format=md`);
    expect(md.text).toMatch(/## Steps to Reproduce/);
    expect(md.text).toMatch(/CVSS not scored/);
    okr(await say(chat, `/finding ${f}`), 200);
    okr(await press(chat, btn(/^📄 Bug report/)), 200);
    expect(sent.some((x) => x.method === 'editMessageMedia')).toBe(true); // the progress message becomes the file
    const other = await seedOrg('tgs2');
    const f2 = await seedFinding(other, {});
    expect((await tapi(await tlogin(fx.users.analyst.email), 'GET', `/api/orgs/${fx.orgId}/findings/${f2}/bug-report`)).status).toBe(404);
  });
});

describe('Telegram webhook de-duplication (0016)', () => {
  it('a re-delivered update_id is acknowledged but processed once', async () => {
    const fx = await seedOrg('dup');
    await activate(fx.orgId);
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    const upd = { update_id: 1_900_000_000 + Math.floor(Math.random() * 1e8), message: { message_id: 9, text: '/status', chat: { id: chat, type: 'private' }, from: { id: chat } } };
    okr(await hook(upd), 200);
    const n = texts().length;
    const again = okr(await hook(upd), 200);
    expect(again.duplicate).toBe(true);
    expect(texts().length).toBe(n);
  });
});

describe('Telegram webhook retry of an unfinished update (0018)', () => {
  it('an update whose first attempt never finished is processed again after 95 s', async () => {
    const fx = await seedOrg('dup2');
    await activate(fx.orgId);
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    const id = 1_800_000_000 + Math.floor(Math.random() * 1e8);
    // simulate a first attempt that died 2 minutes ago (no ms recorded)
    await E.DB.prepare('INSERT INTO tg_updates (update_id, received_at) VALUES (?, ?)').bind(id, new Date(Date.now() - 120_000).toISOString()).run();
    const n = texts().length;
    okr(await hook({ update_id: id, message: { message_id: 9, text: '/status', chat: { id: chat, type: 'private' }, from: { id: chat } } }), 200);
    expect(texts().length).toBeGreaterThan(n);
    // a fresh unfinished attempt (still running) is not duplicated
    const id2 = id + 1;
    await E.DB.prepare('INSERT INTO tg_updates (update_id, received_at) VALUES (?, ?)').bind(id2, new Date().toISOString()).run();
    expect(okr(await hook({ update_id: id2, message: { message_id: 10, text: '/status', chat: { id: chat, type: 'private' }, from: { id: chat } } }), 200).duplicate).toBe(true);
  });
});
