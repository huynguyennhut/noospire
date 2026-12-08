// Round 3 — acceptance 9: every new table/endpoint is tenant-isolated (404 for other orgs' objects, lists never
// leak) and project-scoped members cannot reach other projects. Also: plane separation for the new admin routes.
// Objects of org B are created as fixtures in D1. LOCAL SYNTHETIC TEST — not Empire assessment evidence.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyDemoSeed, login, seedOrg, uid, type Fixture, type Session } from './helpers';
import { adminApi } from './helpers-admin';
import { FakeNet } from './helpers-net';
import { E, expectErr, okr, seedAsset, seedVerified, tapi, tlogin } from './helpers-platform';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

interface Objs { domain: string; sub: string; api: string; web: string; own: string; run: string; job: string; p2web: string; p2run: string }
async function objects(fx: Fixture): Promise<Objs> {
  const t = new Date().toISOString();
  const domain = await seedAsset(fx, 'example.com');
  const own = await seedVerified(fx, domain, 'example.com');
  const sub = await seedAsset(fx, 'pending.example.com', { type: 'SUBDOMAIN', scope: 'PENDING_APPROVAL', parent: domain, discoveredBy: 'ct_discovery', verification: 'INHERITED' });
  const api = await seedAsset(fx, 'https://api.example.com', { type: 'API', verification: 'INHERITED' });
  const web = await seedAsset(fx, 'https://www.example.com', { type: 'WEB', verification: 'INHERITED' });
  const p2web = await seedAsset(fx, 'https://p2.example.com', { type: 'WEB', verification: 'INHERITED', project: fx.projects.p2 });
  await E.DB.prepare(`INSERT INTO api_endpoints (id, org_id, asset_id, method, path, created_at) VALUES (?,?,?,?,?,?)`).bind(uid('ep'), fx.orgId, api, 'GET', '/v1/secret-endpoint', t).run();
  const mkRun = async (asset: string, project: string) => {
    const run = uid('run'), job = uid('job');
    await E.DB.batch([
      E.DB.prepare(`INSERT INTO scan_runs (id, org_id, project_id, asset_id, profile_id, status, trigger, created_at) VALUES (?,?,?,?, 'QUICK', 'QUEUED', 'MANUAL', ?)`).bind(run, fx.orgId, project, asset, t),
      E.DB.prepare(`INSERT INTO scan_jobs (id, run_id, org_id, engine_id, execution, status, input, available_at, created_at) VALUES (?,?,?, 'http_config', 'WORKER', 'CANCELLED', '{}', ?, ?)`).bind(job, run, fx.orgId, t, t),
    ]);
    return { run, job };
  };
  const { run, job } = await mkRun(web, fx.projects.p1);
  const { run: p2run } = await mkRun(p2web, fx.projects.p2);
  return { domain, sub, api, web, own, run, job, p2web, p2run };
}

let A: Fixture, B: Fixture;
let oa: Objs, ob: Objs;
let sa: Session;   // org A owner (in-process)
beforeAll(async () => {
  A = await seedOrg('t3a');
  B = await seedOrg('t3b');
  oa = await objects(A);
  ob = await objects(B);
  sa = await tlogin(A.users.owner.email);
});

