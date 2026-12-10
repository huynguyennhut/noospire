// Tenant lifecycle + quotas — WORKPLAN2 acceptance 2 (signup → pending → approve/reject),
// 3 (suspend → read-only, tokens org_inactive → reactivate) and 4 (every quota code).
// Tenant = SELF (noospire-dash); admin actions via the in-process admin Worker. LOCAL SYNTHETIC TEST.
import { beforeAll, describe, expect, it } from 'vitest';
import { E, api, findingsDoc, items, login, ok, raw, seedFinding, seedOrg, seedToken, uid, type Fixture, type Session } from './helpers';
import {
  adminApi, adminLogin, createPlatformAdmin, expectError, platformAuditRows, setOrgLimits, signup, signupBody, signupRaw,
} from './helpers-admin';

let sa: Session;
let superId = '';

beforeAll(async () => {
  const a = await createPlatformAdmin('SUPERADMIN', 'lcsuper');
  superId = a.id;
  sa = await adminLogin(a.email);
});

const meOf = async (s: Session, orgId: string) => {
  const b = ok(await api(s, 'GET', `/api/orgs/${orgId}/me`));
  const o = b.org ?? {};
  return { raw: b, status: b.status ?? o.status, status_reason: b.status_reason ?? o.status_reason, plan: b.plan ?? o.plan, limits: b.limits ?? o.limits, usage: b.usage ?? o.usage };
};
const newAsset = (projectId: string, tag = uid('a').slice(2).toLowerCase()) => ({
  project_id: projectId, name: `Tài sản ${tag}`, type: 'WEB', identifier: `https://${tag.replace(/[^a-z0-9]/g, '')}.lifecycle.test`,
  environment: 'production', criticality: 'MEDIUM', exposure: 'INTERNET', tags: [],
});
const projectsOf = async (s: Session, orgId: string) => items(ok(await api(s, 'GET', `/api/orgs/${orgId}/projects`)));
const ingest = (token: string, doc: unknown, key = uid('idem'), init: { body?: string } = {}) =>
  raw('/api/ingest/v1/findings', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key },
    body: init.body ?? JSON.stringify(doc),
  });

