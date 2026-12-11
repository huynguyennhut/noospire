// LOCAL SYNTHETIC: the pinned status card, nightly deep scan, third-party hosts and proposed checks. Mocked Telegram, no production traffic.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFinding, seedOrg, uid } from './helpers';
import { E, seedAsset, seedVerified } from './helpers-platform';
import { FakeNet } from './helpers-net';
import type { Env } from '../worker/lib/types';
import { bindUserChat, memberContext } from '../worker/lib/telegram/link';
import { INFRA_BAD_TICKS, statusCardsTick } from '../worker/lib/telegram/status-card';
import { decideProposal, deepTargets, pumpBatches, runAutomationTick, runNewsCheck, saveDeepScan, scannableAssets } from '../worker/lib/automation';
import { CONSENT_TEXT_VERSION, createRun } from '../worker/lib/orchestrator';
import { processReportJobs } from '../worker/lib/telegram/report-jobs';

const runtime = env as unknown as Env;
const consent = { accepted: true, text_version: CONSENT_TEXT_VERSION };
let net: FakeNet;
let sent: { method: string; body: any }[];
let failEdit = false;
beforeEach(() => {
  sent = []; failEdit = false;
  runtime.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
  net = new FakeNet().install();
  net.route('https://api.telegram.org', async (req) => {
    const method = new URL(req.url).pathname.split('/').pop()!;
    const raw = await req.text();
    let body: any = raw; try { body = JSON.parse(raw); } catch { /* multipart */ }
    sent.push({ method, body });
    if (failEdit && method === 'editMessageText') return Response.json({ ok: false, description: 'Bad Request: message to edit not found' }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: 901 } });
  });
});
afterEach(() => { net.restore(); delete runtime.TELEGRAM_BOT_TOKEN; });

async function setup(label: string) {
  const fx = await seedOrg(label);
  await E.DB.prepare(`INSERT INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES (?,?,'Fixture',?,'fixture0',?,?)`)
    .bind(uid('bk'), fx.orgId, uid('hash'), new Date().toISOString(), new Date().toISOString()).run();
  const chat = String(720000000 + Math.floor(Math.random() * 10000000));
  await bindUserChat(runtime, { chatId: chat, chatType: 'private', userId: fx.users.owner.id, orgId: fx.orgId, via: 'code' });
  const mc = (await memberContext(E.DB, fx.users.owner.id, fx.orgId))!;
  const host = `${uid('h').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-10)}.example.com`;
  const asset = await seedAsset(fx, host, { scope: 'IN_SCOPE' });
  await seedVerified(fx, asset, host);
  const to = (m: string) => sent.filter((x) => x.method === m && String(x.body.chat_id) === chat);
  return { fx, chat, mc, asset, host, to };
}
const runner = async (at: string) => { await E.DB.prepare(`DELETE FROM runners`).run(); await E.DB.prepare(`INSERT INTO runners (id, name, token_hash, token_prefix, last_heartbeat_at, created_at) VALUES (?, 'r', ?, 'x', ?, ?)`).bind(uid('rnr'), uid('th'), at, at).run(); };

