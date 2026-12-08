// Assets agent (round 3) unit + route tests not covered by qa3's ownership/scope suites:
// YAML subset parser, OpenAPI extraction, registrable-domain rules, CT parsing, onboarding,
// identifier change revoking proofs. LOCAL SYNTHETIC TEST — no network (FakeNet answers everything).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrg } from './helpers';
import { FakeNet } from './helpers-net';
import { assetRow, okr, expectErr, seedAsset, seedVerified, tapi, tlogin, E } from './helpers-platform';
import { YamlError, extractEndpoints, parseSpec, parseYaml } from '../worker/lib/openapi';
import { headMetaTags, normalizeIdentifier, registrableDomain } from '../worker/lib/ownership';
import { parseCtNames } from '../worker/lib/discovery';

describe('YAML subset parser', () => {
  it('parses the shapes OpenAPI documents use', () => {
    const doc = parseYaml(`
openapi: 3.0.3   # comment
info:
  title: "Pets: API"
  description: |
    Line one
    Line two
paths:
  /pets/{id}:
    get:
      operationId: getPet
      summary: It's a pet
      security: [{bearerAuth: []}, {}]
      tags:
        - pets
        - 'read'
    delete: { operationId: delPet, deprecated: true }
  "/a#b": {}
`) as any;
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.info.title).toBe('Pets: API');
    expect(doc.info.description).toBe('Line one\nLine two\n');
    expect(doc.paths['/pets/{id}'].get.summary).toBe("It's a pet");
    expect(doc.paths['/pets/{id}'].get.security).toEqual([{ bearerAuth: [] }, {}]);
    expect(doc.paths['/pets/{id}'].get.tags).toEqual(['pets', 'read']);
    expect(doc.paths['/pets/{id}'].delete.deprecated).toBe(true);
    expect(doc.paths['/a#b']).toEqual({});
  });
  it('sequences of mappings and nested sequences', () => {
    expect(parseYaml('a:\n- x: 1\n  y: two\n- - n\n  - m\n')).toEqual({ a: [{ x: 1, y: 'two' }, ['n', 'm']] });
  });
  it('rejects anchors, aliases, tags, merge keys and multi-docs as unsupported', () => {
    for (const s of ['a: &x 1\nb: *x', 'a: !!python/object x', 'a:\n  <<: {b: 1}', 'a: 1\n---\nb: 2', '? complex\n: v']) {
      try { parseYaml(s); throw new Error('parsed'); } catch (e) { expect(e instanceof YamlError && e.unsupported, s).toBe(true); }
    }
  });
  it('__proto__ keys stay plain data', () => {
    const v = parseYaml('__proto__: {polluted: 1}\nb: {__proto__: 2}') as any;
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
  });
});

describe('OpenAPI extraction', () => {
  it('extracts operations, local path-item $ref, security; skips remote $ref; refuses Swagger 2', () => {
    const r = extractEndpoints(parseSpec(JSON.stringify({
      openapi: '3.1.0', security: [{ apiKey: [] }],
      components: { pathItems: { P: { post: { operationId: 'p' } } } },
      paths: { '/x': { get: { security: [] }, put: {} }, '/y': { $ref: '#/components/pathItems/P' }, '/z': { $ref: 'https://evil.example/z.yaml' } },
    })));
    expect(r.endpoints.map((e) => `${e.method} ${e.path} ${e.auth_schemes.join('|')}`)).toEqual(['GET /x ', 'PUT /x apiKey', 'POST /y apiKey']);
    expect(r.skipped_refs).toBe(1);
    expect(() => extractEndpoints({ swagger: '2.0', paths: {} })).toThrow(/Swagger/);
  });
});

describe('identifiers', () => {
  it('registrable domains and public suffixes', () => {
    expect(registrableDomain('www.acme.com.vn')).toBe('acme.com.vn');
    expect(registrableDomain('a.b.example.com')).toBe('example.com');
    expect(registrableDomain('github.io')).toBeNull();
    expect(registrableDomain('me.github.io')).toBe('me.github.io');
    expect(normalizeIdentifier('DOMAIN', 'Example.COM.')).toBe('example.com');
    expect(() => normalizeIdentifier('DOMAIN', 'www.example.com')).toThrow();
    expect(() => normalizeIdentifier('DOMAIN', 'com.vn')).toThrow();
    expect(() => normalizeIdentifier('SUBDOMAIN', '*.example.com')).toThrow();
    expect(() => normalizeIdentifier('IP_ADDRESS', '10.0.0.1')).toThrow();
    expect(normalizeIdentifier('IP_ADDRESS', '8.8.8.8')).toBe('8.8.8.8');
    expect(normalizeIdentifier('CERTIFICATE', 'AB:'.repeat(31) + 'AB')).toBe('ab'.repeat(32));
  });
  it('meta tags only from <head>, not comments/scripts', () => {
    const tags = headMetaTags('<html><head><!-- <meta name="x" content="c"> --><script>"<meta name=y content=s>"</script><meta content="ok" NAME="Z"></head><body><meta name="b" content="b"></body>');
    expect(tags).toEqual([{ name: 'z', content: 'ok' }]);
  });
  it('CT parsing strips wildcards, ignores outside names and salvages a truncated body', () => {
    const full = JSON.stringify([{ name_value: '*.example.com\nwww.example.com\nexample.com.evil.net\nEXAMPLE.com', common_name: 'api.example.com' }]);
    expect(parseCtNames(full, 'example.com').names).toEqual(['api.example.com', 'www.example.com']);
    const two = JSON.stringify([{ name_value: 'www.example.com' }, { name_value: 'mail.example.com', common_name: 'mail.example.com' }]);
    expect(parseCtNames(two.slice(0, two.indexOf('mail') + 8), 'example.com').names).toEqual(['www.example.com']);
  });
});

