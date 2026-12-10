// 0017 — platform settings (AI key, mail), manual ownership-verification requests, bot broadcast + request log,
// admin overview operations strip. LOCAL SYNTHETIC TEST: Telegram, Anthropic and Resend are FakeNet mocks; every key
// below is a fake test-only string. Platform settings are global, so this file clears them when it finishes.
import { env } from 'cloudflare:test';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrg, uid } from './helpers';
import { adminApi, adminLogin, createPlatformAdmin, grantPlatformRole } from './helpers-admin';
import { FakeNet } from './helpers-net';
import { E, okr, seedAsset, tapi, tlogin } from './helpers-platform';
import { invalidatePlatformSettings } from '../worker/lib/platform-settings';

const ENV = env as unknown as Record<string, string | undefined>;
const SECRET = 'test-only-webhook-secret';
const FAKE_AI_KEY = 'sk-ant-test-only-' + 'x'.repeat(24) + 'ABCD';
let net: FakeNet;
let sent: { method: string; body: any }[];
let resend: any[];
beforeEach(() => {
  net = new FakeNet().install();
  sent = []; resend = [];
  ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
  ENV.TELEGRAM_WEBHOOK_SECRET = SECRET;
  net.route('https://api.telegram.org', async (req) => {
    const method = new URL(req.url).pathname.split('/').pop()!;
    let body: any = await req.text(); try { body = JSON.parse(body); } catch { /* multipart */ }
    sent.push({ method, body });
    return Response.json({ ok: true, result: { message_id: 778 } });
  });
  net.route('https://api.resend.com', async (req) => { resend.push(JSON.parse(await req.text())); return Response.json({ id: 're_test_1' }); });
  net.route('https://api.anthropic.com', async (req) => (req.headers.get('x-api-key') === FAKE_AI_KEY
    ? Response.json({ data: [{ id: 'claude-opus-5-5' }] }) : Response.json({ error: { type: 'authentication_error' } }, { status: 401 })));
});
afterEach(() => { net.restore(); delete ENV.TELEGRAM_BOT_TOKEN; delete ENV.TELEGRAM_WEBHOOK_SECRET; invalidatePlatformSettings(); });
afterAll(async () => { await E.DB.prepare('DELETE FROM platform_settings').run(); invalidatePlatformSettings(); });

const hook = (body: unknown) => tapi(null, 'POST', '/api/integrations/telegram/webhook', body, { headers: { 'x-telegram-bot-api-secret-token': SECRET } });
const newChat = () => 818180000 + Math.floor(Math.random() * 90_000);
async function linkChat(email: string, userId: string, orgId: string): Promise<number> {
  const chat = newChat();
  const lc = okr(await tapi(await tlogin(email), 'POST', '/api/integrations/telegram/link-code', {}), 201).telegram;
  okr(await hook({ update_id: Math.floor(Math.random() * 2e9), message: { message_id: 1, text: `/link ${lc.code}`, chat: { id: chat, type: 'private' }, from: { id: chat } } }), 200);
  await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE user_id = ?').bind(orgId, userId).run();
  return chat;
}
const activate = (orgId: string) => E.DB.prepare(`INSERT OR REPLACE INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES ('bk_fx_' || ?1, ?1, 'Fixture', 'fixture:' || ?1, 'fixture0', ?2, ?3)`)
  .bind(orgId, new Date().toISOString(), new Date().toISOString()).run();

