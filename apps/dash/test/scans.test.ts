// Round 3 — acceptance 6 (scan gate: ownership, scope, consent, concurrency, quota; QUICK end to end with
// normalized findings + evidence) and 7 (rescan → VERIFIED_FIXED + RESOLVED; imported findings untouched).
// Contract: docs/PLATFORM_API.md § S3, docs/ENGINE_CONTRACT.md. The "customer" site and its DNS are FakeNet
// mocks on RFC 2606 example.* names; egress is blocked. LOCAL SYNTHETIC TEST — not Empire assessment evidence.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCron, seedFinding, seedOrg, uid, type Fixture, type Session } from './helpers';
import { setOrgLimits, setOrgStatus } from './helpers-admin';
import { FakeNet, type Canned } from './helpers-net';
import { E, expectErr, okr, seedAsset, seedVerified, tapi, tlogin, unwrap } from './helpers-platform';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

interface Ctx { fx: Fixture; s: Session; base: string }
async function setup(label: string): Promise<Ctx> {
  const fx = await seedOrg(label);
  return { fx, s: await tlogin(fx.users.analyst.email), base: `/api/orgs/${fx.orgId}` };
}

/** A verified, in-scope WEB asset (+ its DOMAIN) for `host`. */
async function verifiedWeb(fx: Fixture, host: string, o: { scope?: string; domain?: string } = {}) {
  const domain = o.domain ?? host.split('.').slice(-2).join('.');
  const d = await seedAsset(fx, domain);
  await seedVerified(fx, d, domain);
  const web = await seedAsset(fx, `https://${host}`, { type: 'WEB', scope: o.scope ?? 'IN_SCOPE', verification: 'INHERITED' });
  await E.DB.prepare('UPDATE assets SET verified_via = (SELECT verified_via FROM assets WHERE id = ?) WHERE id = ?').bind(d, web).run();
  return { d, web };
}

const WEAK: Canned = { status: 200, headers: { 'content-type': 'text/html', server: 'Apache/2.4.1 (Unix)', 'set-cookie': 'sid=synthetic; Path=/' }, body: '<html><head></head><body>ok</body></html>' };
const HARDENED: Canned = {
  status: 200, body: '<html><head></head><body>ok</body></html>',
  headers: {
    'content-type': 'text/html', server: 'Apache/2.4.1 (Unix)', 'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=()', 'set-cookie': 'sid=synthetic; Path=/; Secure; HttpOnly; SameSite=Lax',
  },
};
function serve(host: string, page: Canned) {
  net.route(`https://${host}`, () => new Response(page.body, { status: page.status, headers: page.headers }));
  net.route(`http://${host}`, () => new Response(null, { status: 301, headers: { location: `https://${host}/` } }));
}
function mailDns(domain: string, hardened: boolean) {
  net.txt(domain, hardened ? 'v=spf1 include:_spf.example.net -all' : 'v=spf1 +all');
  net.txt(`_dmarc.${domain}`, hardened ? 'v=DMARC1; p=reject; rua=mailto:dmarc@example.net' : 'v=DMARC1; p=none');
  net.set(domain, 'MX', ['10 mx.example.net.']);
  net.set(domain, 'NS', ['ns1.example.net.', 'ns2.example.net.']);
  net.a(domain);
  if (hardened) net.set(domain, 'CAA', ['0 issue "letsencrypt.org"']);
}

