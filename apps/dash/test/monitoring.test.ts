// S5 — scheduled monitors, CT discovery, change detection → events → deliveries. LOCAL SYNTHETIC TEST:
// customer sites, DNS, crt.sh and the webhook receiver are FakeNet mocks on RFC 2606 names; egress is blocked.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCron, seedOrg, type Fixture, type Session } from './helpers';
import { FakeNet, type Canned } from './helpers-net';
import { E, expectErr, okr, seedAsset, seedVerified, tapi, tlogin } from './helpers-platform';
import { nextRunAt, runMonitorTick } from '../worker/lib/monitors';
import { dispatchNotifications } from '../worker/lib/notify';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

interface Ctx { fx: Fixture; s: Session; base: string }
async function setup(label: string): Promise<Ctx> {
  const fx = await seedOrg(label);
  return { fx, s: await tlogin(fx.users.owner.email), base: `/api/orgs/${fx.orgId}` };
}
async function verifiedWeb(fx: Fixture, host: string, scope = 'IN_SCOPE') {
  const domain = host.split('.').slice(-2).join('.');
  const d = await seedAsset(fx, domain);
  await seedVerified(fx, d, domain);
  const web = await seedAsset(fx, `https://${host}`, { type: 'WEB', scope, verification: 'INHERITED' });
  return { d, web };
}
const WEAK: Canned = { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 'sid=synthetic; Path=/' }, body: '<html><head></head><body>ok</body></html>' };
const HARDENED: Canned = {
  status: 200, body: '<html><head></head><body>ok</body></html>',
  headers: {
    'content-type': 'text/html', 'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=()', 'set-cookie': 'sid=synthetic; Path=/; Secure; HttpOnly; SameSite=Lax',
  },
};
let page: Canned = WEAK;
function serve(host: string) {
  net.route(`https://${host}`, () => new Response(page.body, { status: page.status, headers: page.headers }));
  net.route(`http://${host}`, () => new Response(null, { status: 301, headers: { location: `https://${host}/` } }));
}
const makeDue = (id: string) => E.DB.prepare('UPDATE monitors SET next_run_at = ? WHERE id = ?').bind(new Date(Date.now() - 60_000).toISOString(), id).run();
const events = async (orgId: string, kind: string) =>
  (await E.DB.prepare('SELECT * FROM notification_events WHERE org_id = ? AND kind = ? ORDER BY created_at').bind(orgId, kind).all<Record<string, any>>()).results;
async function driveRun(c: Ctx, runId: string) {
  for (let i = 0; i < 6; i++) {
    const r = await E.DB.prepare('SELECT status FROM scan_runs WHERE id = ?').bind(runId).first<{ status: string }>();
    if (['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED'].includes(r!.status)) return r!.status;
    await runCron(new Date(Date.now() + i * 1000));
  }
  return (await E.DB.prepare('SELECT status FROM scan_runs WHERE id = ?').bind(runId).first<{ status: string }>())!.status;
}
async function drain() {
  for (let i = 0; i < 30; i++) if (!(await dispatchNotifications(E as any, new Date(), 20_000)).events) break;
}