describe('Acceptance 2 — self-serve signup waits for platform approval', () => {
  it('lifecycle2: signup creates user + PENDING org (OWNER, default project, profile) and starts a session; /me says PENDING', async () => {
    const body = signupBody();
    const s = await signup(body);
    expect(s.orgId).toBeTruthy();
    const org = await E.DB.prepare('SELECT name, status, profile FROM organizations WHERE id = ?').bind(s.orgId).first<{ name: string; status: string; profile: string }>();
    expect(org?.status).toBe('PENDING');
    expect(org?.name).toBe(body.org_name);
    expect(JSON.parse(org!.profile)).toMatchObject({ contact_name: body.profile.contact_name, use_case: body.profile.use_case });
    const mem = await E.DB.prepare('SELECT role FROM memberships WHERE org_id = ? AND user_id = ?').bind(s.orgId, s.userId).first<{ role: string }>();
    expect(mem?.role).toBe('OWNER');
    const pc = await E.DB.prepare('SELECT count(*) n FROM projects WHERE org_id = ?').bind(s.orgId).first<{ n: number }>();
    expect(pc?.n).toBe(1);
    const me = await meOf(s.session, s.orgId);
    expect(me.status).toBe('PENDING');
    expect(me.plan).toBeTruthy();
    expect(typeof me.limits?.max_assets).toBe('number');
    expect(me.usage).toBeTruthy();
    // The org shows up in the auth/me org list so the SPA can route to the waiting screen.
    const authMe = ok(await api(s.session, 'GET', '/api/auth/me'));
    expect(JSON.stringify(authMe.orgs)).toContain(s.orgId);
  });

  it('lifecycle2: signup validation — duplicate email 409 account_exists, short password 422, no org created', async () => {
    const first = await signup();
    const dup = signupBody();
    dup.email = first.email;
    expectError(await signupRaw(dup), 409, 'account_exists');
    const weak = signupBody();
    weak.password = 'short-pw';
    expectError(await signupRaw(weak), 422);
    const n = await E.DB.prepare('SELECT count(*) n FROM organizations WHERE name IN (?,?)').bind(dup.org_name, weak.org_name).first<{ n: number }>();
    expect(n?.n).toBe(0);
    // An existing (seeded) account cannot be re-registered either.
    const F = await seedOrg('lcdup');
    const again = signupBody();
    again.email = F.users.analyst.email;
    expectError(await signupRaw(again), 409, 'account_exists');
  });

  it('lifecycle2: every tenant call except GET /me is 403 org_pending while PENDING', async () => {
    const s = await signup();
    const [p] = await E.DB.prepare('SELECT id FROM projects WHERE org_id = ?').bind(s.orgId).all<{ id: string }>().then((r) => r.results);
    const base = `/api/orgs/${s.orgId}`;
    const calls: [string, string, unknown?][] = [
      ['POST', `${base}/projects`, { name: 'Dự án mới', key: 'new' }],
      ['POST', `${base}/assets`, newAsset(p.id)],
      ['POST', `${base}/members/invites`, { email: `x.${uid('i').toLowerCase()}@signup.test`, role: 'ANALYST', project_ids: null }],
      ['POST', `${base}/sources`, { name: 'CI', kind: 'SARIF' }],
      ['POST', `${base}/reports`, { kind: 'EXECUTIVE', format: 'CSV', filters: {} }],
      ['PATCH', `${base}/me/settings`, { name: 'Đổi tên khi chờ duyệt' }],
      ['GET', `${base}/projects`], ['GET', `${base}/assets`], ['GET', `${base}/findings`], ['GET', `${base}/overview`],
    ];
    for (const [m, path, b] of calls) expectError(await api(s.session, m, path, b), 403, 'org_pending');
    const n = await E.DB.prepare('SELECT count(*) n FROM assets WHERE org_id = ?').bind(s.orgId).first<{ n: number }>();
    expect(n?.n).toBe(0);
    expect((await api(s.session, 'GET', `${base}/me`)).status).toBe(200);
  });

  it('lifecycle2: pending org is in the admin queue with its profile; approve → owner can create a project and an asset', async () => {
    const body = signupBody();
    const s = await signup(body);
    const ov = ok(await adminApi(sa, 'GET', '/api/admin/overview'));
    const q = ov.pending_queue.find((x: any) => x.id === s.orgId);
    expect(q, 'org in pending_queue').toBeTruthy();
    expect(JSON.stringify(q.profile ?? {})).toContain(body.profile.contact_name);
    const lst = items(ok(await adminApi(sa, 'GET', '/api/admin/orgs?status=PENDING&size=100')));
    expect(lst.some((o: any) => o.id === s.orgId)).toBe(true);
    expect(lst.every((o: any) => o.status === 'PENDING')).toBe(true);
    const det = ok(await adminApi(sa, 'GET', `/api/admin/orgs/${s.orgId}`));
    expect(JSON.stringify(det)).toContain(body.profile.use_case);

    ok(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/approve`, { note: 'Đã xác minh doanh nghiệp' }));
    const row = await E.DB.prepare('SELECT status, reviewed_by, reviewed_at FROM organizations WHERE id = ?').bind(s.orgId).first<{ status: string; reviewed_by: string; reviewed_at: string }>();
    expect(row).toMatchObject({ status: 'ACTIVE', reviewed_by: superId });
    expect(row?.reviewed_at).toBeTruthy();
    expect((await meOf(s.session, s.orgId)).status).toBe('ACTIVE');
    const prj = ok(await api(s.session, 'POST', `/api/orgs/${s.orgId}/projects`, { name: 'Website chính', key: 'web' }), [200, 201]);
    ok(await api(s.session, 'POST', `/api/orgs/${s.orgId}/assets`, newAsset(prj.id ?? prj.project?.id)), [200, 201]);
    const au = await platformAuditRows('org.approve', { orgId: s.orgId });
    expect(au).toHaveLength(1);
    expect(au[0].admin_user_id).toBe(superId);
    // Invalid transitions → 409.
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/approve`, {}), 409);
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/reject`, { reason: 'đã duyệt rồi không thể từ chối' }), 409);
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/reactivate`, {}), 409);
  });

  it('lifecycle2: reject needs a reason (≥5), the reason is visible on /me, writes are 403 org_rejected; approve from REJECTED works', async () => {
    const s = await signup();
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/reject`, { reason: 'no' }), 422);
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/reject`, {}), 422);
    const reason = 'Không xác minh được thông tin doanh nghiệp';
    ok(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/reject`, { reason }));
    const me = await meOf(s.session, s.orgId);
    expect(me.status).toBe('REJECTED');
    expect(me.status_reason).toBe(reason);
    expectError(await api(s.session, 'POST', `/api/orgs/${s.orgId}/projects`, { name: 'X', key: 'x' }), 403, 'org_rejected');
    expectError(await api(s.session, 'GET', `/api/orgs/${s.orgId}/findings`), 403, 'org_rejected');
    const au = await platformAuditRows('org.reject', { orgId: s.orgId });
    expect(au).toHaveLength(1);
    expect(JSON.stringify(au[0].metaObj)).toContain(reason);
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/suspend`, { reason: 'không thể đình chỉ doanh nghiệp bị từ chối' }), 409);
    ok(await adminApi(sa, 'POST', `/api/admin/orgs/${s.orgId}/approve`, { note: 'Đã bổ sung giấy tờ' }));
    expect((await meOf(s.session, s.orgId)).status).toBe('ACTIVE');
  });

  it('lifecycle2: signup is rate limited per client IP (5 attempts / hour → 429), other IPs unaffected', async () => {
    const ip = '203.0.113.77';
    for (let i = 0; i < 5; i++) {
      const b = signupBody();
      b.password = 'short'; // failing attempts still count
      expect((await signupRaw(b, ip)).status).toBe(422);
    }
    expectError(await signupRaw(signupBody(), ip), 429, 'rate_limited');
    await signup();
  });

  it('lifecycle2: POST /api/orgs by an ordinary user also starts PENDING', async () => {
    const F = await seedOrg('lcneworg');
    const owner = await login(F.users.owner.email);
    const r = ok(await api(owner, 'POST', '/api/orgs', { name: `Doanh nghiệp phụ ${uid('o')}`, industry: 'retail' }), [200, 201]);
    const id = r.id ?? r.org?.id;
    const st = await E.DB.prepare('SELECT status FROM organizations WHERE id = ?').bind(id).first<{ status: string }>();
    expect(st?.status).toBe('PENDING');
    expectError(await api(owner, 'POST', `/api/orgs/${id}/projects`, { name: 'Y', key: 'y' }), 403, 'org_pending');
    // The user's existing ACTIVE org is unaffected.
    expect((await api(owner, 'POST', `/api/orgs/${F.orgId}/projects`, { name: 'Dự án 3', key: 'p3' })).status).toBeLessThan(300);
  });
});

