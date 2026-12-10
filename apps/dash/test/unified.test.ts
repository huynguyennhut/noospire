// 0014 — unified sign-in (dash ⇄ admin SSO), admin-issued Telegram bot keys, bot news / engines / TOTP-confirmed
// infrastructure changes. LOCAL SYNTHETIC TEST (miniflare D1, FakeNet): Telegram is a FakeNet mock; the bot token,
// webhook secret and passwords are fake test-only strings.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrg, uid, type Fixture } from './helpers';
import { adminApi, adminLogin, createPlatformAdmin, grantPlatformRole } from './helpers-admin';
import { FakeNet } from './helpers-net';
import { E, enrolTotp, okr, tapi, tlogin, totp } from './helpers-platform';
import { purgeEphemeral } from '../worker/lib/telegram/commands/engines';
import { menuCommands } from '../worker/lib/telegram/setup';
import { COMMANDS } from '../worker/lib/telegram/commands';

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
    sent.push({ method, body: JSON.parse(await req.text()) });
    return Response.json({ ok: true, result: { message_id: 4242 } });
  });
});
afterEach(() => { net.restore(); delete ENV.TELEGRAM_BOT_TOKEN; delete ENV.TELEGRAM_WEBHOOK_SECRET; });

const hook = (body: unknown) => tapi(null, 'POST', '/api/integrations/telegram/webhook', body, { headers: { 'x-telegram-bot-api-secret-token': SECRET } });
const say = (chat: number, text: string) => hook({ update_id: Math.floor(Math.random() * 2e9), message: { message_id: 10, text, chat: { id: chat, type: 'private' }, from: { id: chat } } });
const press = (chat: number, data: string) =>
  hook({ update_id: Math.floor(Math.random() * 2e9), callback_query: { id: uid('cb'), data, from: { id: chat }, message: { message_id: 55, chat: { id: chat, type: 'private' } } } });
const texts = () => sent.filter((x) => x.method === 'sendMessage' || x.method === 'editMessageText');
const lastText = () => texts().at(-1)?.body.text as string;
const buttons = () => (texts().at(-1)?.body.reply_markup?.inline_keyboard ?? []).flat() as { text: string; callback_data: string }[];
const btn = (re: RegExp) => { const x = buttons().find((y) => re.test(y.text)); if (!x) throw new Error(`no button ${re}: ${buttons().map((y) => y.text).join(' | ')}`); return x.callback_data; };
let chatSeq = 0;
const newChat = () => 616160000 + Math.floor(Math.random() * 10_000) * 100 + (++chatSeq);

async function linkChat(fx: Fixture, email: string, userId: string): Promise<number> {
  const chat = newChat();
  const s = await tlogin(email);
  const lc = okr(await tapi(s, 'POST', '/api/integrations/telegram/link-code', {}), 201).telegram;
  okr(await say(chat, `/link ${lc.code}`), 200);
  await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE user_id = ?').bind(fx.orgId, userId).run();
  return chat;
}
const codeFrom = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get('code')!;

