// S4 — security intelligence: technology inventory, feeds (KEV/EPSS/OSV/NVD) behind allowHosts, version-range
// matching, KEV → events, security news, posture index, tenant isolation. FakeNet only (no real network).
// Product names are synthetic per test (e.g. "synthx<tag>") so global advisories never touch other test files.
// LOCAL SYNTHETIC TEST — not Empire assessment evidence.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFinding, seedOrg, uid, type Fixture } from './helpers';
import { adminApi, adminLogin, createPlatformAdmin } from './helpers-admin';
import { FakeNet } from './helpers-net';
import { E, expectErr, okr, seedAsset, seedVerified, tagOf, tapi, tlogin } from './helpers-platform';
import { afterEngineIngest } from '../worker/lib/techinv-hook';
import { compareVersions, extractObservations, inRange, parseBanner, cookieProducts, isPreciseVersion } from '../worker/lib/techinv';
import { decideMatch, matchAsset, type AdvisoryRow } from '../worker/lib/intel-match';
import { feedFetch, FEED_HOSTS } from '../worker/lib/intel-fetch';
import { KEV_URL, EPSS_URL, OSV_BATCH_URL, OSV_VULN_URL, NVD_URL, syncKev, syncEpss, syncOsv, syncNvd, runIntelCron, nvdAffected, osvAffected } from '../worker/lib/intel';
import { computePosture, type PostureInput } from '../worker/lib/posture';
import { CATALOG } from '../worker/lib/techinv';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

const env = () => E as any;
const today = () => new Date().toISOString().slice(0, 10);
const nowIso = () => new Date().toISOString();

async function verifiedWeb(fx: Fixture, host: string) {
  const id = await seedAsset(fx, `https://${host}`, { type: 'WEB' });
  await seedVerified(fx, id, host);
  return id;
}

/** Simulates a finished http_config run on the asset (the hook input) without network. */
async function observeHttp(fx: Fixture, assetId: string, headers: Record<string, string>, extra: { meta?: string; cookies?: string[] } = {}) {
  await afterEngineIngest(env(), {
    orgId: fx.orgId, projectId: fx.projects.p1, assetId, runId: uid('run'), engineId: 'http_config',
    result: { status: 'SUCCEEDED', summary: { tech: { headers, meta_generator: extra.meta ?? null, cookie_names: extra.cookies ?? [] } }, findings: [] },
  });
}