describe('Acceptance 3 — suspend makes the tenant read-only and blocks ingestion tokens', () => {
  let S: Fixture;
  let token = '';
  let finding = '';

  beforeAll(async () => {
    S = await seedOrg('lcsus');
    token = await seedToken(S, S.sources.json, [S.projects.p1]);
    finding = await seedFinding(S, { title: 'Lỗi thử khi đình chỉ' });
  });

  it('lifecycle3: suspend → reads OK, writes 403 org_suspended, token 403 org_inactive; reactivate restores both', async () => {
    const doc = findingsDoc(S.assetIdentifiers.web, [{ rule_id: 'r1', title: 'Phát hiện thử', severity: 'LOW', location: '/a' }]);
    expect((await ingest(token, doc)).status).toBe(202);
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${S.orgId}/suspend`, { reason: 'abc' }), 422);
    const reason = 'Chưa thanh toán (thử nghiệm)';
    ok(await adminApi(sa, 'POST', `/api/admin/orgs/${S.orgId}/suspend`, { reason }));
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${S.orgId}/suspend`, { reason }), 409);

    const owner = await login(S.users.owner.email);
    const analyst = await login(S.users.analyst.email);
    const me = await meOf(owner, S.orgId);
    expect(me.status).toBe('SUSPENDED');
    expect(me.status_reason).toBe(reason);
    for (const p of ['findings', 'assets', 'projects', 'sources', 'imports', 'overview', 'reports', 'members']) {
      expect((await api(analyst, 'GET', `/api/orgs/${S.orgId}/${p}`)).status, p).toBe(200);
    }
    expect((await api(analyst, 'GET', `/api/orgs/${S.orgId}/findings/${finding}`)).status).toBe(200);
    const writes: [Session, string, string, unknown][] = [
      [owner, 'POST', 'assets', newAsset(S.projects.p1)],
      [owner, 'POST', 'projects', { name: 'Dự án khi đình chỉ', key: 'susp' }],
      [analyst, 'PATCH', `findings/${finding}`, { status: 'CONFIRMED' }],
      [owner, 'POST', 'members/invites', { email: `s.${uid('i').toLowerCase()}@lcsus.test`, role: 'ANALYST', project_ids: null }],
      [owner, 'POST', `sources/${S.sources.json}/tokens`, { project_ids: [S.projects.p1] }],
      [owner, 'POST', 'reports', { kind: 'EXECUTIVE', format: 'CSV', filters: {} }],
      [analyst, 'POST', 'imports/manual', { asset_id: S.assets.web, title: 'Thủ công khi đình chỉ', severity: 'LOW' }],
    ];
    for (const [s, m, p, b] of writes) expectError(await api(s, m, `/api/orgs/${S.orgId}/${p}`, b), 403, 'org_suspended');
    const f = await E.DB.prepare('SELECT status FROM findings WHERE id = ?').bind(finding).first<{ status: string }>();
    expect(f?.status).toBe('NEW');
    expectError(await (async () => { const r = await ingest(token, doc); const t = await r.text(); return { status: r.status, body: JSON.parse(t || 'null'), res: r, text: t }; })(), 403, 'org_inactive');

    ok(await adminApi(sa, 'POST', `/api/admin/orgs/${S.orgId}/reactivate`, { note: 'Đã thanh toán' }));
    expect((await meOf(owner, S.orgId)).status).toBe('ACTIVE');
    ok(await api(analyst, 'PATCH', `/api/orgs/${S.orgId}/findings/${finding}`, { status: 'CONFIRMED' }));
    expect((await ingest(token, findingsDoc(S.assetIdentifiers.web, [{ rule_id: 'r2', title: 'Sau khi mở lại', severity: 'LOW', location: '/b' }]))).status).toBe(202);
    const sus = await platformAuditRows('org.suspend', { orgId: S.orgId });
    expect(sus).toHaveLength(1);
    expect(JSON.stringify(sus[0].metaObj)).toContain(reason);
    expect(await platformAuditRows('org.reactivate', { orgId: S.orgId })).toHaveLength(1);
  });

  it('lifecycle3: tokens of PENDING and REJECTED orgs are refused with 403 org_inactive too', async () => {
    for (const st of ['PENDING', 'REJECTED']) {
      const O = await seedOrg(`lctok${st.toLowerCase()}`);
      const tk = await seedToken(O, O.sources.json, [O.projects.p1]);
      await E.DB.prepare('UPDATE organizations SET status = ? WHERE id = ?').bind(st, O.orgId).run();
      const r = await ingest(tk, findingsDoc(O.assetIdentifiers.web, [{ rule_id: 'r', title: 't', severity: 'LOW', location: '/' }]));
      const body = await r.json<any>();
      expect([r.status, body?.error?.code], st).toEqual([403, 'org_inactive']);
    }
  });
});