describe('platform settings (SUPERADMIN)', () => {
  it('stores the AI key encrypted and write-only; tenants use it; SUPPORT cannot read settings', async () => {
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'pset')).email);
    const support = await adminLogin((await createPlatformAdmin('SUPPORT', 'psup')).email);
    expect((await adminApi(support, 'GET', '/api/admin/platform/settings')).status).toBe(403);
    expect((await adminApi(sup, 'PUT', '/api/admin/platform/settings', { ai_api_key: FAKE_AI_KEY })).status).toBe(422); // reason required
    const v = okr(await adminApi(sup, 'PUT', '/api/admin/platform/settings', { ai_api_key: FAKE_AI_KEY, reason: 'Synthetic test key rotation' }));
    expect(v.ai.api_key).toMatchObject({ set: true, source: 'STORED', hint: 'ABCD', readable: true });
    expect(JSON.stringify(v)).not.toContain(FAKE_AI_KEY);
    const row = await E.DB.prepare(`SELECT ciphertext FROM platform_settings WHERE key = 'ai_api_key'`).first<{ ciphertext: string }>();
    expect(row!.ciphertext).not.toContain('sk-ant');
    const test = okr(await adminApi(sup, 'POST', '/api/admin/platform/settings/ai-test', {}));
    expect(test).toMatchObject({ ok: true, provider: 'anthropic' });
    // a tenant without its own key now sees AI configured through the platform key
    const fx = await seedOrg('psai');
    invalidatePlatformSettings();
    const st = okr(await tapi(await tlogin(fx.users.owner.email), 'GET', `/api/orgs/${fx.orgId}/ai/status`));
    expect(st.configured).toBe(true);
    const audit = await E.DB.prepare(`SELECT meta FROM platform_audit WHERE action = 'platform.settings_set' ORDER BY at DESC LIMIT 1`).first<{ meta: string }>();
    expect(audit!.meta).toContain('ai_api_key:set');
    expect(audit!.meta).not.toContain(FAKE_AI_KEY);
    okr(await adminApi(sup, 'PUT', '/api/admin/platform/settings', { ai_api_key: null, reason: 'Synthetic test cleanup' }));
  });

  it('mail provider switch to Resend: test mail is delivered; a failed outbox row can be sent again', async () => {
    const a = await createPlatformAdmin('SUPERADMIN', 'pmail');
    const sup = await adminLogin(a.email);
    const failedId = uid('mail');
    await E.DB.prepare(`INSERT INTO mail_outbox (id, to_email, template, subject, body_text, status, error, created_at) VALUES (?, 'someone@example.com', 'password_changed', 's', 'b', 'FAILED', 'x', ?)`)
      .bind(failedId, new Date().toISOString()).run();
    okr(await adminApi(sup, 'PUT', '/api/admin/platform/settings', { mail_provider: 'resend', mail_from: 'NoosPire <no-reply@example.com>', resend_api_key: 're_test_only_key_1234', reason: 'Synthetic mail setup' }));
    const t = okr(await adminApi(sup, 'POST', '/api/admin/platform/mail/test', {}));
    expect(t.status).toBe('SENT');
    expect(resend.at(-1)).toMatchObject({ from: 'NoosPire <no-reply@example.com>', to: [a.email] });
    const r = okr(await adminApi(sup, 'POST', `/api/admin/mail-outbox/${failedId}/resend`, {}));
    expect(r.status).toBe('SENT');
    okr(await adminApi(sup, 'PUT', '/api/admin/platform/settings', { mail_provider: null, mail_from: null, resend_api_key: null, reason: 'Synthetic test cleanup' }));
  });
});

describe('manual ownership verification', () => {
  it('tenant requests → superadmin notified → approve records an attestation and verifies the asset', async () => {
    const fx = await seedOrg('manv');
    await E.DB.prepare(`UPDATE organizations SET status = 'ACTIVE' WHERE id = ?`).bind(fx.orgId).run();
    const host = `mv-${uid('h').slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`;
    const asset = await seedAsset(fx, host, { name: 'Manual web', scope: 'IN_SCOPE' });
    // the org owner is also a SUPERADMIN with a linked Telegram chat (unified account)
    await grantPlatformRole(fx.users.owner.id, 'SUPERADMIN');
    const chat = await linkChat(fx.users.owner.email, fx.users.owner.id, fx.orgId);
    const analyst = await tlogin(fx.users.analyst.email);
    expect((await tapi(await tlogin(fx.users.auditor.email), 'POST', `/api/orgs/${fx.orgId}/ownership/manual-requests`, { asset_id: asset, reference: 'Contract 1' })).status).toBe(403);
    const n = sent.length;
    const req = okr(await tapi(analyst, 'POST', `/api/orgs/${fx.orgId}/ownership/manual-requests`, { asset_id: asset, reference: 'Synthetic contract no. 42', note: 'test' }), 201);
    expect(req.request.status).toBe('PENDING');
    expect(req.notified.mail).toBeGreaterThanOrEqual(1);
    const tg = sent.slice(n).find((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(chat));
    expect(tg?.body.text).toContain(host);
    expect((await tapi(analyst, 'POST', `/api/orgs/${fx.orgId}/ownership/manual-requests`, { asset_id: asset, reference: 'again' })).status).toBe(409);
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'manvsup')).email);
    const list = okr(await adminApi(sup, 'GET', '/api/admin/platform/ownership-requests?status=PENDING'));
    expect(list.items.some((x: any) => x.id === req.request.id)).toBe(true);
    const ok = okr(await adminApi(sup, 'POST', `/api/admin/platform/ownership-requests/${req.request.id}/approve`, { reason: 'Synthetic contract reviewed' }));
    expect(ok.attestation.method).toBe('ADMIN_ATTESTATION');
    const a = await E.DB.prepare('SELECT verification_status FROM assets WHERE id = ?').bind(asset).first<{ verification_status: string }>();
    expect(a!.verification_status).toBe('VERIFIED');
    expect((await adminApi(sup, 'POST', `/api/admin/platform/ownership-requests/${req.request.id}/reject`, { reason: 'too late now' })).status).toBe(409);
    const mine = okr(await tapi(analyst, 'GET', `/api/orgs/${fx.orgId}/ownership/manual-requests`));
    expect(mine.items[0]).toMatchObject({ status: 'APPROVED' });
    const mail = await E.DB.prepare(`SELECT COUNT(*) AS n FROM mail_outbox WHERE template = 'ownership_decision' AND to_email = ?`).bind(fx.users.analyst.email).first<{ n: number }>();
    expect(mail!.n).toBe(1);
  });

  it('reject and cancel', async () => {
    const fx = await seedOrg('manr');
    const a1 = await seedAsset(fx, `mr1-${uid('h').slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`, { scope: 'IN_SCOPE' });
    const a2 = await seedAsset(fx, `mr2-${uid('h').slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}.example.com`, { scope: 'IN_SCOPE' });
    const owner = await tlogin(fx.users.owner.email);
    const r1 = okr(await tapi(owner, 'POST', `/api/orgs/${fx.orgId}/ownership/manual-requests`, { asset_id: a1, reference: 'Registrar letter' }), 201).request;
    const r2 = okr(await tapi(owner, 'POST', `/api/orgs/${fx.orgId}/ownership/manual-requests`, { asset_id: a2, reference: 'Registrar letter' }), 201).request;
    okr(await tapi(owner, 'POST', `/api/orgs/${fx.orgId}/ownership/manual-requests/${r2.id}/cancel`, {}));
    const support = await adminLogin((await createPlatformAdmin('SUPPORT', 'manrs')).email);
    expect((await adminApi(support, 'POST', `/api/admin/platform/ownership-requests/${r1.id}/reject`, { reason: 'No evidence' })).status).toBe(403);
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'manrsup')).email);
    okr(await adminApi(sup, 'POST', `/api/admin/platform/ownership-requests/${r1.id}/reject`, { reason: 'No evidence attached' }));
    const items = okr(await tapi(owner, 'GET', `/api/orgs/${fx.orgId}/ownership/manual-requests`)).items;
    expect(Object.fromEntries(items.map((x: any) => [x.id, x.status]))).toMatchObject({ [r1.id]: 'REJECTED', [r2.id]: 'CANCELLED' });
    expect((await E.DB.prepare('SELECT verification_status FROM assets WHERE id = ?').bind(a1).first<{ verification_status: string }>())!.verification_status).not.toBe('VERIFIED');
  });
});