async function seedAdvisory(id: string, product: string, o: { ranges?: unknown[]; kev?: boolean; cvss?: number | null; dateAdded?: string; epss?: number } = {}) {
  const t = nowIso();
  await E.DB.batch([
    E.DB.prepare(`INSERT OR REPLACE INTO intel_advisories (id, cve, sources, title, affected, kev, kev_date_added, cvss, epss, created_at, updated_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, id.startsWith('CVE-') ? id : null, JSON.stringify(o.kev ? ['KEV'] : ['OSV']), `Synthetic ${id}`,
        JSON.stringify(o.ranges ? [{ product, ranges: o.ranges }] : []), o.kev ? 1 : 0, o.kev ? (o.dateAdded ?? today()) : null, o.cvss ?? null, o.epss ?? null, t, t),
    E.DB.prepare('INSERT OR IGNORE INTO intel_advisory_products (advisory_id, product) VALUES (?,?)').bind(id, product),
  ]);
}
const cveId = () => `CVE-2099-${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
const intelFindings = async (orgId: string, assetId: string) =>
  (await E.DB.prepare(`SELECT * FROM findings WHERE org_id = ? AND asset_id = ? AND engine_id = 'intel_match'`).bind(orgId, assetId).all<Record<string, any>>()).results;
const events = async (orgId: string, kind: string) =>
  (await E.DB.prepare('SELECT * FROM notification_events WHERE org_id = ? AND kind = ?').bind(orgId, kind).all<Record<string, any>>()).results;

describe('S4 technology inventory', () => {
  it('intel1: banners, generator meta and cookie names → products; versions only when literally observed', () => {
    const b = parseBanner('Apache/2.4.41 (Ubuntu) OpenSSL/1.1.1f PHP/7.4.3', 'header:server', 'server');
    expect(b.map((x) => [x.product, x.version])).toEqual([['apache_http_server', '2.4.41'], ['openssl', '1.1.1f'], ['php', '7.4.3']]);
    expect(parseBanner('nginx', 'header:server', 'server')[0]).toMatchObject({ product: 'nginx', version: null });
    expect(parseBanner('Microsoft-IIS/10.0', 'h', 'server')[0]).toMatchObject({ product: 'microsoft_iis', version: '10.0' });
    expect(parseBanner('WordPress 6.4.2', 'meta:generator', 'meta')[0]).toMatchObject({ product: 'wordpress', version: '6.4.2' });
    expect(parseBanner('Joomla! - Open Source Content Management', 'meta:generator', 'meta')[0]).toMatchObject({ product: 'joomla', version: null });
    expect(parseBanner('Next.js', 'h', 'x-powered-by')[0]).toMatchObject({ product: 'nextjs', version: null, ecosystem: 'npm', package: 'next' });
    expect(parseBanner('PHP, ASP.NET', 'h', 'x').map((x) => x.product)).toEqual(['php', 'aspnet']);
    // Cookies: framework only, never a version.
    expect(cookieProducts(['PHPSESSID', 'JSESSIONID', 'laravel_session', 'random']).map((x) => [x.product, x.version])).toEqual([['php', null], ['java_servlet', null], ['laravel', null]]);
    // Precise = ≥ 2 numeric parts.
    expect(isPreciseVersion('10')).toBe(false);
    expect(isPreciseVersion('2.4')).toBe(true);
    // nuclei + ZAP evidence.
    const nuc = extractObservations('nuclei_safe', { status: 'SUCCEEDED', summary: {}, findings: [
      { rule_id: 'NUCLEI-tech-detect:nginx', evidence: [{ kind: 'TEXT', data: { template_id: 'tech-detect', matcher: 'nginx', extracted: null } }] },
      { rule_id: 'NUCLEI-apache-detect', evidence: [{ kind: 'TEXT', data: { template_id: 'apache-detect', matcher: '', extracted: ['Apache/2.4.49'] } }] },
      { rule_id: 'NUCLEI-misconfig', evidence: [{ kind: 'TEXT', data: { template_id: 'exposed-git', extracted: ['x/1.2'] } }] },
    ] })!;
    expect(nuc.map((x) => [x.product, x.version])).toEqual([['nginx', null], ['apache_http_server', '2.4.49']]);
    const zap = extractObservations('zap_baseline', { status: 'SUCCEEDED', summary: {}, findings: [
      { rule_id: 'ZAP-10036', evidence: [{ kind: 'HTTP_EXCHANGE', data: { evidence: 'nginx/1.18.0' } }] },
      { rule_id: 'ZAP-10037', evidence: [{ kind: 'HTTP_EXCHANGE', data: { evidence: 'X-Powered-By: PHP/8.1.2' } }] },
      { rule_id: 'ZAP-10021', evidence: [{ kind: 'HTTP_EXCHANGE', data: { evidence: 'Apache/9.9.9' } }] },
    ] })!;
    expect(zap.map((x) => [x.product, x.version])).toEqual([['nginx', '1.18.0'], ['php', '8.1.2']]);
    expect(extractObservations('dns_hygiene', { status: 'SUCCEEDED', summary: {}, findings: [] })).toBeNull();
  });

  it('intel2: the post-ingest hook stores and replaces per-engine rows (an upgrade removes the old version)', async () => {
    const fx = await seedOrg('tinv');
    const a = await verifiedWeb(fx, `www.${tagOf()}.example.com`);
    await observeHttp(fx, a, { server: 'nginx/1.18.0', 'x-powered-by': 'PHP/7.4.3' }, { meta: 'WordPress 6.4.2', cookies: ['PHPSESSID'] });
    let rows = (await E.DB.prepare('SELECT product, version, source_kind FROM asset_technologies WHERE org_id = ? AND asset_id = ? ORDER BY source_kind, product').bind(fx.orgId, a).all()).results;
    expect(rows).toEqual([
      { product: 'php', version: null, source_kind: 'cookie' },
      { product: 'nginx', version: '1.18.0', source_kind: 'header:server' },
      { product: 'php', version: '7.4.3', source_kind: 'header:x-powered-by' },
      { product: 'wordpress', version: '6.4.2', source_kind: 'meta:generator' },
    ]);
    await observeHttp(fx, a, { server: 'nginx/1.25.3' });
    rows = (await E.DB.prepare('SELECT product, version FROM asset_technologies WHERE org_id = ? AND asset_id = ?').bind(fx.orgId, a).all()).results;
    expect(rows).toEqual([{ product: 'nginx', version: '1.25.3' }]);
  });

  it('intel3: a real QUICK scan (http_config over FakeNet) records the Server header + generator meta', async () => {
    const fx = await seedOrg('tinvscan');
    const host = `www.${tagOf()}.example.com`;
    const a = await verifiedWeb(fx, host);
    net.route(`https://${host}`, () => new Response('<html><head><meta name="generator" content="Drupal 10 (https://www.drupal.org)"></head><body>x</body></html>',
      { headers: { 'content-type': 'text/html', server: 'Apache/2.4.58 (Debian)', 'set-cookie': 'SSESS0123456789abcdef0123456789abcdef=x; Secure; HttpOnly; SameSite=Lax' } }));
    net.route(`http://${host}`, () => new Response(null, { status: 301, headers: { location: `https://${host}/` } }));
    const s = await tlogin(fx.users.analyst.email);
    const run = okr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/scans`, { asset_id: a, profile_id: 'QUICK' }), 201).run;
    const { runWorkerJobs } = await import('../worker/lib/orchestrator');
    for (let i = 0; i < 3; i++) await runWorkerJobs(env(), 20_000);
    const st = (await E.DB.prepare('SELECT status FROM scan_runs WHERE id = ?').bind(run.id).first<{ status: string }>())!.status;
    expect(['SUCCEEDED', 'PARTIAL']).toContain(st);
    const rows = (await E.DB.prepare('SELECT product, version, source_kind FROM asset_technologies WHERE org_id = ? AND asset_id = ? ORDER BY source_kind').bind(fx.orgId, a).all()).results;
    expect(rows).toEqual(expect.arrayContaining([
      { product: 'drupal', version: null, source_kind: 'cookie' },
      { product: 'apache_http_server', version: '2.4.58', source_kind: 'header:server' },
      { product: 'drupal', version: '10', source_kind: 'meta:generator' },
    ]));
    expect(net.unexpected).toEqual([]);
  });
});

describe('S4 version matching', () => {
  const adv = (over: Partial<AdvisoryRow>): AdvisoryRow => ({ id: 'CVE-2099-0001', cve: 'CVE-2099-0001', aliases: '[]', sources: '[]', title: null, summary: null, vendor: null,
    product_name: null, affected: '[]', kev: 0, kev_date_added: null, kev_due_date: null, kev_ransomware: 0, kev_action: null, epss: null, epss_percentile: null,
    epss_date: null, cvss: 9.8, published_at: null, modified_at: null, nvd_checked_at: null, created_at: '', updated_at: '', ...over });
  const tech = (version: string | null) => ({ id: 't1', product: 'p', name: 'P', version, source_engine: 'http_config', source_kind: 'header:server', evidence: null });

  it('intel4: version comparison and ranges', () => {
    expect(compareVersions('2.4.49', '2.4.50')).toBe(-1);
    expect(compareVersions('2.4.10', '2.4.9')).toBe(1);
    expect(compareVersions('1.1.1f', '1.1.1g')).toBe(-1);
    expect(compareVersions('1.1.1', '1.1.1a')).toBe(-1);
    expect(compareVersions('1.0.0-rc1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(inRange('2.4.49', { gte: '2.4.0', lt: '2.4.51' })).toBe(true);
    expect(inRange('2.4.51', { gte: '2.4.0', lt: '2.4.51' })).toBe(false);
    expect(inRange('2.4.51', { lte: '2.4.51' })).toBe(true);
    expect(inRange('2.3.9', { gt: '2.3.9', lt: '3' })).toBe(false);
    expect(inRange('1.0.0', { eq: '1.0' })).toBe(true);
    expect(inRange('1.0.0', {})).toBe(false);
  });

  it('intel5: VERSION match only inside a range; outside → none; product-only KEV → PRODUCT (needs verification); non-KEV without version → none', () => {
    const ranged = adv({ affected: JSON.stringify([{ product: 'p', ranges: [{ gte: '2.4.0', lt: '2.4.51' }] }]), kev: 1 });
    expect(decideMatch(ranged, 'p', [tech('2.4.49')])).toMatchObject({ type: 'VERSION', fixed: '2.4.51' });
    expect(decideMatch(ranged, 'p', [tech('2.4.58')])).toBeNull();
    // Version too imprecise ("2") or missing → product-only (KEV), never VERSION.
    expect(decideMatch(ranged, 'p', [tech('2')])).toMatchObject({ type: 'PRODUCT' });
    expect(decideMatch(ranged, 'p', [tech(null)])).toMatchObject({ type: 'PRODUCT' });
    // A precise version from one source overrides a versionless one from another.
    expect(decideMatch(ranged, 'p', [tech(null), { ...tech('2.4.58'), id: 't2' }])).toBeNull();
    const kevNoRanges = adv({ kev: 1 });
    expect(decideMatch(kevNoRanges, 'p', [tech('2.4.49')])).toMatchObject({ type: 'PRODUCT' });
    const osvNoVersion = adv({ affected: JSON.stringify([{ product: 'p', ranges: [{ lt: '3.0.0' }] }]), kev: 0 });
    expect(decideMatch(osvNoVersion, 'p', [tech(null)])).toBeNull();
    expect(decideMatch(ranged, 'other', [tech('2.4.49')])).toBeNull();
  });

  it('intel6: findings via the ingest core — VERSION → INTEL finding with CVE/KEV/EPSS refs + intel.match event; product-only → INFO/LOW, never kev/vulnerable; upgrade resolves', async () => {
    const fx = await seedOrg('match');
    const a = await verifiedWeb(fx, `www.${tagOf()}.example.com`);
    const prod = `synthx${tagOf()}`;
    const v1 = cveId(), k1 = cveId();
    await seedAdvisory(v1, prod, { ranges: [{ gte: '2.0.0', lt: '2.4.51' }], kev: true, cvss: 7.5, epss: 0.91 });
    await seedAdvisory(k1, prod, { kev: true, cvss: 9.8 }); // KEV without ranges
    await observeHttp(fx, a, { server: `${prod}/2.4.49` });
    let fs = await intelFindings(fx.orgId, a);
    const ver = fs.find((f) => f.cve === v1)!;
    expect(ver).toMatchObject({ category: 'INTEL', confidence: 'MEDIUM', severity: 'HIGH', kev: 1, status: 'NEW' });
    expect(ver.due_at).toBeTruthy(); // SLA from org settings (HIGH = 14 days in the fixture)
    const refs = JSON.parse(ver.refs);
    expect(refs.map((r: any) => r.type)).toEqual(['CVE', 'KEV', 'EPSS', 'URL']);
    const prodOnly = fs.find((f) => f.rule_id === 'intel/needs-verification')!;
    expect(prodOnly).toMatchObject({ severity: 'INFO', confidence: 'LOW', kev: 0, cve: null });
    expect(prodOnly.title).toContain('Cần xác minh');
    expect(prodOnly.evidence).toContain('KHÔNG phải kết luận');
    expect(fs).toHaveLength(2);
    expect((await events(fx.orgId, 'intel.match')).map((e) => JSON.parse(e.data).advisory_id)).toEqual([v1]);
    // Same observation again → no duplicate findings or events.
    await observeHttp(fx, a, { server: `${prod}/2.4.49` });
    expect(await intelFindings(fx.orgId, a)).toHaveLength(2);
    expect(await events(fx.orgId, 'intel.match')).toHaveLength(1);
    // Upgrade outside the range: the VERSION finding is resolved; the KEV product-only one remains (needs verification).
    await observeHttp(fx, a, { server: `${prod}/2.4.58` });
    fs = await intelFindings(fx.orgId, a);
    expect(fs.find((f) => f.cve === v1)!.status).toBe('RESOLVED');
    expect(fs.find((f) => f.rule_id === 'intel/needs-verification')!.status).toBe('NEW');
    const m = (await E.DB.prepare('SELECT advisory_id, match_type FROM intel_matches WHERE org_id = ? AND asset_id = ?').bind(fx.orgId, a).all()).results;
    expect(m).toEqual([{ advisory_id: k1, match_type: 'PRODUCT' }]);
  });
});

describe('S4 feeds: SSRF / allowHosts / ETag / size caps', () => {
  it('intel7: feedFetch refuses other hosts, http, non-default ports, private DNS answers, off-list redirects and oversize bodies', async () => {
    const allow = [FEED_HOSTS.epss];
    await expect(feedFetch('https://evil.example.com/x', { allowHosts: allow, maxBytes: 1000 })).rejects.toMatchObject({ code: 'out_of_scope' });
    await expect(feedFetch(`http://${FEED_HOSTS.epss}/x`, { allowHosts: allow, maxBytes: 1000 })).rejects.toMatchObject({ code: 'scheme' });
    await expect(feedFetch(`https://${FEED_HOSTS.epss}:8443/x`, { allowHosts: allow, maxBytes: 1000 })).rejects.toMatchObject({ code: 'port' });
    await expect(feedFetch('https://127.0.0.1/x', { allowHosts: ['127.0.0.1'], maxBytes: 1000 })).rejects.toMatchObject({ code: 'ip_literal' });
    net.route(`https://${FEED_HOSTS.epss}/redir`, () => new Response(null, { status: 302, headers: { location: 'https://metadata.example.net/latest' } }));
    await expect(feedFetch(`https://${FEED_HOSTS.epss}/redir`, { allowHosts: allow, maxBytes: 1000 })).rejects.toMatchObject({ code: 'out_of_scope' });
    net.route(`https://${FEED_HOSTS.epss}/big`, () => new Response('x'.repeat(5000)));
    await expect(feedFetch(`https://${FEED_HOSTS.epss}/big`, { allowHosts: allow, maxBytes: 1000 })).rejects.toMatchObject({ code: 'too_large' });
    const priv = new FakeNet();
    priv.a(FEED_HOSTS.osv, '10.0.0.7');
    net.restore(); priv.install();
    try {
      await expect(feedFetch(`https://${FEED_HOSTS.osv}/v1/x`, { allowHosts: [FEED_HOSTS.osv], maxBytes: 1000 })).rejects.toMatchObject({ code: 'private_address' });
      expect(priv.calls.filter((c) => c.url.includes('/v1/x'))).toHaveLength(0);
    } finally { priv.restore(); net.install(); }
    expect(net.calls.some((c) => c.url.includes('metadata.example.net'))).toBe(false);
  });

  it('intel8: KEV sync — only www.cisa.gov contacted, ETag conditional request (304), KEV flags existing findings, kev_added → intel.kev_added for matching orgs only', async () => {
    const fxA = await seedOrg('keva');
    const fxB = await seedOrg('kevb');
    const aA = await verifiedWeb(fxA, `www.${tagOf()}.example.com`);
    const aB = await verifiedWeb(fxB, `www.${tagOf()}.example.com`);
    const tag = tagOf();
    const key = `synthvendor${tag}:synth${tag}`;
    // Org A runs the product (tech key = KEV fallback key; inserted as the fixture's observation), org B does not.
    await E.DB.prepare(`INSERT INTO asset_technologies (id, org_id, project_id, asset_id, product, name, version, source_engine, source_kind, first_seen_at, last_seen_at)
                        VALUES (?,?,?,?,?,?,NULL,'http_config','header:server',?,?)`).bind(uid('tec'), fxA.orgId, fxA.projects.p1, aA, key, 'Synth', nowIso(), nowIso()).run();
    const imported = await seedFinding(fxB, { asset: aB });
    const known = cveId(), fresh = cveId();
    await E.DB.prepare('UPDATE findings SET cve = ? WHERE id = ?').bind(known, imported).run();
    const etagSeen: (string | null)[] = [];
    let body = { catalogVersion: '2099.1', vulnerabilities: [
      { cveID: known, vendorProject: 'OtherVendor', product: 'Other', vulnerabilityName: 'Synthetic', dateAdded: today(), dueDate: today(), knownRansomwareCampaignUse: 'Unknown' },
    ] };
    net.route(KEV_URL, (req) => {
      etagSeen.push(req.headers.get('if-none-match'));
      const etag = `"v${body.vulnerabilities.length}"`;
      if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { etag } });
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', etag } });
    });
    const r1 = await syncKev(env());
    expect(r1.status).toBe('OK');
    expect((await E.DB.prepare('SELECT kev, intel_source FROM findings WHERE id = ?').bind(imported).first())).toMatchObject({ kev: 1 });
    const r2 = await syncKev(env());
    expect(r2.status).toBe('NOT_MODIFIED');
    expect(etagSeen.at(-1)).toBe('"v1"');
    // A new KEV entry for org A's product.
    body = { ...body, vulnerabilities: [...body.vulnerabilities,
      { cveID: fresh, vendorProject: `SynthVendor${tag}`, product: `Synth${tag}`, vulnerabilityName: 'Synthetic RCE', dateAdded: today(), dueDate: today(), knownRansomwareCampaignUse: 'Known' }] };
    const r3 = await syncKev(env());
    expect(r3.status).toBe('OK');
    expect(r3.kev_added).toContain(fresh);
    const evA = await events(fxA.orgId, 'intel.kev_added');
    expect(evA).toHaveLength(1);
    expect(JSON.parse(evA[0].data)).toMatchObject({ advisory_id: fresh, needs_verification: true, match_type: 'PRODUCT' });
    expect(await events(fxB.orgId, 'intel.kev_added')).toHaveLength(0);
    // Hosts contacted: the KEV host (+ DNS-over-HTTPS for its public-address check) only.
    const hosts = new Set(net.calls.map((c) => new URL(c.url).hostname));
    for (const h of hosts) expect(['www.cisa.gov', 'cloudflare-dns.com']).toContain(h);
    expect(net.unexpected).toEqual([]);
  });

  it('intel9: EPSS for CVEs we hold, OSV querybatch + details (version ranges), NVD skipped without a key and CPE ranges with one', async () => {
    const fx = await seedOrg('feeds');
    const a = await verifiedWeb(fx, `www.${tagOf()}.example.com`);
    const f = await seedFinding(fx, { asset: a });
    const held = cveId();
    await E.DB.prepare('UPDATE findings SET cve = ? WHERE id = ?').bind(held, f).run();
    net.route(EPSS_URL, (req) => {
      const cves = new URL(req.url).searchParams.get('cve')!.split(',');
      return Response.json({ status: 'OK', data: cves.map((c) => ({ cve: c, epss: c === held ? '0.42' : '0.01', percentile: '0.9', date: today() })) });
    });
    const e = await syncEpss(env());
    expect(e.status).toBe('OK');
    expect(await E.DB.prepare('SELECT epss FROM intel_advisories WHERE id = ?').bind(held).first()).toMatchObject({ epss: 0.42 });
    for (const c of net.calls.filter((x) => x.url.startsWith(EPSS_URL))) expect(new URL(c.url).searchParams.get('cve')!.split(',').length).toBeLessThanOrEqual(100);

    // OSV: Next.js 13.4.1 observed via X-Powered-By → querybatch → vuln details → VERSION match.
    await observeHttp(fx, a, { 'x-powered-by': 'Next.js 13.4.1' });
    const ghsa = `GHSA-${tagOf()}-test`;
    const osvCve = cveId();
    net.route(OSV_BATCH_URL, async (req) => {
      const b: any = await req.json();
      return Response.json({ results: b.queries.map((q: any) => (q.package.name === 'next' && q.version === '13.4.1' ? { vulns: [{ id: ghsa }] } : {})) });
    });
    net.route(`${OSV_VULN_URL}${ghsa}`, () => Response.json({ id: ghsa, summary: 'Synthetic SSRF in next', aliases: [osvCve], modified: nowIso(),
      affected: [{ package: { ecosystem: 'npm', name: 'next' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '13.0.0' }, { fixed: '13.5.0' }] }] }] }));
    const o = await syncOsv(env());
    expect(o.status).toBe('OK');
    const adv = await E.DB.prepare('SELECT id, aliases, affected FROM intel_advisories WHERE id = ?').bind(osvCve).first<any>();
    expect(JSON.parse(adv.aliases)).toContain(ghsa);
    expect(JSON.parse(adv.affected)).toEqual([{ product: 'nextjs', ecosystem: 'npm', package: 'next', ranges: [{ gte: '13.0.0', lt: '13.5.0' }] }]);
    const fs = await intelFindings(fx.orgId, a);
    expect(fs.find((x) => x.cve === osvCve)).toMatchObject({ confidence: 'MEDIUM', status: 'NEW' });
    const batchCall = net.calls.filter((c) => c.url === OSV_BATCH_URL);
    expect(batchCall.length).toBe(1);
    expect(batchCall[0].method).toBe('POST');

    // NVD: optional.
    expect((await syncNvd({ ...env(), NVD_API_KEY: undefined })).status).toBe('SKIPPED');
    expect(nvdAffected({ configurations: [{ nodes: [{ cpeMatch: [
      { vulnerable: true, criteria: 'cpe:2.3:a:apache:http_server:*:*:*:*:*:*:*:*', versionStartIncluding: '2.4.0', versionEndExcluding: '2.4.51' },
      { vulnerable: true, criteria: 'cpe:2.3:a:apache:http_server:2.2.1:*:*:*:*:*:*:*' },
      { vulnerable: true, criteria: 'cpe:2.3:a:apache:http_server:*:*:*:*:*:*:*:*' },
      { vulnerable: false, criteria: 'cpe:2.3:o:linux:linux_kernel:*:*:*:*:*:*:*:*' },
      { vulnerable: true, criteria: 'cpe:2.3:a:unknownvendor:thing:1.0:*:*:*:*:*:*:*' },
    ] }] }] })).toEqual([{ product: 'apache_http_server', ranges: [{ gte: '2.4.0', lt: '2.4.51' }, { eq: '2.2.1' }] }]);
    expect(osvAffected({ affected: [{ package: { ecosystem: 'npm', name: 'next' }, ranges: [{ type: 'GIT', events: [{ introduced: 'abc' }] }] }] })).toEqual([]);
    expect(net.unexpected).toEqual([]);
  });

  it('intel10: NVD with a key sends apiKey only to services.nvd.nist.gov and upgrades a product-only KEV match to a version decision', async () => {
    const fx = await seedOrg('nvd');
    const a = await verifiedWeb(fx, `www.${tagOf()}.example.com`);
    const id = cveId();
    // KEV advisory for the catalogue product "jetty" without ranges → product-only match first.
    await seedAdvisory(id, 'jetty', { kev: true, cvss: null });
    await observeHttp(fx, a, { server: 'Jetty(9.4.43.v20210629)' });
    // "Jetty(…)" has no slash → no version is parsed (honest), so seed the versioned observation the way nuclei would report it.
    await afterEngineIngest(env(), { orgId: fx.orgId, projectId: fx.projects.p1, assetId: a, runId: uid('run'), engineId: 'nuclei_safe',
      result: { status: 'SUCCEEDED', summary: {}, findings: [{ rule_id: 'NUCLEI-jetty-detect', evidence: [{ kind: 'TEXT', data: { template_id: 'jetty-detect', extracted: ['9.4.43'] } }] }] } });
    expect((await E.DB.prepare('SELECT match_type FROM intel_matches WHERE org_id = ? AND advisory_id = ?').bind(fx.orgId, id).first())).toMatchObject({ match_type: 'PRODUCT' });
    const seenKeys: (string | null)[] = [];
    net.route(NVD_URL, (req) => {
      seenKeys.push(req.headers.get('apikey'));
      if (new URL(req.url).searchParams.get('cveId') !== id) return Response.json({ vulnerabilities: [] });
      return Response.json({ vulnerabilities: [{ cve: { id, published: '2099-01-01T00:00:00', metrics: { cvssMetricV31: [{ cvssData: { baseScore: 7.5 } }] },
        configurations: [{ nodes: [{ cpeMatch: [{ vulnerable: true, criteria: 'cpe:2.3:a:eclipse:jetty:*:*:*:*:*:*:*:*', versionStartIncluding: '9.4.0', versionEndExcluding: '9.4.44' }] }] }] } }] });
    });
    const r = await syncNvd({ ...env(), NVD_API_KEY: 'test-only-nvd-key' });
    expect(r.status).toBe('OK');
    expect(seenKeys.length).toBeGreaterThan(0);
    expect(seenKeys.every((k) => k === 'test-only-nvd-key')).toBe(true);
    expect((await E.DB.prepare('SELECT match_type FROM intel_matches WHERE org_id = ? AND advisory_id = ?').bind(fx.orgId, id).first())).toMatchObject({ match_type: 'VERSION' });
    for (const c of net.calls) expect(['services.nvd.nist.gov', 'cloudflare-dns.com']).toContain(new URL(c.url).hostname);
  });

  it('intel11: cron sync is off in demo unless INTEL_FEEDS=true (existing test suites never reach the feeds)', async () => {
    expect(await runIntelCron({ ...env(), APP_ENV: 'demo', INTEL_FEEDS: undefined })).toEqual({ skipped: 'disabled' });
    expect(await runIntelCron({ ...env(), APP_ENV: 'production', INTEL_FEEDS: 'off' })).toEqual({ skipped: 'disabled' });
    expect(net.calls).toHaveLength(0);
  });
});