describe('unified sign-in (one account for dash and admin)', () => {
  it('a platform admin opens the admin plane from the dash with a one-time code; MFA is still required there', async () => {
    const fx = await seedOrg('ssoa');
    await grantPlatformRole(fx.users.owner.id, 'SUPERADMIN');
    const s = await tlogin(fx.users.owner.email);
    const me = okr(await tapi(s, 'GET', '/api/auth/me'));
    expect(me.platform_admin).toMatchObject({ role: 'SUPERADMIN' });
    const h = okr(await tapi(s, 'POST', '/api/auth/sso/admin', {}));
    const code = codeFrom(h.url);
    expect(h.url).toContain('/sso#code=');
    const x = await adminApi(null, 'POST', '/api/auth/sso', { code });
    expect(x.status).toBe(200);
    expect(x.body.admin).toMatchObject({ id: fx.users.owner.id, role: 'SUPERADMIN' });
    expect(x.body.mfa_required || x.body.mfa_enroll_required).toBe(true);
    // single use
    expect((await adminApi(null, 'POST', '/api/auth/sso', { code })).status).toBe(401);
    // a code for the dash plane is not accepted by the admin plane and vice versa
    const h2 = okr(await tapi(s, 'POST', '/api/auth/sso/admin', {}));
    expect((await tapi(null, 'POST', '/api/auth/sso/consume', { code: codeFrom(h2.url) })).status).toBe(401);
    // expired
    const h3 = okr(await tapi(s, 'POST', '/api/auth/sso/admin', {}));
    await E.DB.prepare(`UPDATE sso_handoffs SET expires_at = ? WHERE used_at IS NULL AND user_id = ?`).bind(new Date(Date.now() - 1000).toISOString(), fx.users.owner.id).run();
    expect((await adminApi(null, 'POST', '/api/auth/sso', { code: codeFrom(h3.url) })).status).toBe(401);
  });

  it('non-admins cannot mint admin handoffs; an admin session opens the dash as the same user', async () => {
    const fx = await seedOrg('ssob');
    const s = await tlogin(fx.users.analyst.email);
    expect(okr(await tapi(s, 'GET', '/api/auth/me')).platform_admin).toBeNull();
    expect((await tapi(s, 'POST', '/api/auth/sso/admin', {})).status).toBe(403);

    const adm = await createPlatformAdmin('SUPPORT', 'ssosup');
    const as = await adminLogin(adm.email);
    const h = okr(await adminApi(as, 'POST', '/api/auth/sso/dash', {}));
    const r = await tapi(null, 'POST', '/api/auth/sso/consume', { code: codeFrom(h.url) });
    expect(r.status).toBe(200);
    expect(r.body.user.id).toBe(adm.id);
    expect((await tapi(null, 'POST', '/api/auth/sso/consume', { code: codeFrom(h.url) })).status).toBe(401);
  });
});