describe('status card', () => {
  it('is sent once and not pinned while idle, then edited silently; a deleted card is replaced', async () => {
    const { to } = await setup('card');
    await runner(new Date().toISOString());
    await statusCardsTick(runtime, new Date(), { always: true });
    expect(to('sendMessage')).toHaveLength(1);
    expect(to('sendMessage')[0].body.text).toContain('NoosPire đang chạy');
    expect(to('pinChatMessage')).toHaveLength(0);
    for (let i = 0; i < 5; i++) await statusCardsTick(runtime, new Date(), { always: true });
    expect(to('sendMessage')).toHaveLength(1);
    expect(to('editMessageText')).toHaveLength(5);
    failEdit = true;
    await statusCardsTick(runtime, new Date(), { always: true });
    expect(to('sendMessage')).toHaveLength(2);
  });

  it('announces a new serious finding once, and nothing for old or minor ones', async () => {
    const { fx, to } = await setup('alert');
    await runner(new Date().toISOString());
    const old = await seedFinding(fx, { severity: 'HIGH', title: 'Old one' });
    await E.DB.prepare('UPDATE findings SET created_at = ? WHERE id = ?').bind('2020-01-01T00:00:00.000Z', old).run();
    await statusCardsTick(runtime, new Date(Date.now() - 60_000), { always: true });
    const n = to('sendMessage').length;
    await seedFinding(fx, { severity: 'MEDIUM', title: 'Minor one' });
    await seedFinding(fx, { severity: 'CRITICAL', title: 'Synthetic serious one' });
    await statusCardsTick(runtime, new Date(), { always: true });
    await statusCardsTick(runtime, new Date(), { always: true });
    const msgs = to('sendMessage').slice(n).map((x) => x.body.text as string);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('Synthetic serious one');
    expect(msgs[0]).not.toMatch(/Minor one|Old one/);
  });

  it('is pinned while a scan runs with its ETA; the end unpins it and is announced once with the total time', async () => {
    const { fx, mc, to } = await setup('pin');
    await runner(new Date().toISOString());
    await statusCardsTick(runtime, new Date(), { always: true });
    const n = to('sendMessage').length;
    await E.DB.prepare(`INSERT INTO scan_batches (id, org_id, created_by, source, profile_id, pending, items, total, status, created_at, updated_at) VALUES (?,?,?, 'MANUAL','ADVANCED','[]','[]',1,'RUNNING',?,?)`)
      .bind('bat_pin', fx.orgId, mc.user.id, new Date(Date.now() - 125 * 60_000).toISOString(), new Date().toISOString()).run();
    await statusCardsTick(runtime, new Date(), { always: true }); await statusCardsTick(runtime, new Date(), { always: true });
    expect(to('pinChatMessage')).toHaveLength(1);
    expect(to('editMessageText').at(-1)!.body.text).toContain('Đã chạy 2 giờ 5 phút');
    expect(to('unpinChatMessage')).toHaveLength(0);
    await E.DB.prepare(`UPDATE scan_batches SET status = 'DONE', finished_at = ? WHERE id = 'bat_pin'`).bind(new Date().toISOString()).run();
    await statusCardsTick(runtime, new Date(), { always: true }); await statusCardsTick(runtime, new Date(), { always: true });
    expect(to('unpinChatMessage')).toHaveLength(1);
    const msgs = to('sendMessage').slice(n).map((x) => x.body.text as string);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('Đã quét xong');
    expect(msgs[0]).toContain('2 giờ 5 phút');
  });

  it('reports a scanner outage once, after it has lasted', async () => {
    const { to } = await setup('infra');
    await runner(new Date().toISOString());
    await statusCardsTick(runtime, new Date(), { always: true });
    await runner(new Date(Date.now() - 3600_000).toISOString());
    for (let i = 0; i < INFRA_BAD_TICKS + 5; i++) await statusCardsTick(runtime, new Date(), { always: true });
    expect(to('sendMessage').filter((x) => /Máy quét mất kết nối/.test(x.body.text))).toHaveLength(1);
    expect(to('editMessageText').at(-1)!.body.text).toContain('mất kết nối');
  });
});

