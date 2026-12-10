// Round 3 — acceptance 8 (runner API: leases only advertised engines, completion bound to the job's org/asset,
// lease ownership, expired-lease requeue, payload caps) and 10 (admin: engine registry, runners with a
// one-time token, jobs retry/cancel, step-up + platform audit). Contract: PLATFORM_API.md § S3, ENGINE_CONTRACT.md.
// No runner process runs here: the test plays the runner over HTTP with synthetic results.
// LOCAL SYNTHETIC TEST — not Empire assessment evidence.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { api, login, raw, runCron, seedOrg, uid, type Fixture, type Session } from './helpers';
import { memberContext } from '../worker/lib/telegram/link';
import { gatherReportData } from '../worker/lib/report-data';
import { decryptString } from '../worker/lib/crypto';
import { evidenceData } from '../worker/lib/engine-ingest';
import { adminApi, adminLogin, createPlatformAdmin, platformAuditRows } from './helpers-admin';
import { FakeNet } from './helpers-net';
import { E, sha, engineFinding, expectErr, manifest, okr, runnerApi, seedAsset, seedVerified, tapi, tlogin, unwrap } from './helpers-platform';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

let sa: Session;   // SUPERADMIN, MFA + step-up done (fixture)
let sp: Session;   // SUPPORT
beforeAll(async () => {
  sa = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'rnsuper')).email);
  sp = await adminLogin((await createPlatformAdmin('SUPPORT', 'rnsupport')).email);
});

/** Runner fixture straight in D1 (token format + sha256 per routes/runner-api.ts), so acceptance 8 does not depend on the admin routes. */
async function createRunner(name = `runner-${uid('r').slice(-6)}`): Promise<{ id: string; token: string }> {
  const B32 = 'abcdefghijkmnpqrstuvwxyz23456789';
  const rnd = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => B32[b % 32]).join('');
  const prefix = rnd(8);
  const token = `nrn_${prefix}_${rnd(40)}`;
  const id = uid('rnr');
  await E.DB.prepare(`INSERT INTO runners (id, name, token_hash, token_prefix, engines, created_at) VALUES (?,?,?,?, '[]', ?)`)
    .bind(id, name, await sha(token), prefix, new Date().toISOString()).run();
  return { id, token };
}
/** Runner created through the admin API (acceptance 10: token shown once). */
async function createRunnerViaAdmin(name = `runner-${uid('r').slice(-6)}`): Promise<{ id: string; token: string }> {
  const b = okr(await adminApi(sa, 'POST', '/api/admin/runners', { name }), [200, 201]);
  const token: string = b.token ?? b.runner?.token;
  expect(token).toMatch(/^nrn_[a-z0-9]+_[a-z0-9]+$/);
  return { id: b.id ?? b.runner?.id, token };
}
const heartbeat = (token: string, engines: string[], over: Record<string, Record<string, unknown>> = {}) =>
  runnerApi(token, 'POST', '/heartbeat', { version: 'qa3-synthetic-1.0', engines: engines.map((e) => manifest(e, over[e] ?? {})) });
const lease = async (token: string, engines: string[], max = 4) => {
  const b = okr(await runnerApi(token, 'POST', '/lease', { engines, max }), 200);
  return (Array.isArray(b) ? b : b.jobs ?? b.items ?? []) as any[];
};

interface Org { fx: Fixture; s: Session; base: string; web: string; host: string }
async function orgWithVerifiedWeb(label: string, host = 'www.example.com'): Promise<Org> {
  const fx = await seedOrg(label);
  const domain = host.split('.').slice(-2).join('.');
  const d = await seedAsset(fx, domain);
  await seedVerified(fx, d, domain);
  const web = await seedAsset(fx, `https://${host}`, { type: 'WEB', verification: 'INHERITED' });
  return { fx, s: await tlogin(fx.users.analyst.email), base: `/api/orgs/${fx.orgId}`, web, host };
}
let consentVersion = '';
async function standardRun(o: Org): Promise<string> {
  if (!consentVersion) {
    const p = okr(await tapi(o.s, 'GET', `${o.base}/scan-profiles`), 200);
    consentVersion = p.consent?.text_version ?? '';
  }
  const b = okr(await tapi(o.s, 'POST', `${o.base}/scans`, { asset_id: o.web, profile_id: 'STANDARD', consent: { accepted: true, text_version: consentVersion } }), [200, 201, 202]);
  return unwrap(b, 'run').id;
}
const jobRow = (id: string) => E.DB.prepare('SELECT * FROM scan_jobs WHERE id = ?').bind(id).first<Record<string, any>>();
const complete = (token: string, jobId: string, body: Record<string, unknown>) => runnerApi(token, 'POST', `/jobs/${jobId}/complete`, body);