describe('Telegram bot access keys', () => {
  it('admin issues a key (shown once); the org activates it; the bot is gated until then; revoke turns it off', async () => {
    const fx = await seedOrg('botk');
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'botsup')).email);
    const support = await adminLogin((await createPlatformAdmin('SUPPORT', 'botsupp')).email);
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);

    okr(await say(chat, '/status'), 200);
    expect(lastText()).toMatch(/chưa được kích hoạt|not activated/);
    okr(await say(chat, '/help'), 200); // free commands still work
    expect(lastText()).not.toMatch(/chưa được kích hoạt/);

    expect((await adminApi(support, 'POST', `/api/admin/bot/orgs/${fx.orgId}/key`, {})).status).toBe(403);
    const issued = okr(await adminApi(sup, 'POST', `/api/admin/bot/orgs/${fx.orgId}/key`, { note: 'pilot' }), 201);
    expect(issued.key).toMatch(/^nbk_[a-z0-9]{8}_[a-z0-9]{40}$/);
    expect(issued.access.state).toBe('ISSUED');
    const view = okr(await adminApi(sup, 'GET', `/api/admin/bot/orgs/${fx.orgId}`));
    expect(JSON.stringify(view)).not.toContain(issued.key);

    const base = `/api/orgs/${fx.orgId}/notifications/bot-access`;
    const owner = await tlogin(fx.users.owner.email);
    const auditor = await tlogin(fx.users.auditor.email);
    expect(okr(await tapi(auditor, 'GET', base)).access.state).toBe('ISSUED');
    expect((await tapi(auditor, 'POST', `${base}/activate`, { key: issued.key })).status).toBe(403);
    const bad = await tapi(owner, 'POST', `${base}/activate`, { key: 'nbk_aaaaaaaa_' + 'b'.repeat(40) });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_bot_key');
    expect(okr(await tapi(owner, 'POST', `${base}/activate`, { key: issued.key })).access.state).toBe('ACTIVE');

    okr(await say(chat, '/status'), 200);
    expect(lastText()).toMatch(/Lỗ hổng đang mở|Open findings/);

    // 0018: several keys per business — a second key does not disturb the first; keys are revoked one by one
    const again = okr(await adminApi(sup, 'POST', `/api/admin/bot/orgs/${fx.orgId}/key`, { label: 'Phòng IT' }), 201);
    expect(again.access.counts).toMatchObject({ total: 2, active: 1, issued: 1 });
    expect(again.access.keys.map((k: any) => k.label)).toContain('Phòng IT');
    okr(await tapi(owner, 'POST', `${base}/activate`, { key: again.key }));
    okr(await adminApi(sup, 'POST', `/api/admin/bot/orgs/${fx.orgId}/keys/${issued.key_id}/revoke`, {}));
    expect((await tapi(owner, 'POST', `${base}/activate`, { key: issued.key })).status).toBe(400); // revoked key
    okr(await say(chat, '/status'), 200);
    expect(lastText()).toMatch(/Lỗ hổng đang mở|Open findings/); // still on through the second key
    okr(await adminApi(sup, 'PATCH', `/api/admin/bot/orgs/${fx.orgId}/keys/${again.key_id}`, { label: 'Phòng An ninh' }));
    const users = okr(await adminApi(sup, 'GET', '/api/admin/bot/users')).items.filter((u: any) => u.org_id === fx.orgId);
    expect(users[0]).toMatchObject({ user_id: fx.users.owner.id, key_label: 'Phòng An ninh' });
    const log = okr(await adminApi(sup, 'GET', `/api/admin/bot/requests?org_id=${fx.orgId}`));
    expect(log.recent.some((x: any) => x.kind === '/status' && x.user_id === fx.users.owner.id && x.key_label === 'Phòng An ninh')).toBe(true);
    expect(log.recent.some((x: any) => x.outcome === 'bot_off')).toBe(true);
    okr(await adminApi(sup, 'POST', `/api/admin/bot/orgs/${fx.orgId}/revoke`, {})); // every key
    okr(await say(chat, '/assets'), 200);
    expect(lastText()).toMatch(/chưa được kích hoạt|not activated/);
    expect((await tapi(owner, 'POST', `${base}/activate`, { key: again.key })).status).toBe(400);
  });

  it('wrong keys are rate limited per org', async () => {
    const fx = await seedOrg('botrl');
    const owner = await tlogin(fx.users.owner.email);
    const base = `/api/orgs/${fx.orgId}/notifications/bot-access/activate`;
    for (let i = 0; i < 5; i++) expect((await tapi(owner, 'POST', base, { key: `nbk_aaaaaaaa_${'c'.repeat(40)}` })).status).toBe(400);
    expect((await tapi(owner, 'POST', base, { key: `nbk_aaaaaaaa_${'c'.repeat(40)}` })).status).toBe(429);
  });
});