describe('Acceptance 4 — quotas refuse with the documented codes', () => {
  it('quota: max_assets → 422 quota_assets for create and for CSV import', async () => {
    const Q = await seedOrg('lcqa');
    await setOrgLimits(Q.orgId, { max_assets: 4 });
    const owner = await login(Q.users.owner.email);
    ok(await api(owner, 'POST', `/api/orgs/${Q.orgId}/assets`, newAsset(Q.projects.p1)), [200, 201]); // 4th: allowed
    expectError(await api(owner, 'POST', `/api/orgs/${Q.orgId}/assets`, newAsset(Q.projects.p1)), 422, 'quota_assets');
    const csv = 'project_key,name,type,identifier,environment,owner,criticality,exposure,tags\n' +
      `p1,CSV mới,WEB,https://csv-${uid('c').toLowerCase().replace(/[^a-z0-9]/g, '')}.lifecycle.test,production,,LOW,INTERNAL,\n`;
    expectError(await api(owner, 'POST', `/api/orgs/${Q.orgId}/assets/import`, undefined, { rawBody: csv, contentType: 'text/csv' }), 422, 'quota_assets');
    const n = await E.DB.prepare('SELECT count(*) n FROM assets WHERE org_id = ?').bind(Q.orgId).first<{ n: number }>();
    expect(n?.n).toBe(4);
    // Updating an existing asset via CSV (upsert) is not blocked by the asset quota.
    const upd = 'project_key,name,type,identifier,environment,owner,criticality,exposure,tags\n' +
      `p1,Cổng web (đổi tên),WEB,${Q.assetIdentifiers.web},production,,HIGH,INTERNET,\n`;
    const u = ok(await api(owner, 'POST', `/api/orgs/${Q.orgId}/assets/import`, undefined, { rawBody: upd, contentType: 'text/csv' }));
    expect(u.updated).toBe(1);
  });

  it('quota: max_members counts members + pending invites → 422 quota_members', async () => {
    const Q = await seedOrg('lcqm'); // 6 members
    await setOrgLimits(Q.orgId, { max_members: 7 });
    const owner = await login(Q.users.owner.email);
    const inv = (k: string) => api(owner, 'POST', `/api/orgs/${Q.orgId}/members/invites`, { email: `${k}.${uid('m').toLowerCase().replace(/[^a-z0-9.]/g, '')}@lcqm.test`, role: 'ANALYST', project_ids: null });
    ok(await inv('first'), [200, 201]);
    expectError(await inv('second'), 422, 'quota_members');
  });

  it('quota: max_projects → 422 quota_projects', async () => {
    const Q = await seedOrg('lcqp'); // 2 projects
    await setOrgLimits(Q.orgId, { max_projects: 2 });
    const owner = await login(Q.users.owner.email);
    expectError(await api(owner, 'POST', `/api/orgs/${Q.orgId}/projects`, { name: 'Dự án vượt', key: 'p3' }), 422, 'quota_projects');
  });

  it('quota: max_import_mb → 413 on ingestion bodies above the org limit', async () => {
    const Q = await seedOrg('lcqi');
    await setOrgLimits(Q.orgId, { max_import_mb: 1 });
    const tk = await seedToken(Q, Q.sources.json, [Q.projects.p1]);
    const pad = 'x'.repeat(1_200_000);
    const doc = findingsDoc(Q.assetIdentifiers.web, [{ rule_id: 'big', title: 'Lớn', severity: 'LOW', location: '/', evidence: pad }]);
    const r = await ingest(tk, doc);
    expect(r.status).toBe(413);
    // A small document is still accepted.
    expect((await ingest(tk, findingsDoc(Q.assetIdentifiers.web, [{ rule_id: 's', title: 'Nhỏ', severity: 'LOW', location: '/' }]))).status).toBe(202);
  });

  it('quota: max_reports_per_day → 429 quota_reports after the daily allowance', async () => {
    const Q = await seedOrg('lcqr');
    await setOrgLimits(Q.orgId, { max_reports_per_day: 1 });
    const owner = await login(Q.users.owner.email);
    const body = { kind: 'TECHNICAL', format: 'CSV', filters: {} };
    ok(await api(owner, 'POST', `/api/orgs/${Q.orgId}/reports`, body), [200, 201]);
    expectError(await api(owner, 'POST', `/api/orgs/${Q.orgId}/reports`, body), 429, 'quota_reports');
    const n = await E.DB.prepare('SELECT count(*) n FROM reports WHERE org_id = ?').bind(Q.orgId).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it('quota: /me exposes usage vs limits', async () => {
    const Q = await seedOrg('lcqu');
    await setOrgLimits(Q.orgId, { max_assets: 10 });
    const me = await meOf(await login(Q.users.owner.email), Q.orgId);
    expect(me.limits.max_assets).toBe(10);
    expect(me.limits.max_members).toBeGreaterThan(0);
    expect(me.usage).toMatchObject({ assets: 3, members: 6, projects: 2 });
  });
});