describe('Acceptance 9 — cross-tenant isolation of round-3 endpoints', () => {
  it('tenancy9: org A member gets 404 on every org B route (non-member)', async () => {
    const b = `/api/orgs/${B.orgId}`;
    const calls: [string, string, unknown?][] = [
      ['GET', `${b}/ownership`], ['POST', `${b}/ownership`, { asset_id: ob.domain, method: 'DNS_TXT' }], ['POST', `${b}/ownership/${ob.own}/check`, {}],
      ['DELETE', `${b}/ownership/${ob.own}`], ['POST', `${b}/discovery/run`, { asset_id: ob.domain }], ['GET', `${b}/scope/pending`],
      ['POST', `${b}/scope/decide`, { asset_ids: [ob.sub], decision: 'IN_SCOPE' }], ['GET', `${b}/assets/${ob.api}/endpoints`],
      ['POST', `${b}/assets/${ob.api}/openapi`, { openapi: '3.0.0', info: { title: 'x', version: '1' }, paths: {} }],
      ['GET', `${b}/scans`], ['GET', `${b}/scans/${ob.run}`], ['POST', `${b}/scans`, { asset_id: ob.web, profile_id: 'QUICK' }],
      ['POST', `${b}/scans/${ob.run}/cancel`, {}], ['GET', `${b}/scan-profiles`], ['GET', `${b}/engines`],
    ];
    for (const [m, p, body] of calls) expectErr(await tapi(sa, m, p, body), 404);
    expect(net.calls.length, 'no network for refused calls').toBe(0);
  });

  it('tenancy9: org B object ids under org A path are 404 and change nothing', async () => {
    const a = `/api/orgs/${A.orgId}`;
    const calls: [string, string, unknown?][] = [
      ['POST', `${a}/ownership`, { asset_id: ob.domain, method: 'DNS_TXT' }],
      ['POST', `${a}/ownership/${ob.own}/check`, {}], ['DELETE', `${a}/ownership/${ob.own}`],
      ['POST', `${a}/discovery/run`, { asset_id: ob.domain }],
      ['POST', `${a}/scope/decide`, { asset_ids: [ob.sub], decision: 'IN_SCOPE' }],
      ['GET', `${a}/assets/${ob.api}/endpoints`],
      ['POST', `${a}/assets/${ob.api}/openapi`, { openapi: '3.0.0', info: { title: 'x', version: '1' }, paths: { '/x': { get: {} } } }],
      ['GET', `${a}/scans/${ob.run}`], ['POST', `${a}/scans/${ob.run}/cancel`, {}],
      ['POST', `${a}/scans`, { asset_id: ob.web, profile_id: 'QUICK' }],
    ];
    for (const [m, p, body] of calls) expectErr(await tapi(sa, m, p, body), 404);
    expect((await E.DB.prepare('SELECT status FROM ownership_verifications WHERE id = ?').bind(ob.own).first<{ status: string }>())?.status).toBe('VERIFIED');
    expect((await E.DB.prepare('SELECT scope_status FROM assets WHERE id = ?').bind(ob.sub).first<{ scope_status: string }>())?.scope_status).toBe('PENDING_APPROVAL');
    expect((await E.DB.prepare('SELECT status FROM scan_runs WHERE id = ?').bind(ob.run).first<{ status: string }>())?.status).toBe('QUEUED');
    const n = await E.DB.prepare('SELECT COUNT(*) AS n FROM api_endpoints WHERE asset_id = ?').bind(ob.api).first<{ n: number }>();
    expect(n?.n).toBe(1);
    expect(net.calls.length).toBe(0);
  });

  it('tenancy9: org A lists never contain org B rows (ownership, scope queue, scans, endpoints)', async () => {
    const a = `/api/orgs/${A.orgId}`;
    const own = JSON.stringify(okr(await tapi(sa, 'GET', `${a}/ownership`), 200));
    expect(own).toContain(oa.own);
    expect(own).not.toContain(ob.own);
    const pend = JSON.stringify(okr(await tapi(sa, 'GET', `${a}/scope/pending`), 200));
    expect(pend).toContain(oa.sub);
    expect(pend).not.toContain(ob.sub);
    const scans = JSON.stringify(okr(await tapi(sa, 'GET', `${a}/scans`), 200));
    expect(scans).toContain(oa.run);
    expect(scans).not.toContain(ob.run);
    expect(scans).not.toContain(B.orgId);
    const filtered = JSON.stringify(okr(await tapi(sa, 'GET', `${a}/scans?asset_id=${ob.web}`), 200));
    expect(filtered).not.toContain(ob.run);
    const eps = JSON.stringify(okr(await tapi(sa, 'GET', `${a}/assets/${oa.api}/endpoints`), 200));
    expect(eps).toContain('/v1/secret-endpoint');
    const all = JSON.stringify(okr(await tapi(sa, 'GET', `${a}/assets?size=100`), 200));
    for (const id of [ob.domain, ob.sub, ob.api, ob.web]) expect(all).not.toContain(id);
  });

  it('tenancy9: an engineer restricted to project p1 cannot see p2 scans or p2 ownership (404 / filtered)', async () => {
    const e1 = await tlogin(A.users.engineerP1.email);
    const a = `/api/orgs/${A.orgId}`;
    expectErr(await tapi(e1, 'GET', `${a}/scans/${oa.p2run}`), 404);
    const list = JSON.stringify(okr(await tapi(e1, 'GET', `${a}/scans`), 200));
    expect(list).toContain(oa.run);
    expect(list).not.toContain(oa.p2run);
    const p2own = await seedVerified(A, oa.p2web, 'p2.example.com', 'HTTP_FILE');
    const own = JSON.stringify(okr(await tapi(e1, 'GET', `${a}/ownership`), 200));
    expect(own).not.toContain(p2own);
  });

  it('tenancy9: tenant sessions get 401 on the new admin routes; admin cookies 401 on the runner/tenant APIs', async () => {
    const tenant = await login(A.users.owner.email);
    for (const p of ['/api/admin/engines', '/api/admin/runners', '/api/admin/jobs', '/api/admin/mail-outbox']) {
      expectErr(await adminApi(tenant, 'GET', p), 401);
    }
    const r = await tapi(tenant, 'POST', '/api/runner/v1/lease', { engines: ['tls_scan'], max: 1 });
    expect(r.status).toBe(401);
  });
});