describe('bot operations', () => {
  it('request log records kind + duration; broadcast reaches linked chats of the org and is rate limited', async () => {
    const fx = await seedOrg('bops');
    await E.DB.prepare(`UPDATE organizations SET status = 'ACTIVE' WHERE id = ?`).bind(fx.orgId).run();
    await activate(fx.orgId);
    const chat = await linkChat(fx.users.owner.email, fx.users.owner.id, fx.orgId);
    const uidv = 1_700_000_000 + Math.floor(Math.random() * 1e8);
    okr(await hook({ update_id: uidv, message: { message_id: 3, text: '/status', chat: { id: chat, type: 'private' }, from: { id: chat } } }), 200);
    const row = await E.DB.prepare('SELECT kind, ms, ok FROM tg_updates WHERE update_id = ?').bind(uidv).first<{ kind: string; ms: number; ok: number }>();
    expect(row).toMatchObject({ kind: '/status', ok: 1 });
    expect(row!.ms).toBeGreaterThanOrEqual(0);
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'bops')).email);
    const reqs = okr(await adminApi(sup, 'GET', '/api/admin/bot/requests'));
    expect(reqs.total).toBeGreaterThanOrEqual(1);
    expect(reqs.kinds.some((k: any) => k.kind === '/status')).toBe(true);
    expect(JSON.stringify(reqs)).not.toContain(String(chat));
    await E.DB.prepare('DELETE FROM bot_broadcasts').run();
    const n = sent.length;
    const b = okr(await adminApi(sup, 'POST', '/api/admin/bot/broadcast', { target: fx.orgId, text: 'Bảo trì hệ thống lúc 22:00 <b>test</b>', reason: 'Synthetic maintenance notice' }), 201);
    expect(b).toMatchObject({ orgs: 1, sent: 1 });
    const msg = sent.slice(n).find((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(chat));
    expect(msg?.body.text).toContain('&lt;b&gt;test&lt;/b&gt;'); // escaped, not HTML
    for (let i = 0; i < 2; i++) okr(await adminApi(sup, 'POST', '/api/admin/bot/broadcast', { target: fx.orgId, text: `notice ${i}`, reason: 'Synthetic notice' }), 201);
    expect((await adminApi(sup, 'POST', '/api/admin/bot/broadcast', { target: fx.orgId, text: 'one too many', reason: 'Synthetic notice' })).status).toBe(429);
    const support = await adminLogin((await createPlatformAdmin('SUPPORT', 'bopss')).email);
    expect((await adminApi(support, 'POST', '/api/admin/bot/broadcast', { target: 'ALL', text: 'x y z', reason: 'nope nope' })).status).toBe(403);
    const ov = okr(await adminApi(sup, 'GET', '/api/admin/overview'));
    expect(ov.ops.bot.n).toBeGreaterThanOrEqual(1);
    expect(typeof ov.ops.ownership_requests_pending).toBe('number');
  });
});
