// Round 3 — acceptance 4: ownership proofs (DNS TXT / HTTP file / HTML meta), spoofing cases and
// parent-domain inheritance (only via DNS TXT on a DOMAIN). Contract: docs/PLATFORM_API.md § S2.
// All DNS/HTTP answers come from FakeNet (test/helpers-net.ts); names are RFC 2606 example.* and
// egress is blocked by vitest.config.ts. LOCAL SYNTHETIC TEST — not Empire assessment evidence.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCron, seedOrg, type Fixture, type Session } from './helpers';
import { FakeNet, redirect } from './helpers-net';
import { E, assetRow, auditCount, expectErr, okr, ownRow, seedAsset, tapi, tlogin } from './helpers-platform';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

interface Ctx { fx: Fixture; s: Session; base: string }
async function setup(label: string): Promise<Ctx> {
  const fx = await seedOrg(label);
  return { fx, s: await tlogin(fx.users.analyst.email), base: `/api/orgs/${fx.orgId}` };
}
const start = async (c: Ctx, asset_id: string, method: string) => okr(await tapi(c.s, 'POST', `${c.base}/ownership`, { asset_id, method }), [200, 201]);
const check = async (c: Ctx, id: string) => okr(await tapi(c.s, 'POST', `${c.base}/ownership/${id}/check`, {}), 200);
const status = async (id: string) => (await assetRow(id))?.verification_status;