// Runner engines registered once per file (heartbeat upserts the registry).
let base: { id: string; token: string };
beforeAll(async () => {
  base = await createRunner('qa3-base');
  okr(await heartbeat(base.token, ['tls_scan', 'zap_baseline', 'nuclei_safe']), [200, 204]);
});

describe('Acceptance 8 — runner authentication and registration', () => {
  it('runner8: no/invalid/disabled token → 401; no session cookie accepted', async () => {
    expectErr(await runnerApi(null, 'POST', '/lease', { engines: ['tls_scan'], max: 1 }), 401);
    expectErr(await runnerApi('nrn_aaaaaaaa_' + 'b'.repeat(40), 'POST', '/lease', { engines: ['tls_scan'], max: 1 }), 401);
    expectErr(await runnerApi('nst_aaaaaaaa_' + 'b'.repeat(40), 'POST', '/heartbeat', { version: 'x', engines: [] }), 401);
    const r = await createRunner();
    okr(await heartbeat(r.token, ['tls_scan']), [200, 204]);
    await E.DB.prepare('UPDATE runners SET disabled_at = ? WHERE id = ?').bind(new Date().toISOString(), r.id).run();
    expectErr(await runnerApi(r.token, 'POST', '/lease', { engines: ['tls_scan'], max: 1 }), 401);
  });

  it('runner8: heartbeat upserts engine_registry/engine_versions with execution RUNNER; destructive or WORKER-claiming manifests are rejected', async () => {
    const reg = await E.DB.prepare(`SELECT id, execution, current_version FROM engine_registry WHERE id IN ('tls_scan','zap_baseline')`).all<{ id: string; execution: string; current_version: string }>();
    expect(reg.results).toHaveLength(2);
    for (const x of reg.results) { expect(x.execution).toBe('RUNNER'); expect(x.current_version).toBe('1.0.0+test'); }
    const v = await E.DB.prepare(`SELECT COUNT(*) AS n FROM engine_versions WHERE engine_id = 'tls_scan' AND version = '1.0.0+test'`).first<{ n: number }>();
    expect(v?.n).toBe(1);
    const r = await createRunner();
    const bad = await heartbeat(r.token, ['evil_wiper'], { evil_wiper: { destructive: true } });
    const reg2 = await E.DB.prepare(`SELECT id FROM engine_registry WHERE id = 'evil_wiper'`).first();
    expect(bad.status >= 400 || !reg2, `destructive manifest must not register: ${bad.status} ${bad.text.slice(0, 200)}`).toBe(true);
    // a runner cannot overwrite a Worker engine
    await heartbeat(r.token, ['http_config']);
    const hc = await E.DB.prepare(`SELECT execution FROM engine_registry WHERE id = 'http_config'`).first<{ execution: string }>();
    expect(hc?.execution).toBe('WORKER');
    const bad2 = await heartbeat(r.token, ['Bad-ID!']);
    expect(bad2.status >= 400 || !(await E.DB.prepare(`SELECT id FROM engine_registry WHERE id = 'Bad-ID!'`).first())).toBe(true);
  });
});

