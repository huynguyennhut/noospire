// Round 3 — acceptance 5: Certificate Transparency discovery → PENDING_APPROVAL subdomains, nothing outside
// the verified domain; scope approval queue; OpenAPI import (no remote $ref). Contract: PLATFORM_API.md § S2.
// crt.sh and DNS are FakeNet mocks (test/helpers-net.ts); egress is blocked. LOCAL SYNTHETIC TEST.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrg, type Fixture, type Session } from './helpers';
import { FakeNet, crtRows } from './helpers-net';
import { E, assetRow, auditCount, expectErr, okr, seedAsset, seedVerified, tapi, tlogin } from './helpers-platform';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

interface Ctx { fx: Fixture; s: Session; base: string }
async function setup(label: string): Promise<Ctx> {
  const fx = await seedOrg(label);
  return { fx, s: await tlogin(fx.users.analyst.email), base: `/api/orgs/${fx.orgId}` };
}
const subsOf = async (orgId: string) => (await E.DB.prepare(`SELECT * FROM assets WHERE org_id = ? AND type = 'SUBDOMAIN' ORDER BY identifier`).bind(orgId).all<Record<string, any>>()).results;

describe('Acceptance 5 — CT discovery', () => {
  it('scope5: CT names under the verified domain become SUBDOMAIN assets PENDING_APPROVAL (wildcards stripped, outside names ignored)', async () => {
    const c = await setup('disc');
    const d = await seedAsset(c.fx, 'example.com');
    await seedVerified(c.fx, d, 'example.com');
    net.crtsh = () => new Response(crtRows([
      'example.com\nwww.example.com',
      '*.example.com',
      '*.api.example.com\nAPI.Example.com',
      'mail.example.com',
      'www.example.com',                         // duplicate
      'example.com.attacker.example.net',        // suffix trick: outside
      'notexample.com',                          // lookalike: outside
      'shop.example.org',                        // other domain
      'bad_name.example.com',                    // invalid label
    ]), { headers: { 'content-type': 'application/json' } });
    net.a('www.example.com').a('api.example.com').a('mail.example.com', '10.0.0.5');
    const r = okr(await tapi(c.s, 'POST', `${c.base}/discovery/run`, { asset_id: d }), 200);
    const subs = await subsOf(c.fx.orgId);
    expect(subs.map((x) => x.identifier)).toEqual(['api.example.com', 'mail.example.com', 'www.example.com']);
    for (const x of subs) {
      expect(x.scope_status).toBe('PENDING_APPROVAL');
      expect(x.discovered_by).toBe('ct_discovery');
      expect(x.parent_asset_id).toBe(d);
      expect(x.verification_status).toBe('INHERITED'); // under a DNS-verified DOMAIN, but still not in scope
    }
    expect(r.run.outside_ignored).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(r)).not.toContain('attacker');
    // only crt.sh + DoH were contacted
    expect(net.unexpected).toEqual([]);
    expect(net.calls.every((x) => /crt\.sh|cloudflare-dns|dns\.google|1\.1\.1\.1/.test(new URL(x.url).hostname))).toBe(true);
    expect(await auditCount(c.fx.orgId, 'discovery.run')).toBe(1);
    // a second run within the cooldown is rate limited
    expectErr(await tapi(c.s, 'POST', `${c.base}/discovery/run`, { asset_id: d }), 429);
  });

  it('scope5: discovery refuses an unverified DOMAIN (409 ownership_required) and non-DOMAIN assets, without contacting crt.sh', async () => {
    const c = await setup('discunv');
    const d = await seedAsset(c.fx, 'example.com');
    expectErr(await tapi(c.s, 'POST', `${c.base}/discovery/run`, { asset_id: d }), 409, 'ownership_required');
    const web = await seedAsset(c.fx, 'https://www.example.com', { type: 'WEB', verification: 'VERIFIED' });
    expectErr(await tapi(c.s, 'POST', `${c.base}/discovery/run`, { asset_id: web }), 422);
    expect(net.hitsTo('crt.sh')).toBe(0);
    expect((await subsOf(c.fx.orgId)).length).toBe(0);
    // RBAC: auditor cannot run discovery
    const aud = await tlogin(c.fx.users.auditor.email);
    await seedVerified(c.fx, d, 'example.com');
    expectErr(await tapi(aud, 'POST', `${c.base}/discovery/run`, { asset_id: d }), 403, 'forbidden');
  });

  it('scope5: at most 500 new names per run', async () => {
    const c = await setup('disccap');
    const d = await seedAsset(c.fx, 'example.net');
    await seedVerified(c.fx, d, 'example.net');
    const names = Array.from({ length: 620 }, (_, i) => `h${i}.example.net`);
    net.crtsh = () => new Response(crtRows(names), { headers: { 'content-type': 'application/json' } });
    const r = okr(await tapi(c.s, 'POST', `${c.base}/discovery/run`, { asset_id: d }), 200);
    const n = (await subsOf(c.fx.orgId)).length;
    expect(n).toBeLessThanOrEqual(500);
    expect(n).toBeGreaterThan(0);
    expect(r.run.capped).toBe(true);
  });
});

