// S4 — remediation workflow: tasks (SLA due dates, assignment events, roles), check requests and
// "Yêu cầu kiểm tra lại / Request re-check" through the orchestrator gates (ownership, scope, consent, quota,
// concurrency, roles). The customer site is a FakeNet mock on RFC 2606 names. LOCAL SYNTHETIC TEST.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFinding, seedOrg, uid, type Fixture, type Session } from './helpers';
import { setOrgLimits, setOrgStatus } from './helpers-admin';
import { FakeNet, type Canned } from './helpers-net';
import { E, expectErr, okr, seedAsset, seedVerified, tagOf, tapi, tlogin } from './helpers-platform';
import { runWorkerJobs } from '../worker/lib/orchestrator';
import { settleRechecks } from '../worker/lib/remediation';

let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => { net.restore(); });

const WEAK: Canned = { status: 200, headers: { 'content-type': 'text/html', server: 'nginx' }, body: '<html><head></head><body>ok</body></html>' };
const HARDENED: Canned = {
  status: 200, body: '<html><head></head><body>ok</body></html>',
  headers: { 'content-type': 'text/html', server: 'nginx', 'strict-transport-security': 'max-age=63072000; includeSubDomains', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=()' },
};
function serve(host: string, page: () => Canned) {
  net.route(`https://${host}`, () => { const p = page(); return new Response(p.body, { status: p.status, headers: p.headers }); });
  net.route(`http://${host}`, () => new Response(null, { status: 301, headers: { location: `https://${host}/` } }));
}

interface Ctx { fx: Fixture; base: string; analyst: Session; host: string; asset: string }
async function setup(label: string): Promise<Ctx> {
  const fx = await seedOrg(label);
  const host = `www.${tagOf()}.example.com`;
  const asset = await seedAsset(fx, `https://${host}`, { type: 'WEB' });
  await seedVerified(fx, asset, host);
  return { fx, base: `/api/orgs/${fx.orgId}`, analyst: await tlogin(fx.users.analyst.email), host, asset };
}

/** QUICK scan over FakeNet, driven in-process; returns the http_config hsts_missing finding id. */
async function scanForHsts(c: Ctx): Promise<string> {
  const run = okr(await tapi(c.analyst, 'POST', `${c.base}/scans`, { asset_id: c.asset, profile_id: 'QUICK' }), 201).run;
  for (let i = 0; i < 4; i++) {
    await runWorkerJobs(E as any, 20_000);
    const st = (await E.DB.prepare('SELECT status FROM scan_runs WHERE id = ?').bind(run.id).first<{ status: string }>())!.status;
    if (!['QUEUED', 'RUNNING'].includes(st)) break;
  }
  const f = await E.DB.prepare(`SELECT id FROM findings WHERE org_id = ? AND asset_id = ? AND rule_id = 'hsts_missing'`).bind(c.fx.orgId, c.asset).first<{ id: string }>();
  expect(f, 'hsts_missing finding').toBeTruthy();
  return f!.id;
}
const events = async (orgId: string, kind: string) =>
  (await E.DB.prepare('SELECT * FROM notification_events WHERE org_id = ? AND kind = ? ORDER BY created_at').bind(orgId, kind).all<Record<string, any>>()).results;
const auditN = async (orgId: string, action: string) =>
  (await E.DB.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = ?').bind(orgId, action).first<{ n: number }>())!.n;

describe('S4 remediation tasks', () => {
  it('rem1: analyst creates a task (SLA due date), assigns an engineer (task.assigned event); auditor/billing cannot create; audit trail', async () => {
    const c = await setup('rtask');
    const f = await seedFinding(c.fx, { asset: c.asset, severity: 'CRITICAL' });
    const t = okr(await tapi(c.analyst, 'POST', `${c.base}/tasks`, { finding_ids: [f], assignee_user_id: c.fx.users.engineer.id, note: 'Vui lòng vá trong tuần' }), 201);
    expect(t).toMatchObject({ kind: 'REMEDIATION', status: 'OPEN', asset_id: c.asset, assignee: { id: c.fx.users.engineer.id } });
    // Fixture SLA: CRITICAL = 7 days (finding has no due_at of its own) → due ≈ now + 7 d.
    const days = (Date.parse(t.due_at) - Date.now()) / 86400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
    expect(t.findings.map((x: any) => x.id)).toEqual([f]);
    expect(t.notes).toHaveLength(1);
    const ev = await events(c.fx.orgId, 'task.assigned');
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0].data)).toMatchObject({ assignee_user_id: c.fx.users.engineer.id });
    const aud = await tlogin(c.fx.users.auditor.email);
    expectErr(await tapi(aud, 'POST', `${c.base}/tasks`, { finding_ids: [f] }), 403);
    expect(okr(await tapi(aud, 'GET', `${c.base}/tasks`), 200).items.map((x: any) => x.id)).toContain(t.id); // read-only visibility
    expectErr(await tapi(aud, 'PATCH', `${c.base}/tasks/${t.id}`, { status: 'DONE' }), 403);
    // Assignee (engineer) may work it; may not move the due date or hand it to someone else.
    const eng = await tlogin(c.fx.users.engineer.email);
    okr(await tapi(eng, 'PATCH', `${c.base}/tasks/${t.id}`, { status: 'IN_PROGRESS', note: 'Đang xử lý' }), 200);
    expectErr(await tapi(eng, 'PATCH', `${c.base}/tasks/${t.id}`, { due_at: new Date().toISOString() }), 403);
    expectErr(await tapi(eng, 'PATCH', `${c.base}/tasks/${t.id}`, { assignee_user_id: c.fx.users.admin.id }), 403);
    // A different engineer is not the assignee → 403.
    const engP1 = await tlogin(c.fx.users.engineerP1.email);
    expectErr(await tapi(engP1, 'PATCH', `${c.base}/tasks/${t.id}`, { status: 'DONE' }), 403);
    // Analyst reassigns → second task.assigned; invalid assignee (auditor) → 422.
    okr(await tapi(c.analyst, 'PATCH', `${c.base}/tasks/${t.id}`, { assignee_user_id: c.fx.users.admin.id }), 200);
    expect(await events(c.fx.orgId, 'task.assigned')).toHaveLength(2);
    expectErr(await tapi(c.analyst, 'PATCH', `${c.base}/tasks/${t.id}`, { assignee_user_id: c.fx.users.auditor.id }), 422, 'validation');
    expect(await auditN(c.fx.orgId, 'task.create')).toBe(1);
    expect(await auditN(c.fx.orgId, 'task.update')).toBe(1);
    expect(await auditN(c.fx.orgId, 'task.assign')).toBe(1);
    // Findings from two projects cannot share a task.
    const fp2 = await seedFinding(c.fx, { asset: c.fx.assets.p2web, project: c.fx.projects.p2 });
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks`, { finding_ids: [f, fp2] }), 422, 'validation');
  });

  it('rem2: check request — a member asks an analyst; only OWNER/ADMIN/ANALYST can be asked; task.assigned emitted', async () => {
    const c = await setup('rcheck');
    const f = await seedFinding(c.fx, { asset: c.asset, severity: 'HIGH' });
    const eng = await tlogin(c.fx.users.engineer.email);
    const t = okr(await tapi(eng, 'POST', `${c.base}/tasks/check-request`, { finding_ids: [f], analyst_user_id: c.fx.users.analyst.id, note: 'Đã sửa, nhờ kiểm tra' }), 201);
    expect(t).toMatchObject({ kind: 'CHECK_REQUEST', assignee: { id: c.fx.users.analyst.id } });
    expect(t.title).toContain('Kiểm tra lại');
    const ev = await events(c.fx.orgId, 'task.assigned');
    expect(JSON.parse(ev[0].data)).toMatchObject({ kind: 'CHECK_REQUEST', assignee_user_id: c.fx.users.analyst.id, assigned_by: c.fx.users.engineer.id });
    expectErr(await tapi(eng, 'POST', `${c.base}/tasks/check-request`, { finding_ids: [f], analyst_user_id: c.fx.users.engineerP1.id }), 422, 'validation');
    const aud = await tlogin(c.fx.users.auditor.email);
    expectErr(await tapi(aud, 'POST', `${c.base}/tasks/check-request`, { finding_ids: [f], analyst_user_id: c.fx.users.analyst.id }), 403);
    // The creator (engineer) can still add notes to their request.
    okr(await tapi(eng, 'PATCH', `${c.base}/tasks/${t.id}`, { note: 'Thêm chi tiết' }), 200);
    const assignees = okr(await tapi(eng, 'GET', `${c.base}/tasks/assignees`), 200);
    expect(assignees.find((a: any) => a.id === c.fx.users.analyst.id)).toMatchObject({ can_check: true });
    expect(assignees.find((a: any) => a.id === c.fx.users.auditor.id)).toBeUndefined();
  });

  it('rem3: tenant isolation — another org (or an out-of-project engineer) never sees, edits or rechecks a task', async () => {
    const a = await setup('riso-a');
    const b = await setup('riso-b');
    const fa = await seedFinding(a.fx, { asset: a.asset });
    const t = okr(await tapi(a.analyst, 'POST', `${a.base}/tasks`, { finding_ids: [fa] }), 201);
    const sB = await tlogin(b.fx.users.owner.email);
    expectErr(await tapi(sB, 'GET', `${b.base}/tasks/${t.id}`), 404);
    expectErr(await tapi(sB, 'PATCH', `${b.base}/tasks/${t.id}`, { status: 'DONE' }), 404);
    expectErr(await tapi(sB, 'POST', `${b.base}/tasks/${t.id}/recheck`, {}), 404);
    expect(okr(await tapi(sB, 'GET', `${b.base}/tasks`), 200).items.map((x: any) => x.id)).not.toContain(t.id);
    // B cannot build a task from A's finding.
    expectErr(await tapi(sB, 'POST', `${b.base}/tasks`, { finding_ids: [fa] }), 404);
    expectErr(await tapi(sB, 'GET', `${a.base}/tasks/${t.id}`), [403, 404]);
    // Engineer restricted to p1 cannot see a p2 task.
    const fp2 = await seedFinding(a.fx, { asset: a.fx.assets.p2web, project: a.fx.projects.p2 });
    const t2 = okr(await tapi(a.analyst, 'POST', `${a.base}/tasks`, { finding_ids: [fp2] }), 201);
    const engP1 = await tlogin(a.fx.users.engineerP1.email);
    expectErr(await tapi(engP1, 'GET', `${a.base}/tasks/${t2.id}`), 404);
    expect(okr(await tapi(engP1, 'GET', `${a.base}/tasks`), 200).items.map((x: any) => x.id)).not.toContain(t2.id);
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM remediation_tasks WHERE org_id = ?').bind(b.fx.orgId).first<{ n: number }>())!.n).toBe(0);
  });
});

describe('S4 re-check', () => {
  it('rem4: request re-check runs the finding\'s Worker engine now → VERIFIED_FIXED → task DONE with result FIXED; recheck.requested/completed events', async () => {
    const c = await setup('rre');
    let page = WEAK;
    serve(c.host, () => page);
    const fid = await scanForHsts(c);
    const t = okr(await tapi(c.analyst, 'POST', `${c.base}/tasks`, { finding_ids: [fid] }), 201);
    page = HARDENED;
    const r = okr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${t.id}/recheck`, {}), 202);
    expect(r.recheck).toMatchObject({ engine_id: 'http_config', execution: 'WORKER', profile_id: 'QUICK' });
    const run = await E.DB.prepare('SELECT trigger, status, summary FROM scan_runs WHERE id = ?').bind(r.recheck.run_id).first<any>();
    expect(run.trigger).toBe('RESCAN');
    expect(JSON.parse(run.summary).engines).toEqual(['http_config']);
    expect(run.status).toBe('SUCCEEDED');
    const jobs = (await E.DB.prepare('SELECT engine_id FROM scan_jobs WHERE run_id = ?').bind(r.recheck.run_id).all()).results;
    expect(jobs).toEqual([{ engine_id: 'http_config' }]); // only the finding's engine
    const detail = okr(await tapi(c.analyst, 'GET', `${c.base}/tasks/${t.id}`), 200);
    expect(detail.recheck).toMatchObject({ result: 'FIXED' });
    expect(detail.status).toBe('DONE');
    const f = await E.DB.prepare('SELECT status, verification_status FROM findings WHERE id = ?').bind(fid).first();
    expect(f).toEqual({ status: 'RESOLVED', verification_status: 'VERIFIED_FIXED' });
    expect(await events(c.fx.orgId, 'recheck.requested')).toHaveLength(1);
    expect(JSON.parse((await events(c.fx.orgId, 'recheck.completed'))[0].data)).toMatchObject({ result: 'FIXED' });
    expect(await auditN(c.fx.orgId, 'task.recheck')).toBe(1);
    expect(await auditN(c.fx.orgId, 'task.recheck_result')).toBe(1);
    // Closed task: no further re-check.
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${t.id}/recheck`, {}), 409, 'invalid_transition');
    expect(net.unexpected).toEqual([]);
  });

  it('rem5: still present → STILL_PRESENT, task back IN_PROGRESS; viewer/auditor/engineer cannot trigger; suspended org refused', async () => {
    const c = await setup('rstill');
    serve(c.host, () => WEAK);
    const fid = await scanForHsts(c);
    const t = okr(await tapi(c.analyst, 'POST', `${c.base}/tasks`, { finding_ids: [fid], assignee_user_id: c.fx.users.engineer.id }), 201);
    const runsBefore = (await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ?').bind(c.fx.orgId).first<{ n: number }>())!.n;
    for (const who of ['auditor', 'engineer'] as const) {
      const s = await tlogin(c.fx.users[who].email);
      expectErr(await tapi(s, 'POST', `${c.base}/tasks/${t.id}/recheck`, {}), 403, 'forbidden');
    }
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ?').bind(c.fx.orgId).first<{ n: number }>())!.n).toBe(runsBefore);
    okr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${t.id}/recheck`, {}), 202);
    const d = okr(await tapi(c.analyst, 'GET', `${c.base}/tasks/${t.id}`), 200);
    expect(d.recheck.result).toBe('STILL_PRESENT');
    expect(d.status).toBe('IN_PROGRESS');
    await setOrgStatus(c.fx.orgId, 'SUSPENDED', 'test');
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${t.id}/recheck`, {}), 403, 'org_suspended');
  });

  it('rem6: gates — ownership, scope, imported findings, runner engines need consent (and only queue), concurrency + daily quota', async () => {
    const c = await setup('rgate');
    const mk = async (assetId: string, engine: string | null, rule = 'synthetic') => {
      const f = await seedFinding(c.fx, { asset: assetId });
      if (engine) await E.DB.prepare('UPDATE findings SET engine_id = ?, rule_id = ? WHERE id = ?').bind(engine, rule, f).run();
      return okr(await tapi(c.analyst, 'POST', `${c.base}/tasks`, { finding_ids: [f] }), 201).id as string;
    };
    const unverified = await seedAsset(c.fx, `https://u.${tagOf()}.example.com`, { type: 'WEB' });
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${await mk(unverified, 'http_config')}/recheck`, {}), 409, 'ownership_required');
    const oos = await seedAsset(c.fx, `https://o.${tagOf()}.example.com`, { type: 'WEB', scope: 'OUT_OF_SCOPE', verification: 'VERIFIED' });
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${await mk(oos, 'http_config')}/recheck`, {}), 409, 'scope_required');
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${await mk(c.asset, null)}/recheck`, {}), 422, 'not_rescannable');
    // Runner (L1) engine: consent required; with consent the job is queued for a runner, not run in the Worker.
    await E.DB.prepare(`INSERT OR IGNORE INTO engine_registry (id, name, category, tier, execution, manifest, current_version, enabled, health, updated_at)
                        VALUES ('zap_baseline', 'ZAP baseline', 'WEB', 'L1', 'RUNNER', ?, '1.0.0', 1, 'HEALTHY', ?)`)
      .bind(JSON.stringify({ id: 'zap_baseline', tier: 'L1', execution: 'RUNNER', asset_types: ['WEB', 'API', 'DOMAIN', 'SUBDOMAIN'], timeout_s: 900 }), new Date().toISOString()).run();
    const zt = await mk(c.asset, 'zap_baseline', 'ZAP-10038');
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${zt}/recheck`, {}), 422, 'consent_required');
    const { CONSENT_TEXT_VERSION } = await import('../worker/lib/orchestrator');
    const q = okr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${zt}/recheck`, { consent: { accepted: true, text_version: CONSENT_TEXT_VERSION } }), 202);
    expect(q.recheck).toMatchObject({ execution: 'RUNNER', engine_id: 'zap_baseline' });
    expect((await E.DB.prepare('SELECT status FROM scan_jobs WHERE id = ?').bind(q.recheck.job_id).first())).toEqual({ status: 'QUEUED' });
    expect(q.task.status).toBe('RECHECK_PENDING');
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${zt}/recheck`, {}), 409, 'recheck_pending');
    // Second queued runner re-check reaches MAX_ACTIVE_RUNS (2); a third is refused for concurrency.
    const zt2 = await mk(c.asset, 'zap_baseline', 'ZAP-10020');
    okr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${zt2}/recheck`, { consent: { accepted: true, text_version: CONSENT_TEXT_VERSION } }), 202);
    const ht = await mk(c.asset, 'http_config', 'hsts_missing');
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${ht}/recheck`, {}), 429, 'concurrency_limit');
    // Daily quota: free the slots, then cap the day at what was already used.
    await E.DB.prepare(`UPDATE scan_runs SET status = 'CANCELLED' WHERE org_id = ?`).bind(c.fx.orgId).run();
    const used = (await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ?').bind(c.fx.orgId).first<{ n: number }>())!.n;
    await setOrgLimits(c.fx.orgId, { max_scans_per_day: used });
    expectErr(await tapi(c.analyst, 'POST', `${c.base}/tasks/${ht}/recheck`, {}), 429, 'quota_scans');
    // Refused re-checks leave no run, no event and the task untouched.
    expect((await E.DB.prepare('SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ?').bind(c.fx.orgId).first<{ n: number }>())!.n).toBe(used);
    expect((await E.DB.prepare('SELECT status FROM remediation_tasks WHERE id = ?').bind(ht).first())).toEqual({ status: 'OPEN' });
    expect(await events(c.fx.orgId, 'recheck.requested')).toHaveLength(2);
    // Cancelled runner run settles as FAILED.
    expect(await settleRechecks(E.DB, { orgId: c.fx.orgId })).toBe(2);
    expect((await E.DB.prepare('SELECT recheck_result FROM remediation_tasks WHERE id = ?').bind(zt).first())).toEqual({ recheck_result: 'FAILED' });
  });
});