describe('routes', () => {
  let net: FakeNet;
  beforeEach(() => { net = new FakeNet().install(); });
  afterEach(() => { net.restore(); });

  it('onboard creates DOMAIN + WEB (idempotent) and rejects internal/suffix hosts', async () => {
    const fx = await seedOrg('onb');
    const s = await tlogin(fx.users.analyst.email);
    const base = `/api/orgs/${fx.orgId}`;
    const r1 = okr(await tapi(s, 'POST', `${base}/assets/onboard`, { url: 'shop.example.org/path?q=1' }), 201);
    expect(r1.domain.type).toBe('DOMAIN');
    expect(r1.domain.identifier).toBe('example.org');
    expect(r1.web.identifier).toBe('https://shop.example.org');
    expect(r1.web.parent_asset_id).toBe(r1.domain.id);
    const r2 = okr(await tapi(s, 'POST', `${base}/assets/onboard`, { url: 'https://shop.example.org/' }), 200);
    expect(r2.web.id).toBe(r1.web.id);
    for (const url of ['http://localhost', 'https://10.0.0.1', 'https://x.github.io.local', 'https://github.io', 'https://a.example.org:8443']) {
      expectErr(await tapi(s, 'POST', `${base}/assets/onboard`, { url }), 422);
    }
    const eng = await tlogin(fx.users.engineer.email);
    expectErr(await tapi(eng, 'POST', `${base}/assets/onboard`, { url: 'example.net' }), 403);
  });

  it('changing an asset identifier revokes its proof and drops VERIFIED/INHERITED', async () => {
    const fx = await seedOrg('idchg');
    const s = await tlogin(fx.users.owner.email);
    const d = await seedAsset(fx, 'example.com');
    const sub = await seedAsset(fx, 'www.example.com', { type: 'SUBDOMAIN' });
    const v = await seedVerified(fx, d, 'example.com');
    // a create triggers recompute: the subdomain inherits
    okr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/assets`, { project_id: fx.projects.p1, name: 'api', type: 'SUBDOMAIN', identifier: 'api.example.com' }), 201);
    expect((await assetRow(sub))?.verification_status).toBe('INHERITED');
    okr(await tapi(s, 'PATCH', `/api/orgs/${fx.orgId}/assets/${d}`, { identifier: 'example.net' }), 200);
    expect((await E.DB.prepare('SELECT status FROM ownership_verifications WHERE id = ?').bind(v).first<{ status: string }>())?.status).toBe('REVOKED');
    expect((await assetRow(d))?.verification_status).toBe('UNVERIFIED');
    expect((await assetRow(sub))?.verification_status).toBe('UNVERIFIED');
    expect(net.unexpected).toEqual([]);
  });

  it('OpenAPI YAML import works; unsupported YAML is a clear 415', async () => {
    const fx = await seedOrg('oay');
    const s = await tlogin(fx.users.analyst.email);
    const apiId = await seedAsset(fx, 'https://api.example.com', { type: 'API' });
    const yaml = 'openapi: 3.0.0\ninfo: {title: t, version: "1"}\npaths:\n  /a:\n    get: {operationId: a}\n    post:\n      summary: make\n';
    const r = okr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/assets/${apiId}/openapi`, undefined, { rawBody: yaml, contentType: 'application/yaml' }), 200);
    expect(r).toMatchObject({ created: 2, updated: 0 });
    expectErr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/assets/${apiId}/openapi`, undefined, { rawBody: 'openapi: &v 3.0.0\npaths: {}', contentType: 'application/yaml' }), 415, 'unsupported_yaml_feature');
    expectErr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/assets/${apiId}/openapi`, undefined, { rawBody: yaml, contentType: 'image/png' }), 415);
    const list = okr(await tapi(s, 'GET', `/api/orgs/${fx.orgId}/assets/${apiId}/endpoints`), 200);
    expect(list.total).toBe(2);
  });
});