describe('S4 admin feed page', () => {
  it('intel12: status for any admin; sync now needs SUPERADMIN + step-up and is platform-audited', async () => {
    const sup = await createPlatformAdmin('SUPPORT');
    const su = await createPlatformAdmin('SUPERADMIN');
    const sSup = await adminLogin(sup.email);
    const sSu = await adminLogin(su.email);
    const st = okr(await adminApi(sSup, 'GET', '/api/admin/intel'), 200);
    expect(st.feeds.map((f: any) => f.id)).toEqual(expect.arrayContaining(['kev', 'epss', 'osv', 'nvd']));
    expectErr(await adminApi(sSup, 'POST', '/api/admin/intel/sync', { feed: 'nvd', reason: 'manual test' }), 403, 'forbidden');
    await E.DB.prepare('UPDATE admin_sessions SET step_up_at = NULL WHERE user_id = ?').bind(su.id).run();
    expectErr(await adminApi(sSu, 'POST', '/api/admin/intel/sync', { feed: 'nvd', reason: 'manual test' }), 403, 'step_up_required');
    const sSu2 = await adminLogin(su.email);
    const r = okr(await adminApi(sSu2, 'POST', '/api/admin/intel/sync', { feed: 'nvd', reason: 'manual test' }), 200);
    expect(r.results.nvd.status).toBe('SKIPPED');
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM platform_audit WHERE action = 'intel.sync' AND admin_user_id = ?`).bind(su.id).first<{ n: number }>();
    expect(aud!.n).toBe(1);
  });
});

describe('S4 tenant isolation + security news', () => {
  it('intel13: technologies, matches, news and posture never cross orgs; advisories are global', async () => {
    const fxA = await seedOrg('isoa');
    const fxB = await seedOrg('isob');
    const aA = await verifiedWeb(fxA, `www.${tagOf()}.example.com`);
    const prod = `synthiso${tagOf()}`;
    const cve = cveId();
    await seedAdvisory(cve, prod, { ranges: [{ lt: '5.0' }], kev: true, cvss: 9.8 });
    await observeHttp(fxA, aA, { server: `${prod}/4.1.0` });
    const sA = await tlogin(fxA.users.auditor.email);
    const sB = await tlogin(fxB.users.owner.email);
    const baseA = `/api/orgs/${fxA.orgId}`, baseB = `/api/orgs/${fxB.orgId}`;
    expect(okr(await tapi(sA, 'GET', `${baseA}/intel/technologies?asset_id=${aA}`), 200).items).toHaveLength(1);
    expect(okr(await tapi(sA, 'GET', `${baseA}/intel/matches`), 200).items.map((m: any) => m.advisory.id)).toEqual([cve]);
    // B asks for A's asset through its own org: nothing.
    expect(okr(await tapi(sB, 'GET', `${baseB}/intel/technologies?asset_id=${aA}`), 200).items).toEqual([]);
    expect(okr(await tapi(sB, 'GET', `${baseB}/intel/matches?asset_id=${aA}`), 200).items).toEqual([]);
    expectErr(await tapi(sB, 'GET', `${baseB}/posture/assets/${aA}`), 404);
    // B through A's org path: not a member.
    expectErr(await tapi(sB, 'GET', `${baseA}/intel/matches`), [403, 404]);
    // Advisory is global and readable by both; B sees no matches for it.
    expect(okr(await tapi(sB, 'GET', `${baseB}/intel/advisories/${cve}`), 200).matches).toEqual([]);
    expect(okr(await tapi(sA, 'GET', `${baseA}/intel/advisories/${cve}`), 200).matches).toHaveLength(1);
    // News: A sees it as relevant (matched), B only as general (not matched).
    const nA = okr(await tapi(sA, 'GET', `${baseA}/intel/news`), 200);
    expect(nA.relevant.find((x: any) => x.id === cve)).toMatchObject({ matched: true, match_type: 'VERSION' });
    const nB = okr(await tapi(sB, 'GET', `${baseB}/intel/news`), 200);
    expect(nB.relevant.find((x: any) => x.id === cve)).toBeUndefined();
    expect(nB.general.find((x: any) => x.id === cve)).toMatchObject({ matched: false });
    // Posture: B's org index knows nothing about A's findings.
    const pB = okr(await tapi(sB, 'GET', `${baseB}/posture`), 200);
    expect(JSON.stringify(pB)).not.toContain(aA);
    // Project-scoped engineer (p1) cannot see tech of a p2 asset.
    const p2asset = await seedAsset(fxA, `https://p2.${tagOf()}.example.com`, { type: 'WEB', project: fxA.projects.p2 });
    await seedVerified(fxA, p2asset, `p2.example.com`);
    await E.DB.prepare('UPDATE assets SET project_id = ? WHERE id = ?').bind(fxA.projects.p2, p2asset).run();
    await afterEngineIngest(env(), { orgId: fxA.orgId, projectId: fxA.projects.p2, assetId: p2asset, runId: uid('run'), engineId: 'http_config',
      result: { status: 'SUCCEEDED', summary: { tech: { headers: { server: `${prod}/4.0.0` } } }, findings: [] } });
    const sEng = await tlogin(fxA.users.engineerP1.email);
    const t = okr(await tapi(sEng, 'GET', `${baseA}/intel/technologies`), 200).items;
    expect(t.map((x: any) => x.asset_id)).not.toContain(p2asset);
    expect(okr(await tapi(sEng, 'GET', `${baseA}/intel/matches`), 200).items.map((x: any) => x.asset_id)).not.toContain(p2asset);
  });
});