describe('Telegram bot — news, engines, infrastructure', () => {
  const activate = (orgId: string) => E.DB.prepare(
    `INSERT OR REPLACE INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES ('bk_fx_' || ?1, ?1, 'Fixture', 'fixture:' || ?1, 'fixture0', ?2, ?3)`,
  ).bind(orgId, new Date().toISOString(), new Date().toISOString()).run();

  it('news and engines screens render; infra is only for platform admins', async () => {
    const fx = await seedOrg('botne');
    await activate(fx.orgId);
    const t = new Date().toISOString();
    await E.DB.prepare(`INSERT OR IGNORE INTO intel_advisories (id, cve, title, summary, vendor, product_name, kev, kev_date_added, kev_ransomware, cvss, sources, aliases, affected, created_at, updated_at)
      VALUES ('CVE-2099-0001','CVE-2099-0001','Synthetic test advisory','Test-only entry.','ExampleVendor','ExampleProduct',1,?,1,9.8,'[]','[]','[]',?,?)`)
      .bind(t.slice(0, 10), t, t).run();
    const chat = await linkChat(fx, fx.users.analyst.email, fx.users.analyst.id);
    okr(await say(chat, '/news'), 200);
    expect(lastText()).toMatch(/Tin bảo mật mới|Security news/);
    expect(lastText()).toContain('CVE-2099-0001');
    okr(await press(chat, btn(/CVE-2099-0001/)), 200);
    expect(lastText()).toMatch(/ransomware/);
    okr(await say(chat, '📰 Tin bảo mật'), 200); // keyboard label
    expect(lastText()).toMatch(/Tin bảo mật mới/);
    okr(await say(chat, '🐞 Lỗ hổng'), 200); // a keyboard from before the icon refresh still works
    expect(lastText()).toMatch(/Lỗ hổng đang mở/);
    okr(await say(chat, '/engines'), 200);
    expect(lastText()).toMatch(/Engine &amp; hạ tầng|Scan engines/);
    expect(buttons().some((x) => /Quản trị hạ tầng/.test(x.text))).toBe(false);
  });

  it('a SUPERADMIN creates a runner from the bot only with a valid TOTP code; the token message self-deletes', async () => {
    const fx = await seedOrg('botinf');
    await activate(fx.orgId);
    await grantPlatformRole(fx.users.owner.id, 'SUPERADMIN');
    const { secret } = await enrolTotp(fx.users.owner.email);
    const chat = await linkChat(fx, fx.users.owner.email, fx.users.owner.id);
    okr(await say(chat, '/engines'), 200);
    okr(await press(chat, btn(/Quản trị hạ tầng/)), 200);
    expect(lastText()).toMatch(/Quản trị hạ tầng engine/);
    const before = (await E.DB.prepare('SELECT COUNT(*) AS n FROM runners').first<{ n: number }>())!.n;
    okr(await press(chat, btn(/Tạo runner mới/)), 200);
    expect(sent.at(-1)!.body.reply_markup?.force_reply).toBe(true);
    okr(await say(chat, '000000'), 200);
    expect(lastText()).toMatch(/Mã không đúng|Wrong/);
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM runners').first<{ n: number }>())!.n).toBe(before);
    // a fresh prompt + a valid code
    okr(await say(chat, '/engines'), 200);
    okr(await press(chat, btn(/Quản trị hạ tầng/)), 200);
    okr(await press(chat, btn(/Tạo runner mới/)), 200);
    okr(await say(chat, await totp(secret, Date.now(), 1)), 200);
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM runners').first<{ n: number }>())!.n).toBe(before + 1);
    const tok = sent.find((x) => x.method === 'sendMessage' && /tg-spoiler/.test(x.body.text ?? ''));
    expect(tok!.body.text).toMatch(/nrn_[a-z0-9]{8}_[a-z0-9]{40}/);
    const pa = await E.DB.prepare(`SELECT meta FROM platform_audit WHERE action = 'runner.create' AND admin_user_id = ? ORDER BY at DESC LIMIT 1`).bind(fx.users.owner.id).first<{ meta: string }>();
    expect(JSON.parse(pa!.meta)).toMatchObject({ via: 'telegram' });
    expect(pa!.meta).not.toMatch(/nrn_[a-z0-9]{8}_[a-z0-9]{40}/);
    // cron deletes the token message once due
    await E.DB.prepare(`UPDATE tg_ephemeral SET delete_at = ? WHERE deleted_at IS NULL`).bind(new Date(Date.now() - 1000).toISOString()).run();
    const n = sent.length;
    const out = await purgeEphemeral(E as never);
    expect(out.deleted).toBeGreaterThanOrEqual(1);
    expect(sent.slice(n).some((x) => x.method === 'deleteMessage' && x.body.message_id === 4242)).toBe(true);
  });

  it('the command menu lists the new commands in both languages', () => {
    const vi = menuCommands('vi').map((c) => c.command);
    expect(vi).toEqual(expect.arrayContaining(['news', 'engines', 'scan', 'findings']));
    expect(menuCommands('en').every((c) => c.description.length > 0 && c.description.length <= 256)).toBe(true);
    const names = new Set(COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
    for (const c of vi) expect(names.has(c), `menu command /${c} is registered`).toBe(true);
  });
});