describe('nightly deep scan', () => {
  it('needs consent, runs when due with the consenting member, and ends with one report', async () => {
    const { fx, mc, chat } = await setup('deep');
    await expect(saveDeepScan(runtime, mc.org, mc.user, { enabled: true })).rejects.toMatchObject({ code: 'consent_required' });
    const v = await saveDeepScan(runtime, mc.org, mc.user, { enabled: true, hour: 1, consent });
    expect(v.deep_enabled).toBe(true);
    expect(new Date(v.deep_next_at!).getUTCHours()).toBe(18); // 01:xx in Viet Nam
    await E.DB.prepare('UPDATE org_automation SET deep_next_at = ? WHERE org_id = ?').bind(new Date(Date.now() - 1000).toISOString(), fx.orgId).run();
    await runAutomationTick(runtime);
    const run = await E.DB.prepare('SELECT profile_id, trigger, requested_by, consent FROM scan_runs WHERE org_id = ?').bind(fx.orgId).first<Record<string, string>>();
    expect(run).toMatchObject({ profile_id: 'ADVANCED', trigger: 'SCHEDULE', requested_by: mc.user.id });
    const a = await E.DB.prepare('SELECT deep_next_at, deep_last_status FROM org_automation WHERE org_id = ?').bind(fx.orgId).first<{ deep_next_at: string; deep_last_status: string }>();
    expect(a!.deep_last_status).toBe('STARTED');
    expect(Date.parse(a!.deep_next_at)).toBeGreaterThan(Date.now());
    for (let i = 0; i < 4; i++) { await E.DB.prepare(`UPDATE scan_runs SET status = 'SUCCEEDED', finished_at = ? WHERE org_id = ?`).bind(new Date().toISOString(), fx.orgId).run(); await pumpBatches(runtime); }
    const jobs = (await E.DB.prepare('SELECT id FROM telegram_report_jobs WHERE org_id = ?').bind(fx.orgId).all<{ id: string }>()).results;
    expect(jobs).toHaveLength(1);
    await processReportJobs(runtime, { jobId: jobs[0].id });
    expect(await E.DB.prepare('SELECT status FROM telegram_report_jobs WHERE id = ?').bind(jobs[0].id).first('status')).toBe('SENT');
    expect(sent.filter((x) => x.method === 'sendDocument')).toHaveLength(1);
    expect(sent.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === chat)).toHaveLength(0);
  });

  it('never actively scans a host run by a third party, and scans each host once', async () => {
    const { fx, mc, asset, host } = await setup('third');
    const web = await seedAsset(fx, `https://${host}`, { scope: 'IN_SCOPE', type: 'WEB' } as never);
    await seedVerified(fx, web, host);
    const cdn = await seedAsset(fx, `cdn-${host}`, { scope: 'IN_SCOPE' });
    await seedVerified(fx, cdn, `cdn-${host}`);
    await E.DB.prepare(`UPDATE assets SET tags = '["third-party"]' WHERE id = ?`).bind(cdn).run();
    const t = deepTargets(await scannableAssets(E.DB, mc.org)).map((x) => x.id);
    expect(t).not.toContain(cdn);
    expect(t.filter((x) => x === web || x === asset)).toHaveLength(1);
    await expect(createRun(runtime, mc.org, mc.user, { asset_id: cdn, profile_id: 'ADVANCED', consent }, uid('k'))).rejects.toMatchObject({ code: 'third_party' });
    net.a(`cdn-${host}`);
    expect((await createRun(runtime, mc.org, mc.user, { asset_id: cdn, profile_id: 'QUICK' }, uid('k'))).run.profile_id).toBe('QUICK');
  });
});

describe('proposed checks', () => {
  it('a new vulnerability that concerns the org is proposed and runs only after approval', async () => {
    const { fx, mc, asset } = await setup('prop');
    const cve = `CVE-2099-${1000 + Math.floor(Math.random() * 8999)}`;
    const t = new Date().toISOString();
    await E.DB.prepare(`INSERT INTO org_automation (org_id, news_enabled, news_last_at, updated_at) VALUES (?, 1, '2020-01-01T00:00:00.000Z', ?)`).bind(fx.orgId, t).run();
    await E.DB.prepare(`INSERT INTO intel_advisories (id, cve, sources, title, affected, kev, created_at, updated_at) VALUES (?,?,'["KEV"]','Synthetic advisory','[]',0,?,?)`).bind(cve, cve, t, t).run();
    await E.DB.prepare(`INSERT INTO intel_matches (id, org_id, project_id, asset_id, advisory_id, product, match_type, confidence, first_seen_at, last_seen_at) VALUES (?,?,?,?,?, 'nginx', 'PRODUCT', 'LOW', ?, ?)`)
      .bind(uid('im'), fx.orgId, fx.projects.p1, asset, cve, t, t).run();
    await runNewsCheck(runtime, new Date());
    const p = await E.DB.prepare('SELECT id, status, assets FROM engine_proposals WHERE org_id = ?').bind(fx.orgId).first<{ id: string; status: string; assets: string }>();
    expect(p).toMatchObject({ status: 'PROPOSED', assets: JSON.stringify([asset]) });
    expect(await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ?').bind(fx.orgId).first('n')).toBe(0);
    const r = await decideProposal(runtime, mc.org, mc.user, p!.id, true);
    expect(r.batch_id).toBeTruthy();
    await expect(decideProposal(runtime, mc.org, mc.user, p!.id, true)).rejects.toMatchObject({ code: 'not_found' });
  });
});