describe('S4 posture index', () => {
  const asset = (id: string, type = 'WEB', o: Partial<PostureInput['assets'][0]> = {}) => ({ id, name: id, type, exposure: 'INTERNET', verification_status: 'VERIFIED', scope_status: 'IN_SCOPE', ...o });
  const run = (asset_id: string, engine_id: string, daysAgo = 1) => ({ asset_id, engine_id, finished_at: new Date(Date.parse(NOW) - daysAgo * 86400_000).toISOString(), run_id: `run_${asset_id}_${engine_id}` });
  const finding = (id: string, asset_id: string, o: Record<string, unknown> = {}) => ({ id, asset_id, title: id, severity: 'MEDIUM', confidence: 'HIGH', status: 'NEW', kev: 0,
    engine_id: 'http_config', category: 'WEB', verification_status: 'NONE', updated_at: NOW, source_health: 'OK', source_kind: 'ENGINE', ...o });
  const NOW = '2026-12-08T00:00:00.000Z';

  it('intel14: deterministic (same input, any order → identical result) with documented arithmetic', () => {
    const input: PostureInput = {
      assets: [asset('a1'), asset('a2')],
      runs: ['http_config', 'tls_scan', 'dns_hygiene', 'zap_baseline'].flatMap((e) => [run('a1', e), run('a2', e)]),
      findings: [finding('f1', 'a1', { severity: 'HIGH' }), finding('f2', 'a1', { severity: 'MEDIUM' }), finding('f3', 'a2', { severity: 'LOW', confidence: null })],
      imports: [],
    };
    const r1 = computePosture(input, NOW);
    const shuffled: PostureInput = { ...input, assets: [...input.assets].reverse(), findings: [...input.findings].reverse(), runs: [...input.runs].reverse() };
    expect(computePosture(shuffled, NOW)).toEqual(r1);
    const wc = r1.categories.find((c) => c.key === 'WEB_CONFIG')!;
    // penalties: HIGH 20·0.9·1 = 18; MEDIUM 8·0.9 = 7.2; LOW 2·0.6 = 1.2 → 18 + 3.6 + 0.3 = 21.9 → 78.1
    expect(wc.score).toBe(78.1);
    expect(r1.categories.find((c) => c.key === 'EMAIL')!.status).toBe('NOT_APPLICABLE');   // no DOMAIN asset
    expect(r1.categories.find((c) => c.key === 'API')!.status).toBe('NOT_APPLICABLE');
    // WEB_CONFIG 20, TLS 15, DNS 10, WEB_APP 15 applicable and all assessed → coverage 1.
    expect(r1.coverage).toBe(1);
    expect(r1.aggregate).toBe(Math.round(((20 * 78.1 + 15 * 100 + 10 * 100 + 15 * 100) / 60) * 10) / 10);
    expect(r1.label.en).toContain('not proof');
  });

  it('intel15: missing / stale / failed coverage → Not assessed, never "good"; aggregate needs ≥ 60 % weight; gate rule caps', () => {
    const none = computePosture({ assets: [asset('a1')], runs: [], findings: [], imports: [] }, NOW);
    expect(none.aggregate).toBeNull();
    expect(none.insufficient).toBe(true);
    expect(none.categories.filter((c) => c.status !== 'NOT_APPLICABLE').every((c) => c.status === 'NOT_ASSESSED' && c.score === null)).toBe(true);
    expect(none.next_actions.some((a) => a.kind === 'run_scan')).toBe(true);
    const stale = computePosture({ assets: [asset('a1')], runs: [run('a1', 'http_config', 30)], findings: [], imports: [] }, NOW);
    expect(stale.categories.find((c) => c.key === 'WEB_CONFIG')!.status).toBe('NOT_ASSESSED');
    // Only WEB_CONFIG (20 of 60) assessed → below 60 % → no aggregate.
    const partial = computePosture({ assets: [asset('a1')], runs: [run('a1', 'http_config')], findings: [], imports: [] }, NOW);
    expect(partial.categories.find((c) => c.key === 'WEB_CONFIG')!.score).toBe(100);
    expect(partial.aggregate).toBeNull();
    // Unverified / out-of-scope assets are excluded and counted.
    const ex = computePosture({ assets: [asset('a1', 'WEB', { verification_status: 'UNVERIFIED' }), asset('a2', 'WEB', { scope_status: 'OUT_OF_SCOPE' })], runs: [], findings: [], imports: [] }, NOW);
    expect(ex.excluded_assets).toEqual({ unverified: 1, out_of_scope: 1 });
    expect(ex.next_actions.some((a) => a.kind === 'verify_ownership')).toBe(true);
    // Gate: one CRITICAL (HIGH confidence) caps the category at 40 and the aggregate at 40 + 30.
    const all = ['http_config', 'tls_scan', 'dns_hygiene', 'zap_baseline'].map((e) => run('a1', e));
    const gated = computePosture({ assets: [asset('a1')], runs: all, findings: [finding('c1', 'a1', { severity: 'CRITICAL', engine_id: 'nuclei_safe', category: 'WEB' })], imports: [] }, NOW);
    const wa = gated.categories.find((c) => c.key === 'WEB_APP')!;
    expect(wa).toMatchObject({ gated: true, score: 40 });
    expect(gated.aggregate).toBeLessThanOrEqual(70);
    expect(gated.next_actions[0]).toMatchObject({ kind: 'fix_critical', finding_id: 'c1' });
    // KEV multiplies; accepted risk is excluded from penalties; product-only intel (INFO) costs nothing.
    const kev = computePosture({ assets: [asset('a1')], runs: all, findings: [
      finding('k1', 'a1', { severity: 'HIGH', kev: 1, engine_id: 'intel_match', category: 'INTEL', confidence: 'MEDIUM' }),
      finding('r1', 'a1', { severity: 'HIGH', status: 'RISK_ACCEPTED', engine_id: 'zap_baseline' }),
      finding('p1', 'a1', { severity: 'INFO', engine_id: 'intel_match', category: 'INTEL', confidence: 'LOW' }),
    ], imports: [] }, NOW);
    const wk = kev.categories.find((c) => c.key === 'WEB_APP')!;
    expect(wk.score).toBe(Math.round((100 - 20 * 0.6 * 1.5) * 10) / 10);
    expect(wk.accepted_risk).toBe(1);
    // Imported findings from an ERROR source do not count.
    const imp = computePosture({ assets: [asset('r', 'REPOSITORY', { verification_status: 'UNVERIFIED' })], runs: [], imports: [{ asset_id: 'r', finished_at: NOW, import_id: 'i1' }],
      findings: [finding('x1', 'r', { engine_id: null, severity: 'CRITICAL', source_health: 'ERROR' })] }, NOW);
    expect(imp.categories.find((c) => c.key === 'SUPPLY_CHAIN')).toMatchObject({ status: 'ASSESSED', score: 100 });
    expect(CATALOG.length).toBeGreaterThan(10);
  });

  it('intel16: API — org + asset posture, label, snapshot history and Simple/Advanced preference (audited, per user)', async () => {
    const fx = await seedOrg('post');
    const a = await verifiedWeb(fx, `www.${tagOf()}.example.com`);
    const s = await tlogin(fx.users.analyst.email);
    const base = `/api/orgs/${fx.orgId}`;
    const p = okr(await tapi(s, 'GET', `${base}/posture`), 200);
    expect(p.label.vi).toContain('không phải bằng chứng an toàn');
    expect(p.method_version).toBe('v1.1');
    const pa = okr(await tapi(s, 'GET', `${base}/posture/assets/${a}`), 200);
    expect(pa).toMatchObject({ asset_id: a, applicable: true });
    const { snapshotPostures } = await import('../worker/lib/posture');
    expect(await snapshotPostures(E.DB, nowIso(), 10, fx.orgId)).toBe(1);
    expect(await snapshotPostures(E.DB, nowIso(), 10, fx.orgId)).toBe(0); // immutable, once per day
    const h = okr(await tapi(s, 'GET', `${base}/posture/history`), 200);
    expect(h.items).toHaveLength(1);
    const eng = await tlogin(fx.users.engineerP1.email);
    expect(okr(await tapi(eng, 'GET', `${base}/posture/history`), 200)).toMatchObject({ items: [], reason: 'project_scoped' });
    expect(okr(await tapi(s, 'GET', `${base}/posture/prefs`), 200)).toEqual({ ui_mode: 'SIMPLE' });
    okr(await tapi(s, 'PUT', `${base}/posture/prefs`, { ui_mode: 'ADVANCED' }), 200);
    expect(okr(await tapi(s, 'GET', `${base}/posture/prefs`), 200)).toEqual({ ui_mode: 'ADVANCED' });
    expect(okr(await tapi(eng, 'GET', `${base}/posture/prefs`), 200)).toEqual({ ui_mode: 'SIMPLE' });
    expectErr(await tapi(s, 'PUT', `${base}/posture/prefs`, { ui_mode: 'EXPERT' }), 422);
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'user.preference'`).bind(fx.orgId).first<{ n: number }>();
    expect(aud!.n).toBe(1);
  });
});

describe('S4 matching on demand', () => {
  it('intel17: matchAsset is a no-op for archived assets and other orgs', async () => {
    const fx = await seedOrg('noop');
    const other = await seedOrg('noop2');
    const a = await verifiedWeb(fx, `www.${tagOf()}.example.com`);
    expect(await matchAsset(env(), other.orgId, a)).toMatchObject({ version: 0, product: 0 });
    await E.DB.prepare('UPDATE assets SET archived_at = ? WHERE id = ?').bind(nowIso(), a).run();
    expect(await matchAsset(env(), fx.orgId, a)).toMatchObject({ version: 0, product: 0 });
  });
});