describe('Round 3 demo seed (scripts/seed-demo.mjs)', () => {
  it('seed3: verified demo domains (synthetic proof), PENDING_APPROVAL subdomains, one completed QUICK run with engine findings + evidence; admins not TOTP-enrolled; idempotent', async () => {
    await applyDemoSeed();
    await applyDemoSeed(); // idempotent
    const q = <T = any>(sql: string, ...b: unknown[]) => E.DB.prepare(sql).bind(...b).all<T>().then((r) => r.results);
    for (const [org, domain, sub] of [['org_demo_empire', 'empire-demo.test', 3], ['org_demo_minhan', 'minhan-demo.test', 2]] as const) {
      const d = (await q(`SELECT * FROM assets WHERE org_id = ? AND type = 'DOMAIN'`, org))[0];
      expect(d.identifier).toBe(domain);
      expect(d.verification_status).toBe('VERIFIED');
      const own = (await q(`SELECT * FROM ownership_verifications WHERE id = ?`, d.verified_via))[0];
      expect(own).toMatchObject({ org_id: org, status: 'VERIFIED', method: 'DNS_TXT', hostname: domain });
      expect(own.token).toContain('synthetic');
      const web = await q(`SELECT verification_status FROM assets WHERE org_id = ? AND type IN ('WEB','API')`, org);
      expect(web.every((x: any) => x.verification_status === 'INHERITED')).toBe(true);
      const pend = await q(`SELECT * FROM assets WHERE org_id = ? AND scope_status = 'PENDING_APPROVAL'`, org);
      expect(pend).toHaveLength(sub);
      expect(pend.every((x: any) => x.type === 'SUBDOMAIN' && x.discovered_by === 'ct_discovery' && x.identifier.endsWith(`.${domain}`))).toBe(true);
    }
    const run = (await q(`SELECT * FROM scan_runs WHERE org_id = 'org_demo_empire'`));
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ profile_id: 'QUICK', status: 'SUCCEEDED' });
    const jobs = await q(`SELECT status FROM scan_jobs WHERE run_id = ?`, run[0].id);
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    expect(jobs.every((j: any) => j.status === 'SUCCEEDED')).toBe(true);
    const f = await q(`SELECT f.id, s.kind FROM findings f JOIN sources s ON s.id = f.source_id WHERE f.last_scan_run_id = ?`, run[0].id);
    expect(f.length).toBe(3);
    expect(f.every((x: any) => x.kind === 'ENGINE')).toBe(true);
    const ev = await q(`SELECT COUNT(*) AS n FROM finding_evidence WHERE scan_run_id = ?`, run[0].id);
    expect(ev[0].n).toBe(3);
    const adm = await q(`SELECT totp_enabled_at, totp_secret_enc FROM platform_admins WHERE user_id IN ('usr_demo_noospire_admin','usr_demo_noospire_support')`);
    expect(adm).toHaveLength(2);
    expect(adm.every((x: any) => x.totp_enabled_at === null && x.totp_secret_enc === null)).toBe(true);
    expect(await q('PRAGMA foreign_key_check')).toEqual([]);
    // the analyst sees the run through the API; Minh An's analyst does not
    const an = await tlogin('analyst@empire-demo.test', E.DEMO_PASSWORD);
    expect(JSON.stringify(okr(await tapi(an, 'GET', '/api/orgs/org_demo_empire/scans'), 200))).toContain(run[0].id);
    const ma = await tlogin('analyst@minhan-demo.test', E.DEMO_PASSWORD);
    expectErr(await tapi(ma, 'GET', `/api/orgs/org_demo_empire/scans/${run[0].id}`), 404);
    expectErr(await tapi(ma, 'GET', `/api/orgs/org_demo_minhan/scans/${run[0].id}`), 404);
  });
});