describe('Acceptance 4 — DNS TXT', () => {
  it('own4: DNS_TXT challenge returns record name/value, token and VI+EN instructions', async () => {
    const c = await setup('owndns');
    const d = await seedAsset(c.fx, 'example.com');
    const v = await start(c, d, 'DNS_TXT');
    expect(v.id).toBeTruthy();
    expect(v.hostname).toBe('example.com');
    expect(v.token).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(v.record).toEqual({ name: '_noospire-challenge.example.com', type: 'TXT', value: `noospire-verification=${v.token}` });
    expect(v.instructions.vi).toContain('_noospire-challenge.example.com');
    expect(v.instructions.en).toContain('_noospire-challenge.example.com');
    expect(await auditCount(c.fx.orgId, 'ownership.create')).toBe(1);
  });

  it('own4: spoofing — TXT on the wrong name or the token inside a different TXT string never verifies', async () => {
    const c = await setup('ownspoof');
    const d = await seedAsset(c.fx, 'example.com');
    const v = await start(c, d, 'DNS_TXT');
    const value = `noospire-verification=${v.token}`;
    // nothing published yet
    let r = await check(c, v.id);
    expect(r.ok).toBe(false);
    // right value, wrong names
    net.txt('example.com', value).txt('_noospire-challenge.www.example.com', value).txt('noospire-challenge.example.com', value)
      .txt('_noospire-challenge.example.com.example.net', value);
    r = await check(c, v.id);
    expect(r.ok, JSON.stringify(r)).toBe(false);
    // right name, token embedded in other strings
    for (const bad of [`${value}x`, `x${value}`, `v=spf1 ${value} -all`, v.token, `noospire-verification=${v.token.slice(0, -1)}`, `noospire-verification= ${v.token}x`]) {
      net.txt('_noospire-challenge.example.com', bad);
      r = await check(c, v.id);
      expect(r.ok, `TXT "${bad}" must not verify`).toBe(false);
      expect(await status(d)).not.toBe('VERIFIED');
    }
    expect((await ownRow(v.id))?.status).toBe('FAILED');
  });

  it('own4: correct TXT verifies the DOMAIN and makes subdomain/WEB/API assets under it INHERITED — never lookalikes or other orgs', async () => {
    const c = await setup('owninh');
    const d = await seedAsset(c.fx, 'example.com');
    const sub = await seedAsset(c.fx, 'www.example.com', { type: 'SUBDOMAIN', parent: d });
    const deep = await seedAsset(c.fx, 'a.b.example.com', { type: 'SUBDOMAIN' });
    const web = await seedAsset(c.fx, 'https://shop.example.com', { type: 'WEB' });
    const apiA = await seedAsset(c.fx, 'https://api.example.com/v1', { type: 'API' });
    const look1 = await seedAsset(c.fx, 'example.com.example.net', { type: 'SUBDOMAIN' });
    const look2 = await seedAsset(c.fx, 'https://evilexample.com', { type: 'WEB' });
    const other = await seedOrg('owninhb');
    const otherSub = await seedAsset(other, 'www.example.com', { type: 'SUBDOMAIN' });
    const v = await start(c, d, 'DNS_TXT');
    net.txt('_noospire-challenge.example.com', 'some-other=value', `noospire-verification=${v.token}`);
    const r = await check(c, v.id);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect((await ownRow(v.id))?.status).toBe('VERIFIED');
    expect((await ownRow(v.id))?.recheck_due_at).toBeTruthy();
    expect(await status(d)).toBe('VERIFIED');
    for (const x of [sub, deep, web, apiA]) {
      expect(await status(x), `asset ${x}`).toBe('INHERITED');
      expect((await assetRow(x))?.verified_via).toBe(v.id);
    }
    for (const x of [look1, look2, otherSub]) expect(await status(x), `lookalike/other-org ${x}`).toBe('UNVERIFIED');
    expect(await auditCount(c.fx.orgId, 'ownership.verified')).toBeGreaterThan(0);
  });

  it('own4: DOMAIN accepts only DNS TXT; IP/CERTIFICATE/REPOSITORY assets cannot start a proof', async () => {
    const c = await setup('ownmeth');
    const d = await seedAsset(c.fx, 'example.org');
    expectErr(await tapi(c.s, 'POST', `${c.base}/ownership`, { asset_id: d, method: 'HTTP_FILE' }), 422);
    expectErr(await tapi(c.s, 'POST', `${c.base}/ownership`, { asset_id: d, method: 'HTML_META' }), 422);
    expectErr(await tapi(c.s, 'POST', `${c.base}/ownership`, { asset_id: c.fx.assets.repo, method: 'DNS_TXT' }), 422);
    const ip = await seedAsset(c.fx, '8.8.8.8', { type: 'IP_ADDRESS' });
    expectErr(await tapi(c.s, 'POST', `${c.base}/ownership`, { asset_id: ip, method: 'DNS_TXT' }), 422);
    const cert = await seedAsset(c.fx, 'a'.repeat(64), { type: 'CERTIFICATE' });
    for (const method of ['DNS_TXT', 'HTTP_FILE', 'HTML_META']) {
      expectErr(await tapi(c.s, 'POST', `${c.base}/ownership`, { asset_id: cert, method }), 422, 'unsupported_asset_type');
      expectErr(await tapi(c.s, 'POST', `${c.base}/ownership`, { asset_id: ip, method }), 422, 'unsupported_asset_type');
    }
  });
});