describe('S5 monitors — gates, RBAC, isolation, schedule', () => {
  it('cannot be created on unverified / out-of-scope assets; L1 needs consent; analyst lacks monitor.manage; other org gets 404', async () => {
    const c = await setup('mona');
    const host = 'www.example.com';
    const { web } = await verifiedWeb(c.fx, host);
    const unverified = await seedAsset(c.fx, 'https://plain.example.org', { type: 'WEB' });
    const pending = await seedAsset(c.fx, 'https://new.example.com', { type: 'WEB', verification: 'INHERITED', scope: 'PENDING_APPROVAL' });
    expectErr(await tapi(c.s, 'POST', `${c.base}/monitors`, { asset_id: unverified }), 409, 'ownership_required');
    expectErr(await tapi(c.s, 'POST', `${c.base}/monitors`, { asset_id: pending }), 409, 'scope_required');
    expectErr(await tapi(c.s, 'POST', `${c.base}/monitors`, { asset_id: web, profile_id: 'STANDARD' }), 422, 'consent_required');
    const an = await tlogin(c.fx.users.analyst.email);
    expectErr(await tapi(an, 'POST', `${c.base}/monitors`, { asset_id: web }), 403);
    const m = okr(await tapi(c.s, 'POST', `${c.base}/monitors`, { asset_id: web, cadence: 'DAILY', hour: 2 }), 201).monitor;
    expect(m).toMatchObject({ profile_id: 'QUICK', timezone: 'Asia/Ho_Chi_Minh', enabled: true });
    // 02:00 Asia/Ho_Chi_Minh = 19:00 UTC, plus 0–9 min jitter
    const next = new Date(m.next_run_at);
    expect(next.getUTCHours()).toBe(19);
    expect(next.getUTCMinutes()).toBeLessThan(10);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expectErr(await tapi(c.s, 'POST', `${c.base}/monitors`, { asset_id: web }), 409);
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'monitor.create'`).bind(c.fx.orgId).first<{ n: number }>();
    expect(aud!.n).toBe(1);

    const b = await setup('monb');
    expect(okr(await tapi(b.s, 'GET', `${b.base}/monitors`), 200).items.find((x: any) => x.id === m.id)).toBeUndefined();
    expectErr(await tapi(b.s, 'PATCH', `${b.base}/monitors/${m.id}`, { enabled: false }), 404);
    expectErr(await tapi(b.s, 'DELETE', `${b.base}/monitors/${m.id}`), 404);
    expectErr(await tapi(b.s, 'POST', `${b.base}/monitors`, { asset_id: web }), 404);
    // weekly schedule lands on the chosen weekday
    const w = nextRunAt({ id: 'mon_x', cadence: 'WEEKLY', hour: 9, weekday: 3, timezone: 'Asia/Ho_Chi_Minh' }, new Date('2026-12-08T00:00:00Z'));
    expect(new Date(new Date(w).getTime() + 7 * 3600_000).getUTCDay()).toBe(3);
  });

  it('a due monitor whose asset lost ownership or scope does not run (blocked + monitor.blocked event)', async () => {
    const c = await setup('monblk');
    const { web } = await verifiedWeb(c.fx, 'www.example.com');
    const m = okr(await tapi(c.s, 'POST', `${c.base}/monitors`, { asset_id: web }), 201).monitor;
    await E.DB.prepare(`UPDATE assets SET verification_status = 'UNVERIFIED' WHERE id = ?`).bind(web).run();
    await makeDue(m.id);
    await runMonitorTick(E as any, new Date());
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE asset_id = ?').bind(web).first<{ n: number }>())!.n).toBe(0);
    let row = await E.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(m.id).first<any>();
    expect(row).toMatchObject({ last_status: 'BLOCKED', last_error: 'ownership_required' });
    expect(new Date(row.next_run_at).getTime()).toBeGreaterThan(Date.now());
    expect((await events(c.fx.orgId, 'monitor.blocked')).length).toBe(1);
    await E.DB.prepare(`UPDATE assets SET verification_status = 'INHERITED', scope_status = 'OUT_OF_SCOPE' WHERE id = ?`).bind(web).run();
    await makeDue(m.id);
    await runMonitorTick(E as any, new Date());
    row = await E.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(m.id).first<any>();
    expect(row.last_error).toBe('scope_required');
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE asset_id = ?').bind(web).first<{ n: number }>())!.n).toBe(0);
    // the same slot is never started twice by overlapping ticks
    await E.DB.prepare(`UPDATE assets SET scope_status = 'IN_SCOPE' WHERE id = ?`).bind(web).run();
    await makeDue(m.id);
    serve('www.example.com');
    await Promise.all([runMonitorTick(E as any, new Date()), runMonitorTick(E as any, new Date())]);
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE asset_id = ?').bind(web).first<{ n: number }>())!.n).toBe(1);
  });
});

describe('S5 end to end — QUICK monitor → finding.new → fix → finding.resolved → deliveries', () => {
  it('emits change events from consecutive runs and delivers them to a webhook', async () => {
    const c = await setup('mone2e');
    const host = 'www.example.com';
    const { web } = await verifiedWeb(c.fx, host);
    page = WEAK;
    serve(host);
    const got: any[] = [];
    net.route('https://hooks.example.net/soc', async (req) => { got.push(JSON.parse(await req.text())); return new Response('ok'); });
    okr(await tapi(c.s, 'POST', `${c.base}/notifications/channels`, { kind: 'WEBHOOK', name: 'SOC', url: 'https://hooks.example.net/soc',
      secret: 'test-only-hmac-secret-0123456789', min_severity: 'INFO', kinds: ['finding.new', 'finding.resolved', 'finding.regressed', 'header.regressed', 'scan.failed'] }), 201);
    const m = okr(await tapi(c.s, 'POST', `${c.base}/monitors`, { asset_id: web }), 201).monitor;

    await makeDue(m.id);
    await runMonitorTick(E as any, new Date());
    const run1 = await E.DB.prepare('SELECT * FROM scan_runs WHERE asset_id = ? ORDER BY created_at DESC').bind(web).first<any>();
    expect(run1).toMatchObject({ trigger: 'SCHEDULE', profile_id: 'QUICK', requested_by: c.fx.users.owner.id });
    expect(['SUCCEEDED', 'PARTIAL']).toContain(await driveRun(c, run1.id));
    const fresh = await events(c.fx.orgId, 'finding.new');
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.map((e) => JSON.parse(e.data).rule_id)).toEqual(expect.arrayContaining(['hsts_missing', 'csp_missing']));
    expect(fresh.every((e) => e.asset_id === web)).toBe(true);
    expect((await events(c.fx.orgId, 'header.regressed')).length).toBe(0); // first run is a baseline, not a regression
    expect((await E.DB.prepare('SELECT last_status, last_run_id FROM monitors WHERE id = ?').bind(m.id).first<any>()).last_run_id).toBe(run1.id);
    await drain();
    expect(got.filter((g) => g.kind === 'finding.new').length).toBe(fresh.length);

    // customer fixes the headers → next scheduled run verifies the fix
    page = HARDENED;
    await makeDue(m.id);
    await runMonitorTick(E as any, new Date(Date.now() + 1000));
    const run2 = await E.DB.prepare('SELECT * FROM scan_runs WHERE asset_id = ? AND id <> ? ORDER BY created_at DESC').bind(web, run1.id).first<any>();
    expect(run2).toBeTruthy();
    expect(['SUCCEEDED', 'PARTIAL']).toContain(await driveRun(c, run2.id));
    const resolved = await events(c.fx.orgId, 'finding.resolved');
    expect(resolved.map((e) => JSON.parse(e.data).rule_id)).toEqual(expect.arrayContaining(['hsts_missing', 'csp_missing']));
    expect(resolved.every((e) => JSON.parse(e.data).verification === 'VERIFIED_FIXED')).toBe(true);
    await drain();
    expect(got.filter((g) => g.kind === 'finding.resolved').length).toBe(resolved.length);
    // no duplicate finding.new for findings seen again
    expect((await events(c.fx.orgId, 'finding.new')).length).toBe(fresh.length);

    // headers removed again → regression (reopened) + header.regressed, announced once
    page = WEAK;
    await makeDue(m.id);
    await runMonitorTick(E as any, new Date(Date.now() + 2000));
    const run3 = await E.DB.prepare('SELECT * FROM scan_runs WHERE asset_id = ? ORDER BY created_at DESC').bind(web).first<any>();
    await driveRun(c, run3.id);
    const reg = await events(c.fx.orgId, 'finding.regressed');
    expect(reg.map((e) => JSON.parse(e.data).rule_id)).toEqual(expect.arrayContaining(['hsts_missing']));
    expect((await events(c.fx.orgId, 'header.regressed')).length).toBeGreaterThan(0);
    await makeDue(m.id);
    await runMonitorTick(E as any, new Date(Date.now() + 3000));
    const run4 = await E.DB.prepare('SELECT * FROM scan_runs WHERE asset_id = ? ORDER BY created_at DESC').bind(web).first<any>();
    await driveRun(c, run4.id);
    expect((await events(c.fx.orgId, 'finding.regressed')).length).toBe(reg.length);
    await drain();
    expect(got.some((g) => g.kind === 'finding.regressed')).toBe(true);
    expect(net.unexpected.filter((u) => !/example\.com/.test(u))).toEqual([]);

    // trend: open findings by severity per day
    const tr = okr(await tapi(c.s, 'GET', `${c.base}/monitors/trend?days=7`), 200);
    expect(tr.timezone).toBe('Asia/Ho_Chi_Minh');
    expect(tr.days).toHaveLength(7);
    const today = tr.days.at(-1);
    expect(Object.values(today.open).reduce((a: number, b: any) => a + b, 0)).toBeGreaterThan(0);
    expect(today.runs.total).toBeGreaterThanOrEqual(4);
  });
});

describe('S5 scheduled CT discovery', () => {
  it('weekly CT monitor per verified DOMAIN: new names → PENDING_APPROVAL assets + asset.discovered; cert.expiring from crt.sh not_after', async () => {
    const c = await setup('monct');
    const d = await seedAsset(c.fx, 'example.org');
    await seedVerified(c.fx, d, 'example.org');
    const web = await seedAsset(c.fx, 'https://shop.example.org', { type: 'WEB', verification: 'INHERITED' });
    void web;
    await runMonitorTick(E as any, new Date());
    const m = await E.DB.prepare(`SELECT * FROM monitors WHERE asset_id = ? AND kind = 'CT_DISCOVERY'`).bind(d).first<any>();
    expect(m).toMatchObject({ cadence: 'WEEKLY', enabled: 1, created_by: null });
    const soon = new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 19);
    net.crtsh = () => Response.json([
      { name_value: 'api.example.org\nadmin.example.org', common_name: 'api.example.org', not_after: '2027-06-01T00:00:00' },
      { name_value: 'shop.example.org', common_name: 'shop.example.org', not_after: soon },
      { name_value: '*.other.example.net', common_name: 'other.example.net', not_after: '2027-06-01T00:00:00' },
    ]);
    await makeDue(m.id);
    await runMonitorTick(E as any, new Date());
    const subs = (await E.DB.prepare(`SELECT identifier, scope_status, discovered_by FROM assets WHERE org_id = ? AND type = 'SUBDOMAIN' ORDER BY identifier`).bind(c.fx.orgId).all<any>()).results;
    expect(subs).toEqual([
      { identifier: 'admin.example.org', scope_status: 'PENDING_APPROVAL', discovered_by: 'ct_discovery' },
      { identifier: 'api.example.org', scope_status: 'PENDING_APPROVAL', discovered_by: 'ct_discovery' },
    ]);
    const disc = await events(c.fx.orgId, 'asset.discovered');
    expect(disc.map((e) => JSON.parse(e.data).hostname).sort()).toEqual(['admin.example.org', 'api.example.org']);
    const cert = await events(c.fx.orgId, 'cert.expiring');
    expect(cert).toHaveLength(1);
    expect(cert[0]).toMatchObject({ severity: 'HIGH' });
    expect(JSON.parse(cert[0].data).hostname).toBe('shop.example.org');
    // second run: nothing new, no duplicate events; names are never auto-approved
    await makeDue(m.id);
    await runMonitorTick(E as any, new Date());
    expect((await events(c.fx.orgId, 'asset.discovered')).length).toBe(2);
    expect((await events(c.fx.orgId, 'cert.expiring')).length).toBe(1);
    // the members' scope queue shows them
    const pend = okr(await tapi(c.s, 'GET', `${c.base}/scope/pending`), 200);
    expect(JSON.stringify(pend)).toContain('api.example.org');
  });
});