describe('Acceptance 5 — scope approval', () => {
  it('scope5: pending list → IN_SCOPE / OUT_OF_SCOPE decisions (scope.approve), audited; engineers and auditors cannot decide', async () => {
    const c = await setup('scope');
    const d = await seedAsset(c.fx, 'example.org');
    const a1 = await seedAsset(c.fx, 'a.example.org', { type: 'SUBDOMAIN', scope: 'PENDING_APPROVAL', parent: d, discoveredBy: 'ct_discovery' });
    const a2 = await seedAsset(c.fx, 'b.example.org', { type: 'SUBDOMAIN', scope: 'PENDING_APPROVAL', parent: d, discoveredBy: 'ct_discovery' });
    const a3 = await seedAsset(c.fx, 'c.example.org', { type: 'SUBDOMAIN', scope: 'PENDING_APPROVAL', parent: d, discoveredBy: 'ct_discovery' });
    const pend = okr(await tapi(c.s, 'GET', `${c.base}/scope/pending`), 200);
    expect(pend.items.map((x: any) => x.id).sort()).toEqual([a1, a2, a3].sort());
    for (const who of [c.fx.users.engineer.email, c.fx.users.auditor.email]) {
      const s = await tlogin(who);
      expectErr(await tapi(s, 'POST', `${c.base}/scope/decide`, { asset_ids: [a1], decision: 'IN_SCOPE' }), 403, 'forbidden');
    }
    okr(await tapi(c.s, 'POST', `${c.base}/scope/decide`, { asset_ids: [a1, a2], decision: 'IN_SCOPE' }), 200);
    okr(await tapi(c.s, 'POST', `${c.base}/scope/decide`, { asset_ids: [a3], decision: 'OUT_OF_SCOPE' }), 200);
    expect((await assetRow(a1))?.scope_status).toBe('IN_SCOPE');
    expect((await assetRow(a1))?.scope_decided_by).toBe(c.fx.users.analyst.id);
    expect((await assetRow(a3))?.scope_status).toBe('OUT_OF_SCOPE');
    expect(okr(await tapi(c.s, 'GET', `${c.base}/scope/pending`), 200).items).toHaveLength(0);
    expect(await auditCount(c.fx.orgId, 'scope.decide')).toBe(2);
    expectErr(await tapi(c.s, 'POST', `${c.base}/scope/decide`, { asset_ids: [a1], decision: 'MAYBE' }), 422);
  });

  it('scope5: a decision that includes an unknown/foreign id changes nothing (all-or-nothing 404)', async () => {
    const c = await setup('scopeaon');
    const mine = await seedAsset(c.fx, 'x.example.org', { type: 'SUBDOMAIN', scope: 'PENDING_APPROVAL' });
    const other = await seedOrg('scopeaonb');
    const theirs = await seedAsset(other, 'y.example.org', { type: 'SUBDOMAIN', scope: 'PENDING_APPROVAL' });
    expectErr(await tapi(c.s, 'POST', `${c.base}/scope/decide`, { asset_ids: [mine, theirs], decision: 'IN_SCOPE' }), 404);
    expect((await assetRow(mine))?.scope_status).toBe('PENDING_APPROVAL');
    expect((await assetRow(theirs))?.scope_status).toBe('PENDING_APPROVAL');
  });
});