describe('Acceptance 8 — leasing and completion', () => {
  it('runner8: a runner leases only engines it advertised; job input carries allow_hosts/resolved_policy/limits for the job asset', async () => {
    const o = await orgWithVerifiedWeb('rnlease');
    const runId = await standardRun(o);
    const jobs = (await E.DB.prepare(`SELECT engine_id, execution FROM scan_jobs WHERE run_id = ?`).bind(runId).all<{ engine_id: string; execution: string }>()).results;
    expect(jobs.filter((j) => j.execution === 'RUNNER').map((j) => j.engine_id).sort()).toEqual(['tls_scan', 'zap_baseline']);
    const onlyTls = await createRunner();
    okr(await heartbeat(onlyTls.token, ['tls_scan']), [200, 204]);
    // asks for an engine it never advertised → nothing
    expect(await lease(onlyTls.token, ['zap_baseline'])).toHaveLength(0);
    const got = (await lease(onlyTls.token, ['tls_scan', 'zap_baseline'])).filter((j) => j.run_id === runId || true);
    const mine = got.filter((j: any) => (j.engine_id ?? j.engine) === 'tls_scan');
    expect(got.every((j: any) => (j.engine_id ?? j.engine) === 'tls_scan')).toBe(true);
    expect(mine.length).toBeGreaterThan(0);
    const job = mine.find((j: any) => j.input?.allow_hosts?.includes(o.host)) ?? mine[0];
    expect(job.input.allow_hosts).toEqual([o.host]);
    expect(job.input.limits).toBeTruthy();
    expect(job.input.resolved_policy ?? job.input.resolvedPolicy).toBeTruthy();
    const row = await jobRow(job.id);
    expect(row?.status).toBe('LEASED');
    expect(row?.leased_by).toBe(onlyTls.id);
    expect(JSON.stringify(job)).not.toMatch(/password_hash|token_hash/);
  });

  it('runner8: completion maps findings to the job org/asset only; another runner cannot complete it; payload-supplied org/asset are ignored; evidence redacted + capped', async () => {
    const A = await orgWithVerifiedWeb('rncompa', 'www.example.net');
    const B = await orgWithVerifiedWeb('rncompb', 'www.example.org');
    const runA = await standardRun(A);
    await standardRun(B);
    const r1 = await createRunner(); okr(await heartbeat(r1.token, ['zap_baseline']), [200, 204]);
    const r2 = await createRunner(); okr(await heartbeat(r2.token, ['zap_baseline']), [200, 204]);
    // drain until r1 holds A's zap job and r2 holds B's (queue is shared across orgs)
    const held1 = await lease(r1.token, ['zap_baseline'], 4);
    const held2 = await lease(r2.token, ['zap_baseline'], 4);
    const all0 = [...held1.map((j) => ({ j, t: r1.token })), ...held2.map((j) => ({ j, t: r2.token }))];
    const rows = await Promise.all(all0.map(async (x) => ({ ...x, row: await jobRow(x.j.id) })));
    const aJob = rows.find((x) => x.row?.run_id === runA)!;
    const bJob = rows.find((x) => x.row?.org_id === B.fx.orgId)!;
    expect(aJob && bJob, 'both orgs have a leased zap job').toBeTruthy();
    const other = aJob.t === r1.token ? r2.token : r1.token;
    // another runner (holding another org's job) cannot complete A's job
    expectErr(await complete(other, aJob.j.id, { status: 'SUCCEEDED', findings: [engineFinding('x1')], summary: {} }), [403, 404, 409]);
    expect((await jobRow(aJob.j.id))?.status).toBe('LEASED');
    // the holder completes; payload tries to redirect findings to org B's asset
    const bigEvidence = 'A'.repeat(40 * 1024);
    const res = await complete(aJob.t, aJob.j.id, {
      status: 'SUCCEEDED', summary: { requests: 12, duration_ms: 3400 },
      org_id: B.fx.orgId, asset_id: B.web,
      findings: [
        engineFinding('zap-10038', { org_id: B.fx.orgId, asset_id: B.web, evidence: [{ kind: 'HEADER', data: { header: 'authorization', observed: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxYTMifQ.c2lnbmF0dXJl' } }] }),
        engineFinding('zap-10020', { evidence: [{ kind: 'TEXT', data: { text: bigEvidence } }] }),
        engineFinding('zap-10024', { evidence: [{ kind: 'TEXT', data: { url: 'https://www.example.net/khoa-hoc/k9-1718000000000', note: '[REDACTED:email]' },
          full: { url: 'https://www.example.net/khoa-hoc/k9-1718000000000', note: 'alice@example.com', more: 'password=hunter2secret' } }] }),
      ],
    });
    okr(res, [200, 202, 204]);
    expect((await jobRow(aJob.j.id))?.status).toBe('SUCCEEDED');
    const fA = (await E.DB.prepare(`SELECT * FROM findings WHERE engine_id = 'zap_baseline' AND org_id = ?`).bind(A.fx.orgId).all<Record<string, any>>()).results;
    expect(fA.length).toBe(3);
    expect(fA.every((f) => f.asset_id === A.web)).toBe(true);
    const fB = (await E.DB.prepare(`SELECT COUNT(*) AS n FROM findings WHERE org_id = ? AND engine_id = 'zap_baseline'`).bind(B.fx.orgId).first<{ n: number }>());
    expect(fB?.n).toBe(0);
    const ev = (await E.DB.prepare(`SELECT data, org_id FROM finding_evidence WHERE finding_id IN (${fA.map(() => '?').join(',')})`).bind(...fA.map((f) => f.id)).all<{ data: string; org_id: string }>()).results;
    expect(ev.length).toBeGreaterThan(0);
    expect(ev.every((e) => e.org_id === A.fx.orgId)).toBe(true);
    expect(JSON.stringify(ev)).not.toContain('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxYTMifQ');
    for (const e of ev) expect(e.data.length).toBeLessThanOrEqual(16 * 1024 + 256);
    // Real data: sealed at rest, shown only in the technical PDF an owner or administrator asks for; secrets never.
    const full = (await E.DB.prepare('SELECT data, data_full FROM finding_evidence WHERE org_id = ? AND data_full IS NOT NULL').bind(A.fx.orgId).all<{ data: string; data_full: string }>()).results;
    expect(full.length).toBe(1);
    expect(full[0].data).toContain('k9-1718000000000');
    expect(JSON.stringify(full)).not.toMatch(/alice@example|hunter2/);
    const mc = (await memberContext(E.DB, A.fx.users.owner.id, A.fx.orgId))!;
    const at = { nowIso: new Date().toISOString() };
    const masked = JSON.stringify(await gatherReportData(E.DB, mc.org, 'TECHNICAL', {}, at));
    const real = JSON.stringify(await gatherReportData(E.DB, mc.org, 'TECHNICAL', {}, { ...at, reveal: (x) => decryptString(env as any, x, `evidence:${A.fx.orgId}`) }));
    expect(masked).not.toContain('alice@example.com');
    expect(real).toContain('alice@example.com');
    expect(real).not.toContain('hunter2secret');
    const owner = await login(A.fx.users.owner.email);
    const base = `/api/orgs/${A.fx.orgId}/reports`;
    const made = await api(owner, 'POST', base, { kind: 'TECHNICAL', format: 'PDF', sensitive: true });
    expect(made.status, made.text).toBe(201);
    expect((await api(owner, 'GET', base)).body.items[0].sensitive).toBe(true);
    expect((await api(owner, 'POST', base, { kind: 'TECHNICAL', format: 'CSV', sensitive: true })).status).toBe(422);
    // Passwords, tokens, cookies: only after the platform administrator allows it, and no longer once it is turned off.
    const everything = { kind: 'TECHNICAL', format: 'PDF', secrets: true };
    const allow = (enabled: boolean) => adminApi(sa, 'PATCH', `/api/admin/orgs/${A.fx.orgId}/evidence-unmasked`, { enabled, reason: 'synthetic test' });
    expect((await api(owner, 'POST', base, everything)).status).toBe(403);
    expect((await adminApi(sp, 'PATCH', `/api/admin/orgs/${A.fx.orgId}/evidence-unmasked`, { enabled: true })).status).toBe(403);
    okr(await allow(true), [200]);
    const all = await api(owner, 'POST', base, everything);
    expect(all.status, all.text).toBe(201);
    const get = () => raw(`${base}/${all.body.id}/download`, { headers: { cookie: owner.cookie } });
    expect((await get()).status).toBe(200);
    okr(await allow(false), [200]);
    expect((await get()).status).toBe(403);
    expect(evidenceData({ note: 'password=hunter2secret' }, 'ALL')).toContain('hunter2secret');
    expect(evidenceData({ note: 'password=hunter2secret', k: 'nrn_abc_def123' }, 'PERSONAL')).not.toMatch(/hunter2secret|nrn_abc/);
    expect(evidenceData({ k: 'nrn_abc_def123' }, 'ALL')).not.toContain('nrn_abc');
    await E.DB.prepare("UPDATE memberships SET role = 'ANALYST' WHERE user_id = ? AND org_id = ?").bind(A.fx.users.owner.id, A.fx.orgId).run();
    expect((await api(owner, 'POST', base, { kind: 'TECHNICAL', format: 'PDF', sensitive: true })).status).toBe(403);
    expect((await raw(`${base}/${made.body.id}/download`, { headers: { cookie: owner.cookie } })).status).toBe(403);
    // completing twice is refused
    expectErr(await complete(aJob.t, aJob.j.id, { status: 'SUCCEEDED', findings: [], summary: {} }), [404, 409]);
    // B's job is untouched
    expect((await jobRow(bJob.j.id))?.status).toBe('LEASED');
  });

  it('runner8: an expired lease returns to QUEUED; another runner can take it; the old holder can no longer complete', async () => {
    const o = await orgWithVerifiedWeb('rnexpire', 'app.example.com');
    const runId = await standardRun(o);
    const r1 = await createRunner(); okr(await heartbeat(r1.token, ['tls_scan']), [200, 204]);
    const r2 = await createRunner(); okr(await heartbeat(r2.token, ['tls_scan']), [200, 204]);
    let held = (await lease(r1.token, ['tls_scan'], 4));
    let mine = (await Promise.all(held.map((j) => jobRow(j.id)))).find((x) => x?.run_id === runId);
    expect(mine, 'r1 leased the tls job of this run').toBeTruthy();
    await E.DB.prepare('UPDATE scan_jobs SET lease_expires_at = ? WHERE id = ?').bind(new Date(Date.now() - 60_000).toISOString(), mine!.id).run();
    await runCron();
    const after = await jobRow(mine!.id);
    expect(after?.status).toBe('QUEUED');
    expect(after?.leased_by ?? null).toBeNull();
    // requeued with retry backoff (available_at in the future); simulate the backoff elapsing
    await E.DB.prepare('UPDATE scan_jobs SET available_at = ? WHERE id = ?').bind(new Date(Date.now() - 1000).toISOString(), mine!.id).run();
    held = await lease(r2.token, ['tls_scan'], 4);
    expect(held.map((j) => j.id)).toContain(mine!.id);
    expect((await jobRow(mine!.id))?.leased_by).toBe(r2.id);
    expectErr(await complete(r1.token, mine!.id, { status: 'SUCCEEDED', findings: [engineFinding('stale')], summary: {} }), [403, 404, 409]);
    okr(await complete(r2.token, mine!.id, { status: 'SUCCEEDED', findings: [], summary: {} }), [200, 202, 204]);
  });

  it('runner8: oversized completion payloads are refused (413) and progress needs the lease', async () => {
    const o = await orgWithVerifiedWeb('rncap', 'cap.example.org');
    const runId = await standardRun(o);
    const r = await createRunner(); okr(await heartbeat(r.token, ['zap_baseline']), [200, 204]);
    const held = await lease(r.token, ['zap_baseline'], 4);
    const job = (await Promise.all(held.map((j) => jobRow(j.id)))).find((x) => x?.run_id === runId)!;
    expect(job).toBeTruthy();
    const many = Array.from({ length: 3000 }, (_, i) => engineFinding(`f${i}`, { description: 'x'.repeat(4000) }));
    const big = await complete(r.token, job.id, { status: 'SUCCEEDED', findings: many, summary: {} });
    expect([413, 422], big.text.slice(0, 200)).toContain(big.status);
    expect((await jobRow(job.id))?.status).toBe('LEASED');
    const other = await createRunner(); okr(await heartbeat(other.token, ['zap_baseline']), [200, 204]);
    expectErr(await runnerApi(other.token, 'POST', `/jobs/${job.id}/progress`, { message: 'x', percent: 10 }), [403, 404, 409]);
    okr(await runnerApi(r.token, 'POST', `/jobs/${job.id}/progress`, { message: 'đang chạy', percent: 10 }), [200, 202, 204]);
    const progress = JSON.parse((await jobRow(job.id))!.progress);
    expect(progress).toMatchObject({ message: 'đang chạy', percent: 10 });
    expect(Date.parse(progress.at)).toBeGreaterThan(0);
    okr(await runnerApi(r.token, 'POST', `/jobs/${job.id}/progress`, { message: 'token=synthetic-secret-value', percent: 20 }), [200, 202, 204]);
    expect((await jobRow(job.id))!.progress).not.toContain('synthetic-secret-value');
  });
});

describe('Acceptance 10 — admin engines, runners, jobs (step-up + audit)', () => {
  it('admin10: registry list/detail with manifest + versions; SUPPORT reads but cannot toggle; disable needs step-up, is audited and stops new jobs', async () => {
    const list = okr(await adminApi(sp, 'GET', '/api/admin/engines'), 200);
    const items = Array.isArray(list) ? list : list.items;
    expect(items.map((x: any) => x.id)).toEqual(expect.arrayContaining(['http_config', 'tls_scan']));
    const det = okr(await adminApi(sp, 'GET', '/api/admin/engines/tls_scan'), 200);
    expect(JSON.stringify(det)).toContain('1.0.0+test');
    expect(JSON.stringify(det)).toContain('noospire.engine-result/v1');
    expectErr(await adminApi(sp, 'POST', '/api/admin/engines/tls_scan/disable', { reason: 'thử' }), 403);
    // step-up required
    const fresh = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'rnnostep')).email);
    await E.DB.prepare('UPDATE admin_sessions SET step_up_at = NULL WHERE user_id = (SELECT id FROM users WHERE email = ?)').bind(fresh.email).run();
    expectErr(await adminApi(fresh, 'POST', '/api/admin/engines/tls_scan/disable', { reason: 'thử step-up' }), 403, 'step_up_required');
    expectErr(await adminApi(fresh, 'POST', '/api/admin/runners', { name: 'no-step-up' }), 403, 'step_up_required');
    okr(await adminApi(sa, 'POST', '/api/admin/engines/tls_scan/disable', { reason: 'bảo trì (thử nghiệm)' }), 200);
    expect((await E.DB.prepare(`SELECT enabled FROM engine_registry WHERE id = 'tls_scan'`).first<{ enabled: number }>())?.enabled).toBe(0);
    expect((await platformAuditRows('engine.disable', { objectId: 'tls_scan' })).length + (await platformAuditRows('engine.toggle', { objectId: 'tls_scan' })).length).toBeGreaterThan(0);
    const o = await orgWithVerifiedWeb('rndisabled', 'off.example.com');
    const runId = await standardRun(o);
    const engines = (await E.DB.prepare('SELECT engine_id FROM scan_jobs WHERE run_id = ?').bind(runId).all<{ engine_id: string }>()).results.map((x) => x.engine_id);
    expect(engines).not.toContain('tls_scan');
    okr(await adminApi(sa, 'POST', '/api/admin/engines/tls_scan/enable', { reason: 'bật lại (thử nghiệm)' }), 200);
  });

  it('admin10: runner token is shown once; lists never expose token or hash; create/disable audited', async () => {
    const r = await createRunnerViaAdmin('qa3-once');
    okr(await heartbeat(r.token, ['tls_scan']), [200, 204]);
    const list = okr(await adminApi(sa, 'GET', '/api/admin/runners'), 200);
    const txt = JSON.stringify(list);
    expect(txt).toContain(r.id);
    expect(txt).not.toContain(r.token);
    expect(txt).not.toMatch(/token_hash/);
    const row = await E.DB.prepare('SELECT token_hash FROM runners WHERE id = ?').bind(r.id).first<{ token_hash: string }>();
    expect(row?.token_hash).not.toBe(r.token);
    expect(txt).not.toContain(row!.token_hash);
    expect((await platformAuditRows('runner.create', { objectId: r.id })).length).toBe(1);
    expect(JSON.stringify(await platformAuditRows('runner.create', { objectId: r.id }))).not.toContain(r.token);
    expectErr(await adminApi(sp, 'POST', '/api/admin/runners', { name: 'support-cannot' }), 403);
    expectErr(await adminApi(sp, 'POST', `/api/admin/runners/${r.id}/disable`, { reason: 'support không được' }), 403);
    okr(await adminApi(sa, 'POST', `/api/admin/runners/${r.id}/disable`, { reason: 'thử vô hiệu hoá' }), 200);
    expectErr(await runnerApi(r.token, 'POST', '/lease', { engines: ['tls_scan'], max: 1 }), 401);
    expect((await platformAuditRows('runner.disable', { objectId: r.id })).length).toBe(1);
  });

  it('admin10: jobs list filters by status; DEAD jobs can be retried, queued jobs cancelled; both audited; SUPPORT read-only', async () => {
    const o = await orgWithVerifiedWeb('rnjobs', 'jobs.example.net');
    const runId = await standardRun(o);
    const jobs = (await E.DB.prepare(`SELECT id, engine_id FROM scan_jobs WHERE run_id = ? ORDER BY engine_id`).bind(runId).all<{ id: string; engine_id: string }>()).results;
    const dead = jobs[0].id, cancel = jobs[1].id;
    await E.DB.prepare(`UPDATE scan_jobs SET status = 'DEAD', attempts = max_attempts, error = 'synthetic failure' WHERE id = ?`).bind(dead).run();
    const l = okr(await adminApi(sp, 'GET', '/api/admin/jobs?status=DEAD'), 200);
    const li = Array.isArray(l) ? l : l.items;
    expect(li.map((x: any) => x.id)).toContain(dead);
    expect(li.every((x: any) => x.status === 'DEAD')).toBe(true);
    expect(JSON.stringify(l)).not.toMatch(/evidence|recommendation/);
    expectErr(await adminApi(sp, 'POST', `/api/admin/jobs/${dead}/retry`, {}), 403);
    okr(await adminApi(sa, 'POST', `/api/admin/jobs/${dead}/retry`, { reason: 'thử lại (thử nghiệm)' }), 200);
    expect((await jobRow(dead))?.status).toBe('QUEUED');
    okr(await adminApi(sa, 'POST', `/api/admin/jobs/${cancel}/cancel`, { reason: 'huỷ (thử nghiệm)' }), 200);
    expect((await jobRow(cancel))?.status).toBe('CANCELLED');
    expect((await platformAuditRows('job.retry', { objectId: dead })).length).toBe(1);
    expect((await platformAuditRows('job.cancel', { objectId: cancel })).length).toBe(1);
    // retrying a non-DEAD job is a conflict
    expectErr(await adminApi(sa, 'POST', `/api/admin/jobs/${cancel}/retry`, {}), [409, 422]);
  });
});

describe('Rescan verification needs explicit coverage (integrator regression)', () => {
  // A time-boxed crawler (ZAP) that simply did not reach a page must not "verify" a fix.
  it('rescan8: absence without summary.covered_rules never auto-resolves; covered rules do', async () => {
    const o = await orgWithVerifiedWeb('rncover', 'www.example.info');
    const r = await createRunner(); okr(await heartbeat(r.token, ['zap_baseline']), [200, 204]);
    const runZap = async (body: Record<string, unknown>) => {
      const runId = await standardRun(o);
      const jobs = await lease(r.token, ['zap_baseline'], 4);
      const mine = (await Promise.all(jobs.map(async (j) => ({ j, row: await jobRow(j.id) })))).find((x) => x.row?.run_id === runId)!;
      expect(mine, 'leased this run\'s zap job').toBeTruthy();
      okr(await complete(r.token, mine.j.id, body), [200, 202, 204]);
      okr(await tapi(o.s, 'POST', `${o.base}/scans/${runId}/cancel`), [200, 202, 204, 409]); // free the concurrency slot
    };
    const st = async () => Object.fromEntries((await E.DB.prepare(
      `SELECT rule_id, status, verification_status FROM findings WHERE org_id = ? AND engine_id = 'zap_baseline'`,
    ).bind(o.fx.orgId).all<{ rule_id: string; status: string; verification_status: string }>()).results.map((f) => [f.rule_id.replace('synthetic/', ''), f]));

    await runZap({ status: 'SUCCEEDED', summary: {}, findings: [engineFinding('cov-a'), engineFinding('cov-b')] });
    expect(Object.keys(await st()).sort()).toEqual(['cov-a', 'cov-b']);

    await runZap({ status: 'SUCCEEDED', summary: {}, findings: [] });             // no coverage claim
    let s = await st();
    expect(s['cov-a'].status).not.toBe('RESOLVED');
    expect(s['cov-b'].status).not.toBe('RESOLVED');

    await runZap({ status: 'SUCCEEDED', summary: { covered_rules: ['synthetic/cov-a'] }, findings: [] });
    s = await st();
    expect(s['cov-a']).toMatchObject({ status: 'RESOLVED', verification_status: 'VERIFIED_FIXED' });
    expect(s['cov-b'].status).not.toBe('RESOLVED');
  });
});