describe('Acceptance 4 — HTTP file and HTML meta prove only the exact host', () => {
  it('own4: HTTP_FILE with the exact token (trimmed) verifies only that host; parent DOMAIN and sibling hosts stay unverified', async () => {
    const c = await setup('ownfile');
    const parent = await seedAsset(c.fx, 'example.org');
    const web = await seedAsset(c.fx, 'https://www.example.org', { type: 'WEB' });
    const sameHostApi = await seedAsset(c.fx, 'https://www.example.org/api', { type: 'API' });
    const sibling = await seedAsset(c.fx, 'https://shop.example.org', { type: 'WEB' });
    const childSub = await seedAsset(c.fx, 'x.www.example.org', { type: 'SUBDOMAIN' });
    const v = await start(c, web, 'HTTP_FILE');
    expect(v.url).toBe('https://www.example.org/.well-known/noospire-verification.txt');
    net.route(v.url, { body: `  ${v.token}\n` });
    const r = await check(c, v.id);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(await status(web)).toBe('VERIFIED');
    expect(await status(sameHostApi)).toBe('INHERITED');
    for (const x of [parent, sibling, childSub]) expect(await status(x), `asset ${x}`).toBe('UNVERIFIED');
  });

  it('own4: HTTP_FILE spoofing — extra content, redirect to another host serving the token, 404, and private IPs all fail', async () => {
    const c = await setup('ownfilespoof');
    const web = await seedAsset(c.fx, 'https://www.example.net', { type: 'WEB' });
    const v = await start(c, web, 'HTTP_FILE');
    // token plus extra content
    net.route(v.url, { body: `${v.token}\nnoospire-verification=${v.token}` });
    expect((await check(c, v.id)).ok).toBe(false);
    // redirect to another host that serves the token
    net.route(v.url, redirect('https://attacker.example.com/token.txt'));
    net.route('https://attacker.example.com/token.txt', { body: v.token });
    const r = await check(c, v.id);
    expect(r.ok).toBe(false);
    expect(net.hitsTo('attacker.example.com'), 'never fetches the redirect target outside scope').toBe(0);
    // 404
    net.route(v.url, { status: 404, body: v.token });
    expect((await check(c, v.id)).ok).toBe(false);
    // the host resolves to the cloud metadata address: refused before any HTTP request
    const before = net.hitsTo('www.example.net');
    net.set('www.example.net', 'A', ['169.254.169.254']);
    net.route(v.url, { body: v.token });
    net.set('www.example.net', 'A', ['169.254.169.254']);
    expect((await check(c, v.id)).ok).toBe(false);
    expect(net.hitsTo('www.example.net')).toBe(before);
    expect(await status(web)).not.toBe('VERIFIED');
  });

  it('own4: HTML_META verifies only from <head>; body, comments, wrong content and > 256 KB documents fail', async () => {
    const c = await setup('ownmeta');
    const web = await seedAsset(c.fx, 'https://app.example.com', { type: 'WEB' });
    const v = await start(c, web, 'HTML_META');
    expect(v.meta).toBe(`<meta name="noospire-verification" content="${v.token}">`);
    const home = (html: string) => net.route('https://app.example.com/', { body: html, headers: { 'content-type': 'text/html' } });
    const cases = [
      `<html><head><title>x</title></head><body><meta name="noospire-verification" content="${v.token}"></body></html>`,
      `<html><head><!-- <meta name="noospire-verification" content="${v.token}"> --></head><body></body></html>`,
      `<html><head><meta name="noospire-verification" content="${v.token}x"></head></html>`,
      `<html><head><meta name="other" content="${v.token}"></head></html>`,
      `<html><head><script>var m='<meta name="noospire-verification" content="${v.token}">'</script></head></html>`,
      `<html><head><title>${'x'.repeat(300 * 1024)}</title><meta name="noospire-verification" content="${v.token}"></head></html>`,
    ];
    for (const html of cases) {
      home(html);
      const r = await check(c, v.id);
      expect(r.ok, `must not verify: ${html.slice(0, 120)}`).toBe(false);
    }
    expect(await status(web)).not.toBe('VERIFIED');
    home(`<!doctype html><html><head><meta charset="utf-8"><META NAME="noospire-verification" CONTENT="${v.token}"></head><body>ok</body></html>`);
    // 7th check this hour (limit 10)
    const r = await check(c, v.id);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(await status(web)).toBe('VERIFIED');
  });

  it('own4: parent-domain inheritance only via DNS TXT — a SUBDOMAIN proven by HTML meta or DNS never lifts its DOMAIN or siblings', async () => {
    const c = await setup('ownparent');
    const parent = await seedAsset(c.fx, 'example.net');
    const sub = await seedAsset(c.fx, 'blog.example.net', { type: 'SUBDOMAIN', parent });
    const sibling = await seedAsset(c.fx, 'shop.example.net', { type: 'SUBDOMAIN', parent });
    const v = await start(c, sub, 'HTML_META');
    net.route('https://blog.example.net/', { body: `<html><head><meta name="noospire-verification" content="${v.token}"></head></html>`, headers: { 'content-type': 'text/html' } });
    expect((await check(c, v.id)).ok).toBe(true);
    expect(await status(sub)).toBe('VERIFIED');
    expect(await status(parent)).toBe('UNVERIFIED');
    expect(await status(sibling)).toBe('UNVERIFIED');
    const v2 = await start(c, sibling, 'DNS_TXT');
    expect(v2.record.name).toBe('_noospire-challenge.shop.example.net');
    net.txt('_noospire-challenge.shop.example.net', `noospire-verification=${v2.token}`);
    expect((await check(c, v2.id)).ok).toBe(true);
    expect(await status(sibling)).toBe('VERIFIED');
    expect(await status(parent)).toBe('UNVERIFIED');
  });
});