describe('OpenAPI import (S2)', () => {
  const spec = {
    openapi: '3.0.3', info: { title: 'API thử nghiệm', version: '1' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearer: [] }],
    paths: {
      '/v1/orders': { get: { operationId: 'listOrders', summary: 'List' }, post: { operationId: 'createOrder' } },
      '/v1/orders/{id}': { get: { operationId: 'getOrder', deprecated: true, responses: { 200: { $ref: 'https://attacker.example.net/r.yaml#/x' } } } },
      '/v1/remote': { $ref: 'https://attacker.example.net/evil.yaml' },
      '/v1/public': { get: { operationId: 'pub', security: [] } },
    },
  };

  it('openapi: JSON import upserts endpoints, re-import updates, remote $ref never fetched; only API assets; > 2 MB → 413', async () => {
    const c = await setup('oas');
    const apiA = await seedAsset(c.fx, 'https://api.example.com', { type: 'API' });
    const r1 = okr(await tapi(c.s, 'POST', `${c.base}/assets/${apiA}/openapi`, spec), 200);
    expect(r1.created).toBe(4);
    expect(r1.skipped_refs).toBeGreaterThanOrEqual(1);
    const eps = okr(await tapi(c.s, 'GET', `${c.base}/assets/${apiA}/endpoints`), 200);
    expect(eps.items.map((x: any) => `${x.method} ${x.path}`).sort()).toEqual(['GET /v1/orders', 'GET /v1/orders/{id}', 'GET /v1/public', 'POST /v1/orders']);
    expect(eps.items.find((x: any) => x.path === '/v1/orders/{id}').deprecated).toBe(true);
    expect(net.hitsTo('attacker.example.net')).toBe(0);
    const changed = JSON.parse(JSON.stringify(spec));
    changed.paths['/v1/orders'].get.summary = 'List orders (v2)';
    const r2 = okr(await tapi(c.s, 'POST', `${c.base}/assets/${apiA}/openapi`, changed), 200);
    expect(r2).toMatchObject({ created: 0, updated: 1 });
    // YAML
    const yaml = `openapi: 3.0.0\ninfo:\n  title: Y\n  version: "1"\npaths:\n  /v1/yaml:\n    get:\n      operationId: y\n`;
    const r3 = okr(await tapi(c.s, 'POST', `${c.base}/assets/${apiA}/openapi`, undefined, { rawBody: yaml, contentType: 'application/yaml' }), 200);
    expect(r3.created).toBe(1);
    // web asset refused, too large refused
    expectErr(await tapi(c.s, 'POST', `${c.base}/assets/${c.fx.assets.web}/openapi`, spec), 422);
    const big = JSON.stringify({ ...spec, info: { title: 'x'.repeat(2 * 1024 * 1024 + 10), version: '1' } });
    expectErr(await tapi(c.s, 'POST', `${c.base}/assets/${apiA}/openapi`, undefined, { rawBody: big, contentType: 'application/json' }), 413);
    // engineer has no asset.write
    const eng = await tlogin(c.fx.users.engineer.email);
    expectErr(await tapi(eng, 'POST', `${c.base}/assets/${apiA}/openapi`, spec), 403);
    expect(net.unexpected).toEqual([]);
  });

  it('openapi: unsupported YAML (anchors/aliases, tags, merge keys, multiple documents) → 415 with a clear message; nothing stored', async () => {
    const c = await setup('oasyaml');
    const apiA = await seedAsset(c.fx, 'https://api.example.org', { type: 'API' });
    const head = 'openapi: 3.0.0\ninfo:\n  title: Y\n  version: "1"\n';
    const bad = [
      head + 'x-def: &op\n  operationId: a\npaths:\n  /a:\n    get: *op\n',
      head + 'paths:\n  /a:\n    get: !!binary aGVsbG8=\n',
      head + 'x-base:\n  summary: s\npaths:\n  /a:\n    get:\n      <<: {summary: s}\n      operationId: a\n',
      head + 'paths: {}\n---\n' + head + 'paths: {}\n',
    ];
    for (const y of bad) {
      const r = await tapi(c.s, 'POST', `${c.base}/assets/${apiA}/openapi`, undefined, { rawBody: y, contentType: 'application/yaml' });
      expectErr(r, 415, 'unsupported_yaml_feature');
      expect(r.text).toMatch(/JSON/);
    }
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM api_endpoints WHERE asset_id = ?').bind(apiA).first<{ n: number }>();
    expect(n?.n).toBe(0);
    expectErr(await tapi(c.s, 'POST', `${c.base}/assets/${apiA}/openapi`, undefined, { rawBody: '<xml/>', contentType: 'text/xml' }), 415);
  });
});