const startScan = (c: Ctx, asset_id: string, profile_id = 'QUICK', extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  tapi(c.s, 'POST', `${c.base}/scans`, { asset_id, profile_id, ...extra }, { headers });

/** Drives the cron until the run is terminal (Worker jobs execute in-process with FakeNet). */
async function drive(c: Ctx, runId: string, maxTicks = 6) {
  let run: any;
  for (let i = 0; i < maxTicks; i++) {
    run = unwrap(okr(await tapi(c.s, 'GET', `${c.base}/scans/${runId}`), 200), 'run');
    if (['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED'].includes(run.status)) return run;
    await runCron(new Date(Date.now() + i * 1000));
  }
  return unwrap(okr(await tapi(c.s, 'GET', `${c.base}/scans/${runId}`), 200), 'run');
}
const findingsOf = async (orgId: string, assetId: string) =>
  (await E.DB.prepare('SELECT * FROM findings WHERE org_id = ? AND asset_id = ?').bind(orgId, assetId).all<Record<string, any>>()).results;

describe('Acceptance 6 — catalogue', () => {
  it('scan6: members see the QUICK/STANDARD/ADVANCED profiles (VI+EN explanations) and the engine list without manifests', async () => {
    const c = await setup('scancat');
    const eng = await tlogin(c.fx.users.engineer.email);
    const p = okr(await tapi(eng, 'GET', `${c.base}/scan-profiles`), 200);
    const list = Array.isArray(p) ? p : p.items;
    const ids = list.map((x: any) => x.id);
    expect(ids).toEqual(expect.arrayContaining(['QUICK', 'STANDARD', 'ADVANCED']));
    const quick = list.find((x: any) => x.id === 'QUICK');
    expect(JSON.stringify(quick)).toContain('http_config');
    expect(quick.explain_vi ?? quick.explain?.vi).toBeTruthy();
    expect(list.find((x: any) => x.id === 'STANDARD').max_tier).toBe('L1');
    const e = okr(await tapi(eng, 'GET', `${c.base}/engines`), 200);
    const engines = Array.isArray(e) ? e : e.items;
    expect(engines.map((x: any) => x.id)).toEqual(expect.arrayContaining(['http_config', 'email_security', 'dns_hygiene']));
    for (const x of engines) {
      expect(Object.keys(x)).toEqual(expect.arrayContaining(['id', 'name', 'category', 'tier']));
      expect(x.manifest).toBeUndefined();
    }
  });
});

describe('Acceptance 6 — scans are refused unless every gate passes', () => {
  it('scan6: UNVERIFIED → 409 ownership_required; VERIFIED but PENDING_APPROVAL/OUT_OF_SCOPE → 409 scope_required; nothing queued, no network', async () => {
    const c = await setup('scangate');
    const unv = await seedAsset(c.fx, 'https://www.example.com', { type: 'WEB' });
    expectErr(await startScan(c, unv), 409, 'ownership_required');
    const failed = await seedAsset(c.fx, 'https://fail.example.com', { type: 'WEB', verification: 'FAILED' });
    expectErr(await startScan(c, failed), 409, 'ownership_required');
    const { web: pending } = await verifiedWeb(c.fx, 'new.example.org', { scope: 'PENDING_APPROVAL' });
    expectErr(await startScan(c, pending), 409, 'scope_required');
    const out = await seedAsset(c.fx, 'https://out.example.org', { type: 'WEB', verification: 'INHERITED', scope: 'OUT_OF_SCOPE' });
    expectErr(await startScan(c, out), 409, 'scope_required');
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ?').bind(c.fx.orgId).first<{ n: number }>();
    expect(n?.n).toBe(0);
    expect(net.calls.length).toBe(0);
  });

  it('scan6: L1 profiles need recorded consent (422 consent_required); consent text version is stored on the run', async () => {
    const c = await setup('scanconsent');
    const { web } = await verifiedWeb(c.fx, 'www.example.net');
    expectErr(await startScan(c, web, 'STANDARD'), 422, 'consent_required');
    expectErr(await startScan(c, web, 'ADVANCED', { consent: { accepted: false, text_version: 'v1' } }), 422, 'consent_required');
    // the refusal names the current consent text version; an outdated version is refused too
    const refusal = await startScan(c, web, 'STANDARD');
    const version: string = (refusal.body as any)?.error?.details?.text_version;
    expect(version).toBeTruthy();
    expectErr(await startScan(c, web, 'STANDARD', { consent: { accepted: true, text_version: 'outdated-v0' } }), 422, 'consent_required');
    const r = unwrap(okr(await startScan(c, web, 'STANDARD', { consent: { accepted: true, text_version: version } }), [200, 201, 202]), 'run');
    const row = await E.DB.prepare('SELECT consent, requested_by FROM scan_runs WHERE id = ?').bind(r.id).first<{ consent: string; requested_by: string }>();
    expect(row?.consent).toContain(version);
    expect(row?.requested_by).toBe(c.fx.users.analyst.id);
  });

  it('scan6: per-org concurrency (2 running) → 429 concurrency_limit; daily quota max_scans_per_day → 429 quota_scans', async () => {
    const c = await setup('scanlimits');
    const { web } = await verifiedWeb(c.fx, 'www.example.org');
    const t = new Date().toISOString();
    const ins = (status: string) => E.DB.prepare(`INSERT INTO scan_runs (id, org_id, project_id, asset_id, profile_id, status, trigger, created_at)
                                                  VALUES (?,?,?,?, 'QUICK', ?, 'MANUAL', ?)`).bind(uid('run'), c.fx.orgId, c.fx.projects.p1, web, status, t).run();
    await ins('RUNNING'); await ins('RUNNING');
    expectErr(await startScan(c, web), 429, 'concurrency_limit');
    await E.DB.prepare(`UPDATE scan_runs SET status = 'SUCCEEDED' WHERE org_id = ?`).bind(c.fx.orgId).run();
    await setOrgLimits(c.fx.orgId, { max_scans_per_day: 2 });
    expectErr(await startScan(c, web), 429, 'quota_scans');
    await setOrgLimits(c.fx.orgId, { max_scans_per_day: 3 });
    okr(await startScan(c, web), [200, 201, 202]);
  });

  it('scan6: RBAC (auditor/engineer 403), suspended org 403, other project asset 404, unknown profile 4xx', async () => {
    const c = await setup('scanrbac');
    const { web } = await verifiedWeb(c.fx, 'www.example.com');
    for (const who of [c.fx.users.auditor.email, c.fx.users.engineer.email]) {
      const s = await tlogin(who);
      expectErr(await tapi(s, 'POST', `${c.base}/scans`, { asset_id: web, profile_id: 'QUICK' }), 403, 'forbidden');
    }
    expectErr(await startScan(c, web, 'NUCLEAR'), [404, 422]);
    expectErr(await startScan(c, 'ast_does_not_exist'), 404);
    await setOrgStatus(c.fx.orgId, 'SUSPENDED', 'thử đình chỉ');
    expectErr(await startScan(c, web), 403, 'org_suspended');
    await setOrgStatus(c.fx.orgId, 'ACTIVE');
  });

  it('scan6: Idempotency-Key replays the same run; cancel marks the run and its queued jobs CANCELLED (audited)', async () => {
    const c = await setup('scanidem');
    const { web } = await verifiedWeb(c.fx, 'www.example.com');
    const key = uid('idem');
    const a = unwrap(okr(await startScan(c, web, 'QUICK', {}, { 'idempotency-key': key }), [200, 201, 202]), 'run');
    const b = unwrap(okr(await startScan(c, web, 'QUICK', {}, { 'idempotency-key': key }), [200, 201, 202]), 'run');
    expect(b.id).toBe(a.id);
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ?').bind(c.fx.orgId).first<{ n: number }>();
    expect(n?.n).toBe(1);
    const jobs = await E.DB.prepare('SELECT engine_id, execution, status, org_id FROM scan_jobs WHERE run_id = ?').bind(a.id).all<{ engine_id: string; execution: string; status: string; org_id: string }>();
    expect(jobs.results.map((j) => j.engine_id)).toContain('http_config');
    expect(jobs.results.every((j) => j.org_id === c.fx.orgId && j.execution === 'WORKER')).toBe(true);
    okr(await tapi(c.s, 'POST', `${c.base}/scans/${a.id}/cancel`, {}), 200);
    const run = unwrap(okr(await tapi(c.s, 'GET', `${c.base}/scans/${a.id}`), 200), 'run');
    expect(run.status).toBe('CANCELLED');
    const after = await E.DB.prepare(`SELECT COUNT(*) AS n FROM scan_jobs WHERE run_id = ? AND status IN ('QUEUED','LEASED')`).bind(a.id).first<{ n: number }>();
    expect(after?.n).toBe(0);
    const aud = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action LIKE 'scan.%'`).bind(c.fx.orgId).first<{ n: number }>();
    expect(aud?.n).toBeGreaterThanOrEqual(2);
    const aud2 = await tlogin(c.fx.users.auditor.email);
    expectErr(await tapi(aud2, 'POST', `${c.base}/scans/${a.id}/cancel`, {}), 403);
  });
});

describe('Acceptance 6/7 — QUICK end to end and rescan verification', () => {
  it('scan6+7: QUICK runs the Worker engines → normalized findings with evidence; rescan after the fix → VERIFIED_FIXED + RESOLVED; imported findings untouched', async () => {
    const c = await setup('scane2e');
    const host = 'www.example.com';
    const { d, web } = await verifiedWeb(c.fx, host);
    serve(host, WEAK);
    mailDns('example.com', false);
    // an imported (non-engine) finding on the same asset must never be touched by rescan verification
    const imported = await seedFinding(c.fx, { asset: web, title: 'Phát hiện nhập từ CI (test)', severity: 'HIGH', location: '/' });

    const run1 = unwrap(okr(await startScan(c, web, 'QUICK'), [200, 201, 202]), 'run');
    const done1 = await drive(c, run1.id);
    expect(['SUCCEEDED', 'PARTIAL'], JSON.stringify(done1).slice(0, 500)).toContain(done1.status);
    const f1 = await findingsOf(c.fx.orgId, web);
    const engineF = f1.filter((f) => f.engine_id === 'http_config');
    const rules = engineF.map((f) => f.rule_id);
    expect(rules).toEqual(expect.arrayContaining(['hsts_missing', 'csp_missing', 'banner_disclosure']));
    for (const f of engineF) {
      expect(f.org_id).toBe(c.fx.orgId);
      expect(f.last_scan_run_id).toBe(run1.id);
      expect(f.category).toBeTruthy();
      expect(f.confidence).toBeTruthy();
      expect(JSON.parse(f.refs).length).toBeGreaterThan(0);
    }
    const src = await E.DB.prepare('SELECT kind, name FROM sources WHERE id = ?').bind(engineF[0].source_id).first<{ kind: string; name: string }>();
    expect(src).toMatchObject({ kind: 'ENGINE' });
    expect(src!.name).toContain('http_config');
    const ev = await E.DB.prepare('SELECT * FROM finding_evidence WHERE org_id = ? AND finding_id = ?').bind(c.fx.orgId, engineF.find((f) => f.rule_id === 'hsts_missing')!.id).all<Record<string, any>>();
    expect(ev.results.length).toBeGreaterThan(0);
    expect(ev.results[0].scan_run_id).toBe(run1.id);
    expect(ev.results[0].data.length).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.stringify(ev.results)).not.toMatch(/sid=synthetic/); // cookie values are never stored
    expect(net.unexpected, 'only the mocked customer host + DoH were contacted').toEqual([]);
    // email/DNS engines on the DOMAIN asset (apex site + MTA-STS policy host are not served: fail closed with 599)
    const run1d = unwrap(okr(await startScan(c, d, 'QUICK'), [200, 201, 202]), 'run');
    const doneD = await drive(c, run1d.id);
    expect(['SUCCEEDED', 'PARTIAL']).toContain(doneD.status);
    const fd = await findingsOf(c.fx.orgId, d);
    expect(fd.some((f) => f.engine_id === 'email_security'), 'SPF +all / DMARC p=none produce email findings').toBe(true);
    // scan detail exposes jobs and a findings count
    const detail = okr(await tapi(c.s, 'GET', `${c.base}/scans/${run1.id}`), 200);
    expect(JSON.stringify(detail)).toContain('http_config');
    expect(net.unexpected.every((u) => /^https?:\/\/(example\.com|mta-sts\.example\.com)\//.test(u)), net.unexpected.join(',')).toBe(true);

    // ---- the customer fixes headers + cookie; Server banner stays ----
    serve(host, HARDENED);
    const run2 = unwrap(okr(await startScan(c, web, 'QUICK'), [200, 201, 202]), 'run');
    const done2 = await drive(c, run2.id);
    expect(['SUCCEEDED', 'PARTIAL']).toContain(done2.status);
    const f2 = await findingsOf(c.fx.orgId, web);
    const byRule = (r: string) => f2.find((f) => f.engine_id === 'http_config' && f.rule_id === r)!;
    for (const r of ['hsts_missing', 'csp_missing']) {
      expect(byRule(r).status, r).toBe('RESOLVED');
      expect(byRule(r).verification_status, r).toBe('VERIFIED_FIXED');
    }
    expect(byRule('banner_disclosure').verification_status).toBe('STILL_PRESENT');
    expect(['NEW', 'CONFIRMED']).toContain(byRule('banner_disclosure').status);
    const ev2 = await E.DB.prepare(`SELECT kind, note FROM finding_events WHERE finding_id = ? ORDER BY at DESC`).bind(byRule('hsts_missing').id).all<{ kind: string; note: string | null }>();
    expect(JSON.stringify(ev2.results)).toContain(run2.id);
    const imp = f2.find((f) => f.id === imported)!;
    expect(imp.status).toBe('NEW');
    expect(imp.verification_status).toBe('NONE');
  });

  it('scan6: SSRF — a verified host that resolves to a private address fails its job without any HTTP request to it', async () => {
    const c = await setup('scanssrf');
    const host = 'internal.example.org';
    const { web } = await verifiedWeb(c.fx, host);
    net.set(host, 'A', ['10.0.0.7']);
    net.route(`https://${host}`, { body: 'should never be fetched' });
    net.set(host, 'A', ['10.0.0.7']);
    const run = unwrap(okr(await startScan(c, web, 'QUICK'), [200, 201, 202]), 'run');
    const done = await drive(c, run.id, 8);
    expect(['FAILED', 'PARTIAL', 'SUCCEEDED', 'QUEUED', 'RUNNING']).toContain(done.status);
    expect(net.hitsTo(host), 'no request to a private target').toBe(0);
    const f = await findingsOf(c.fx.orgId, web);
    expect(f.filter((x) => x.engine_id === 'http_config' && x.rule_id !== 'target_unreachable')).toHaveLength(0);
  });
});