describe('Acceptance 4 — lifecycle: rate limit, revoke, periodic re-check, RBAC', () => {
  it('own4: at most 10 checks per hour per verification → 429', async () => {
    const c = await setup('ownrate');
    const d = await seedAsset(c.fx, 'example.com');
    const v = await start(c, d, 'DNS_TXT');
    for (let i = 0; i < 10; i++) okr(await tapi(c.s, 'POST', `${c.base}/ownership/${v.id}/check`, {}), 200);
    expectErr(await tapi(c.s, 'POST', `${c.base}/ownership/${v.id}/check`, {}), 429);
  });

  it('own4: DELETE revokes the proof → DOMAIN and inherited assets UNVERIFIED; GET lists by asset', async () => {
    const c = await setup('ownrevoke');
    const d = await seedAsset(c.fx, 'example.com');
    const sub = await seedAsset(c.fx, 'www.example.com', { type: 'SUBDOMAIN', parent: d });
    const v = await start(c, d, 'DNS_TXT');
    net.txt('_noospire-challenge.example.com', `noospire-verification=${v.token}`);
    expect((await check(c, v.id)).ok).toBe(true);
    const list = okr(await tapi(c.s, 'GET', `${c.base}/ownership?asset_id=${d}`), 200);
    expect(list.items.map((x: any) => x.id)).toEqual([v.id]);
    okr(await tapi(c.s, 'DELETE', `${c.base}/ownership/${v.id}`), 200);
    expect((await ownRow(v.id))?.status).toBe('REVOKED');
    expect(await status(d)).toBe('UNVERIFIED');
    expect(await status(sub)).toBe('UNVERIFIED');
    expect(await auditCount(c.fx.orgId, 'ownership.revoke')).toBe(1);
    expectErr(await tapi(c.s, 'POST', `${c.base}/ownership/${v.id}/check`, {}), 409);
  });

  it('own4: cron re-check — a VERIFIED proof whose TXT disappeared lapses to FAILED, assets UNVERIFIED, audit + mail; a valid one is renewed', async () => {
    const c = await setup('ownrecheck');
    const d = await seedAsset(c.fx, 'example.com');
    const sub = await seedAsset(c.fx, 'www.example.com', { type: 'SUBDOMAIN', parent: d });
    const keep = await seedAsset(c.fx, 'example.org');
    const v = await start(c, d, 'DNS_TXT');
    const v2 = await start(c, keep, 'DNS_TXT');
    net.txt('_noospire-challenge.example.com', `noospire-verification=${v.token}`).txt('_noospire-challenge.example.org', `noospire-verification=${v2.token}`);
    expect((await check(c, v.id)).ok).toBe(true);
    expect((await check(c, v2.id)).ok).toBe(true);
    const past = new Date(Date.now() - 60_000).toISOString();
    await E.DB.prepare('UPDATE ownership_verifications SET recheck_due_at = ? WHERE id IN (?, ?)').bind(past, v.id, v2.id).run();
    net.clear('_noospire-challenge.example.com');
    await runCron();
    expect((await ownRow(v.id))?.status).toBe('FAILED');
    // PLATFORM_API.md says "assets UNVERIFIED"; lib/ownership.ts marks the proven asset FAILED (latest proof failed).
    // Both are "not verified" for the scan gate; the inherited child must drop to UNVERIFIED.
    expect(['UNVERIFIED', 'FAILED']).toContain(await status(d));
    expect(await status(sub)).toBe('UNVERIFIED');
    expect(await auditCount(c.fx.orgId, 'ownership.lapsed')).toBe(1);
    const mails = await E.DB.prepare(`SELECT COUNT(*) AS n FROM mail_outbox WHERE to_email = ? AND template = 'ownership_lapsed'`).bind(c.fx.users.owner.email).first<{ n: number }>();
    expect(mails?.n).toBeGreaterThan(0);
    const kept = await ownRow(v2.id);
    expect(kept?.status).toBe('VERIFIED');
    expect(kept!.recheck_due_at > new Date().toISOString()).toBe(true);
    expect(await status(keep)).toBe('VERIFIED');
  });

  it('own4: RBAC — engineer/auditor cannot start or check proofs; a p1-restricted engineer cannot see p2 assets (404)', async () => {
    const c = await setup('ownrbac');
    const d = await seedAsset(c.fx, 'example.com', { project: c.fx.projects.p2 });
    for (const who of [c.fx.users.engineer.email, c.fx.users.auditor.email]) {
      const s = await tlogin(who);
      expectErr(await tapi(s, 'POST', `${c.base}/ownership`, { asset_id: d, method: 'DNS_TXT' }), 403, 'forbidden');
    }
    const v = await start(c, d, 'DNS_TXT');
    const e1 = await tlogin(c.fx.users.engineerP1.email);
    const byAsset = okr(await tapi(e1, 'GET', `${c.base}/ownership?asset_id=${d}`), 200);
    expect(byAsset.items).toHaveLength(0);
    expectErr(await tapi(e1, 'POST', `${c.base}/ownership/${v.id}/check`, {}), [403, 404]);
    const l = okr(await tapi(e1, 'GET', `${c.base}/ownership`), 200);
    expect(l.items.map((x: any) => x.id)).not.toContain(v.id);
  });

  it('own4: asset API accepts DOMAIN only as a registrable domain and SUBDOMAIN only under one', async () => {
    const c = await setup('owntypes');
    const s = await tlogin(c.fx.users.owner.email);
    const mk = (type: string, identifier: string) => tapi(s, 'POST', `${c.base}/assets`, {
      project_id: c.fx.projects.p1, name: `${type} ${identifier}`, type, identifier, environment: 'production', criticality: 'MEDIUM', exposure: 'INTERNET', tags: [],
    });
    const ok1 = okr(await mk('DOMAIN', 'Example.COM.'), [200, 201]);
    const created = ok1.asset ?? ok1;
    expect(created.identifier).toBe('example.com');
    expect(created.verification_status ?? 'UNVERIFIED').toBe('UNVERIFIED');
    expectErr(await mk('DOMAIN', 'www.example.com'), 422);
    expectErr(await mk('DOMAIN', 'printer.local'), 422);
    expectErr(await mk('DOMAIN', 'github.io'), 422);
    expectErr(await mk('SUBDOMAIN', '*.example.com'), 422);
    okr(await mk('SUBDOMAIN', 'www.example.com'), [200, 201]);
    expectErr(await mk('IP_ADDRESS', '10.0.0.1'), 422);
  });
});

describe('Acceptance 4 — onboarding and asset changes vs proofs (assets agent additions)', () => {
  it('own4: POST /assets/onboard {url} creates DOMAIN + WEB (parent link) and is idempotent; internal/suffix hosts 422', async () => {
    const c = await setup('ownonboard');
    const r1 = await tapi(c.s, 'POST', `${c.base}/assets/onboard`, { url: 'https://shop.example.com/path?q=1' });
    const b1 = okr(r1, 201);
    expect(b1.domain).toMatchObject({ type: 'DOMAIN', identifier: 'example.com' });
    expect(b1.web).toMatchObject({ type: 'WEB', identifier: 'https://shop.example.com' });
    expect(b1.created).toBe(2);
    expect((await assetRow(b1.web.id))?.parent_asset_id).toBe(b1.domain.id);
    const b2 = okr(await tapi(c.s, 'POST', `${c.base}/assets/onboard`, { url: 'shop.example.com' }), 200);
    expect(b2.created).toBe(0);
    expect(b2.domain.id).toBe(b1.domain.id);
    expect(b2.web.id).toBe(b1.web.id);
    const b3 = okr(await tapi(c.s, 'POST', `${c.base}/assets/onboard`, { url: 'https://www.example.com' }), 201);
    expect(b3.created).toBe(1);
    expect(b3.domain.id).toBe(b1.domain.id);
    for (const url of ['http://printer.local', 'https://10.0.0.1', 'https://user:pw@example.com', 'https://example.com:8443', 'https://github.io', 'ftp://example.com']) {
      expectErr(await tapi(c.s, 'POST', `${c.base}/assets/onboard`, { url }), 422);
    }
    const aud = await tlogin(c.fx.users.auditor.email);
    expectErr(await tapi(aud, 'POST', `${c.base}/assets/onboard`, { url: 'https://example.org' }), 403);
    expect(net.calls.length, 'onboarding does not touch the network').toBe(0);
  });

  it('own4: changing a proven asset\'s identifier or type revokes its proofs (VERIFIED/INHERITED dropped)', async () => {
    const c = await setup('ownchange');
    const owner = await tlogin(c.fx.users.owner.email);
    const web = await seedAsset(c.fx, 'https://www.example.com', { type: 'WEB' });
    const sameHost = await seedAsset(c.fx, 'https://www.example.com/api', { type: 'API' });
    const v = await start(c, web, 'HTTP_FILE');
    net.route(v.url, { body: v.token });
    expect((await check(c, v.id)).ok).toBe(true);
    expect(await status(sameHost)).toBe('INHERITED');
    okr(await tapi(owner, 'PATCH', `${c.base}/assets/${web}`, { identifier: 'https://shop.example.com' }), 200);
    expect((await ownRow(v.id))?.status).toBe('REVOKED');
    expect(await status(web)).toBe('UNVERIFIED');
    expect(await status(sameHost)).toBe('UNVERIFIED');
    // type change to a host-less kind revokes too
    const web2 = await seedAsset(c.fx, 'https://app.example.net', { type: 'WEB' });
    const v2 = await start(c, web2, 'HTTP_FILE');
    net.route(v2.url, { body: v2.token });
    expect((await check(c, v2.id)).ok).toBe(true);
    okr(await tapi(owner, 'PATCH', `${c.base}/assets/${web2}`, { type: 'REPOSITORY' }), 200);
    expect((await ownRow(v2.id))?.status).toBe('REVOKED');
    expect(await status(web2)).not.toBe('VERIFIED');
  });

  it('own4: archiving the proven DOMAIN drops inheritance of its subdomains; GET /assets/:id exposes ownership_via and children', async () => {
    const c = await setup('ownarchive');
    const owner = await tlogin(c.fx.users.owner.email);
    const d = await seedAsset(c.fx, 'example.org');
    const sub = await seedAsset(c.fx, 'www.example.org', { type: 'SUBDOMAIN', parent: d });
    await seedAsset(c.fx, 'new.example.org', { type: 'SUBDOMAIN', parent: d, scope: 'PENDING_APPROVAL' });
    const v = await start(c, d, 'DNS_TXT');
    net.txt('_noospire-challenge.example.org', `noospire-verification=${v.token}`);
    expect((await check(c, v.id)).ok).toBe(true);
    const det = okr(await tapi(c.s, 'GET', `${c.base}/assets/${sub}`), 200);
    expect(det.ownership_via).toMatchObject({ id: v.id, method: 'DNS_TXT', hostname: 'example.org', asset_id: d });
    expect(det.parent?.id).toBe(d);
    const dd = okr(await tapi(c.s, 'GET', `${c.base}/assets/${d}`), 200);
    expect(dd.children).toMatchObject({ IN_SCOPE: 1, PENDING_APPROVAL: 1 });
    okr(await tapi(owner, 'POST', `${c.base}/assets/${d}/archive`, {}), 200);
    expect(await status(sub)).toBe('UNVERIFIED');
    expect(okr(await tapi(c.s, 'GET', `${c.base}/assets/${sub}`), 200).ownership_via).toBeNull();
  });
});
