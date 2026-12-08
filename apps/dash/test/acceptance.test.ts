// Acceptance flows 1–6 from docs/WORKPLAN.md, end-to-end through the Worker (SELF.fetch).
// Synthetic data only (local miniflare D1/R2). Labels: LOCAL SYNTHETIC TEST, not Empire assessment evidence.
import { beforeAll, describe, expect, it } from 'vitest';
import {
  E, api, applyDemoSeed, seedFinding, findingsDoc, hoursAhead, hoursAgo, items, login, ok, runCron, sarif, seedOrg, uid, type Fixture, type Session,
} from './helpers';

const DEMO = {
  org: 'org_demo_empire',
  orgB: 'org_demo_minhan',
  web: 'ast_demo_emp_web',
  api: 'ast_demo_emp_api',
  owner: 'usr_demo_empire_owner',
  findingHocLieu: 'fnd_demo_emp_hoclieu',
  findingOther: 'fnd_demo_emp_overdue',
  sqliTitle: 'SQL injection ở tham số course_id',
  minhAnTitle: 'API đơn hàng cho phép xem đơn của khách khác (IDOR)',
  sources: { fresh: 'src_demo_emp_ci', never: 'src_demo_emp_partner', error: 'src_demo_emp_dast', stale: 'src_demo_emp_sca' },
};
const demoLogin = (local: string, domain = 'empire-demo.test') => login(`${local}@${domain}`, E.DEMO_PASSWORD);

const findingsOf = async (s: Session, orgId: string, q: string) => {
  const b = ok(await api(s, 'GET', `/api/orgs/${orgId}/findings?size=100&${q}`));
  return { list: items(b), total: (b as any)?.total ?? items(b).length };
};
const getFinding = async (s: Session, orgId: string, id: string) => ok(await api(s, 'GET', `/api/orgs/${orgId}/findings/${id}`));
const sameTime = (a: unknown, b: string) => expect(new Date(String(a)).getTime()).toBe(new Date(b).getTime());

describe('Demo seed (scripts/seed-demo.mjs)', () => {
  beforeAll(applyDemoSeed);

  it('is idempotent and only touches demo orgs', async () => {
    const before = await E.DB.prepare('SELECT count(*) n FROM findings WHERE org_id IN (?,?)').bind(DEMO.org, DEMO.orgB).first<{ n: number }>();
    await applyDemoSeed();
    const after = await E.DB.prepare('SELECT count(*) n FROM findings WHERE org_id IN (?,?)').bind(DEMO.org, DEMO.orgB).first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    const orgs = await E.DB.prepare("SELECT name, is_demo FROM organizations WHERE id IN (?,?)").bind(DEMO.org, DEMO.orgB).all<{ name: string; is_demo: number }>();
    expect(orgs.results).toHaveLength(2);
    for (const o of orgs.results) { expect(o.is_demo).toBe(1); expect(o.name).toContain('(demo)'); }
  });

  it('every demo role can sign in with the PBKDF2 hashes produced by the seed', async () => {
    for (const local of ['owner', 'admin', 'analyst', 'engineer', 'auditor', 'engineer.lms']) {
      const s = await demoLogin(local);
      const me = ok(await api(s, 'GET', '/api/auth/me'));
      expect(me.orgs.map((o: any) => o.id)).toContain(DEMO.org);
    }
    const ma = await demoLogin('owner', 'minhan-demo.test');
    const me = ok(await api(ma, 'GET', '/api/auth/me'));
    expect(me.orgs.map((o: any) => o.id)).toEqual([DEMO.orgB]);
  });
});

describe('Flow 1: login → choose org → create project → add asset', () => {
  let fx: Fixture;
  beforeAll(async () => { fx = await seedOrg('flow1'); });

  it('flow1: owner logs in, sees the org, creates a project and an asset', async () => {
    const s = await login(fx.users.owner.email);
    const me = ok(await api(s, 'GET', '/api/auth/me'));
    expect(me.user.email).toBe(fx.users.owner.email);
    const mine = me.orgs.find((o: any) => o.id === fx.orgId);
    expect(mine?.role).toBe('OWNER');

    const orgMe = ok(await api(s, 'GET', `/api/orgs/${fx.orgId}/me`));
    expect(orgMe.role).toBe('OWNER');
    expect(orgMe.permissions).toContain('asset.write');

    const prj = ok(await api(s, 'POST', `/api/orgs/${fx.orgId}/projects`, { name: 'Cổng học viên', key: 'hv-portal', description: 'thử' }), [200, 201]);
    expect(prj.id).toMatch(/^prj_/);
    const projects = items(ok(await api(s, 'GET', `/api/orgs/${fx.orgId}/projects`)));
    expect(projects.map((p: any) => p.id)).toContain(prj.id);

    const ast = ok(await api(s, 'POST', `/api/orgs/${fx.orgId}/assets`, {
      project_id: prj.id, name: 'Cổng học viên', type: 'WEB', identifier: 'https://hv.flow1.test', environment: 'production',
      owner: 'Nhóm web', criticality: 'HIGH', exposure: 'INTERNET', tags: ['public'],
    }), [200, 201]);
    expect(ast.id).toMatch(/^ast_/);
    const detail = ok(await api(s, 'GET', `/api/orgs/${fx.orgId}/assets/${ast.id}`));
    expect(detail.name ?? detail.asset?.name).toBe('Cổng học viên');
    const list = ok(await api(s, 'GET', `/api/orgs/${fx.orgId}/assets?project_id=${prj.id}`));
    expect(items(list).map((a: any) => a.id)).toContain(ast.id);
    const row = await E.DB.prepare('SELECT org_id FROM assets WHERE id = ?').bind(ast.id).first<{ org_id: string }>();
    expect(row?.org_id).toBe(fx.orgId);
  });

  it('flow1: creating an org makes the creator OWNER with a default project', async () => {
    const s = await login(fx.users.analyst.email);
    const org = ok(await api(s, 'POST', '/api/orgs', { name: 'Học viện mới (test)', industry: 'education' }), [200, 201]);
    expect(org.id).toMatch(/^org_/);
    const orgs = ok(await api(s, 'GET', '/api/orgs'));
    expect(items(orgs).find((o: any) => o.id === org.id)?.role).toBe('OWNER');
    // Round 2 (docs/ADMIN_API.md): orgs created by non-platform-admins start PENDING until approved.
    const st = await E.DB.prepare('SELECT status FROM organizations WHERE id = ?').bind(org.id).first<{ status: string }>();
    expect(st?.status).toBe('PENDING');
    expect((await api(s, 'GET', `/api/orgs/${org.id}/projects`)).status).toBe(403);
    await E.DB.prepare("UPDATE organizations SET status = 'ACTIVE' WHERE id = ?").bind(org.id).run(); // = platform approval
    const projects = items(ok(await api(s, 'GET', `/api/orgs/${org.id}/projects`)));
    expect(projects.some((p: any) => p.key === 'default')).toBe(true);
  });
});

describe('Flow 2: SARIF import + re-import idempotency', () => {
  let fx: Fixture;
  let analyst: Session;
  const doc = () => sarif([
    { ruleId: 'js/sql-injection', message: 'SQL injection ở tham số course_id', uri: 'src/api/courses.ts', line: 118 },
    { ruleId: 'js/xss', message: 'XSS phản xạ ở trang tìm kiếm', uri: 'src/web/search.tsx', line: 40, level: 'warning' },
  ]);
  const importSarif = (key: string, body: unknown) =>
    api(analyst, 'POST', `/api/orgs/${fx.orgId}/imports/sarif?source_id=${fx.sources.sarif}&asset_id=${fx.assets.repo}`, undefined,
      { rawBody: JSON.stringify(body), contentType: 'application/json', headers: { 'Idempotency-Key': key } });

  beforeAll(async () => { fx = await seedOrg('flow2'); analyst = await login(fx.users.analyst.email); });

  it('flow2: re-import keeps the finding count and never overwrites assignee, due date or history', async () => {
    expect((await importSarif('', doc())).status, 'missing Idempotency-Key').toBe(400);
    const first = ok(await importSarif('ci-run-1', doc()), 202);
    expect(first.import_id).toMatch(/^imp_/);
    expect(first.counts.new).toBe(2);

    const { list, total } = await findingsOf(analyst, fx.orgId, `asset_id=${fx.assets.repo}`);
    expect(total).toBe(2);
    const f = list.find((x: any) => /SQL injection/.test(x.title))!;
    expect(f).toBeTruthy();

    const due = hoursAhead(24 * 9);
    ok(await api(analyst, 'PATCH', `/api/orgs/${fx.orgId}/findings/${f.id}`, {
      status: 'CONFIRMED', assignee_user_id: fx.users.engineer.id, due_at: due, note: 'Giao cho kỹ sư xử lý',
    }));
    const beforeEvents = (await getFinding(analyst, fx.orgId, f.id)).events as any[];

    // Replay of the same key → original import, no re-processing.
    const replay = await importSarif('ci-run-1', doc());
    expect(replay.status).toBe(200);
    expect(replay.body.import_id).toBe(first.import_id);
    expect(replay.body.replayed).toBe(true);
    // Same key, different body → 409.
    const conflict = await importSarif('ci-run-1', sarif([{ ruleId: 'x', message: 'khác', uri: 'a.ts' }]));
    expect(conflict.status).toBe(409);

    // A new CI run with the same results.
    const second = ok(await importSarif('ci-run-2', doc()), 202);
    expect(second.import_id).not.toBe(first.import_id);
    expect(second.counts.new).toBe(0);
    expect(second.counts.updated + second.counts.unchanged).toBe(2);

    const after = await findingsOf(analyst, fx.orgId, `asset_id=${fx.assets.repo}`);
    expect(after.total).toBe(2);
    const d = await getFinding(analyst, fx.orgId, f.id);
    expect(d.status).toBe('CONFIRMED');
    expect(d.assignee_user_id).toBe(fx.users.engineer.id);
    sameTime(d.due_at, due);
    const kinds = (d.events as any[]).map((e) => e.kind);
    expect(kinds.filter((k) => k === 'CREATED')).toHaveLength(1);
    expect(kinds).toContain('ASSIGN');
    expect(kinds).toContain('SEEN_AGAIN');
    // History is append-only: every earlier event is still there.
    for (const e of beforeEvents) expect((d.events as any[]).map((x) => x.id)).toContain(e.id);

    const imports = items(ok(await api(analyst, 'GET', `/api/orgs/${fx.orgId}/imports?source_id=${fx.sources.sarif}`)));
    expect(imports.filter((i: any) => i.status === 'SUCCEEDED')).toHaveLength(2);
  });

  it('flow2: analyst creates a manual finding', async () => {
    const f = ok(await api(analyst, 'POST', `/api/orgs/${fx.orgId}/imports/manual`, {
      asset_id: fx.assets.web, title: 'Thư mục /backup lộ công khai', severity: 'HIGH', location: '/backup/', evidence: 'Index of /backup',
    }), [200, 201]);
    const id = f.id ?? f.finding?.id;
    expect(id).toMatch(/^fnd_/);
    const d = await getFinding(analyst, fx.orgId, id);
    expect(d.title).toBe('Thư mục /backup lộ công khai');
    expect(d.source?.kind).toBe('MANUAL');
  });

  it('flow2: JSON import via the session API is idempotent too', async () => {
    const body = findingsDoc(fx.assets.web, [
      { id: 'scanner-1', rule_id: 'hdr/csp', title: 'Thiếu CSP', severity: 'MEDIUM', location: '/' },
    ]);
    const call = (key: string) => api(analyst, 'POST', `/api/orgs/${fx.orgId}/imports/json?source_id=${fx.sources.json}`, body, { headers: { 'Idempotency-Key': key } });
    expect(ok(await call('j1'), 202).counts.new).toBe(1);
    expect(ok(await call('j2'), 202).counts.new).toBe(0);
    const { total } = await findingsOf(analyst, fx.orgId, `asset_id=${fx.assets.web}&q=${encodeURIComponent('Thiếu CSP')}`);
    expect(total).toBe(1);
  });
});

describe('Flow 2 (ingestion rules): absence never closes, RESOLVED reappearing is flagged', () => {
  let fx: Fixture;
  let analyst: Session;
  beforeAll(async () => { fx = await seedOrg('flow2b'); analyst = await login(fx.users.analyst.email); });
  const imp = (key: string, results: Parameters<typeof sarif>[0]) =>
    api(analyst, 'POST', `/api/orgs/${fx.orgId}/imports/sarif?source_id=${fx.sources.sarif}&asset_id=${fx.assets.repo}`, undefined,
      { rawBody: JSON.stringify(sarif(results)), contentType: 'application/json', headers: { 'Idempotency-Key': key } });

  it('flow2: a later import without a finding does not close it; a RESOLVED finding seen again → needs_review "reappeared"', async () => {
    const r1 = { ruleId: 'r/one', message: 'Lỗi một', uri: 'a.ts', line: 1 };
    const r2 = { ruleId: 'r/two', message: 'Lỗi hai', uri: 'b.ts', line: 2 };
    expect(ok(await imp('b1', [r1, r2]), 202).counts.new).toBe(2);
    const { list } = await findingsOf(analyst, fx.orgId, `asset_id=${fx.assets.repo}`);
    const one = list.find((x: any) => x.title.includes('Lỗi một'))!;
    const two = list.find((x: any) => x.title.includes('Lỗi hai'))!;
    // Close "one" through the normal workflow.
    const url = `/api/orgs/${fx.orgId}/findings/${one.id}`;
    ok(await api(analyst, 'PATCH', url, { status: 'PENDING_VERIFICATION' }));
    ok(await api(analyst, 'PATCH', url, { status: 'RESOLVED', note: 'đã sửa' }));
    // Import without "two": it stays open.
    ok(await imp('b2', [r1]), 202);
    expect((await getFinding(analyst, fx.orgId, two.id)).status).toBe('NEW');
    const d = await getFinding(analyst, fx.orgId, one.id);
    expect(d.status).toBe('RESOLVED');
    expect(d.needs_review).toBeTruthy();
    expect(d.review_reason).toBe('reappeared');
  });

  it('flow2: FALSE_POSITIVE requires a note of at least 8 characters', async () => {
    ok(await imp('fp1', [{ ruleId: 'r/fp', message: 'Có thể dương tính giả', uri: 'c.ts' }]), 202);
    const f = (await findingsOf(analyst, fx.orgId, `q=${encodeURIComponent('dương tính giả')}`)).list[0];
    const url = `/api/orgs/${fx.orgId}/findings/${f.id}`;
    expect((await api(analyst, 'PATCH', url, { status: 'FALSE_POSITIVE', note: 'ngắn' })).status).toBe(422);
    ok(await api(analyst, 'PATCH', url, { status: 'FALSE_POSITIVE', note: 'Mã thử nghiệm, không chạy production' }));
  });
});

describe('Flow 3: engineer → PENDING_VERIFICATION → analyst RESOLVED, audited', () => {
  let fx: Fixture;
  beforeAll(async () => { fx = await seedOrg('flow3'); });

  it('flow3: status workflow with audit actor + time', async () => {
    const analyst = await login(fx.users.analyst.email);
    const eng = await login(fx.users.engineerP1.email);
    const owner = await login(fx.users.owner.email);
    const created = ok(await api(analyst, 'POST', `/api/orgs/${fx.orgId}/imports/manual`, {
      asset_id: fx.assets.web, title: 'Cookie phiên thiếu cờ Secure', severity: 'MEDIUM', location: '/login',
    }), [200, 201]);
    const fid = created.id ?? created.finding?.id;
    const url = `/api/orgs/${fx.orgId}/findings/${fid}`;
    const t0 = Date.now();

    // Analyst cannot verify before the engineer submits it.
    expect((await api(analyst, 'PATCH', url, { status: 'RESOLVED' })).status).toBeGreaterThanOrEqual(400);

    ok(await api(eng, 'PATCH', url, { status: 'IN_PROGRESS', assignee_user_id: fx.users.engineerP1.id }));
    // Engineers cannot close or set due dates.
    expect((await api(eng, 'PATCH', url, { status: 'RESOLVED' })).status).toBe(403);
    expect((await api(eng, 'PATCH', url, { due_at: hoursAhead(48) })).status).toBe(403);
    ok(await api(eng, 'PATCH', url, { status: 'PENDING_VERIFICATION', note: 'Đã thêm cờ Secure' }));
    expect((await getFinding(analyst, fx.orgId, fid)).status).toBe('PENDING_VERIFICATION');

    ok(await api(analyst, 'PATCH', url, { status: 'RESOLVED', note: 'Đã kiểm tra lại' }));
    const d = await getFinding(analyst, fx.orgId, fid);
    expect(d.status).toBe('RESOLVED');
    const statusEvents = (d.events as any[]).filter((e) => e.kind === 'STATUS');
    expect(statusEvents.map((e) => e.to_value)).toEqual(expect.arrayContaining(['IN_PROGRESS', 'PENDING_VERIFICATION', 'RESOLVED']));
    expect(statusEvents.find((e) => e.to_value === 'PENDING_VERIFICATION')!.actor).toBe(`user:${fx.users.engineerP1.id}`);
    expect(statusEvents.find((e) => e.to_value === 'RESOLVED')!.actor).toBe(`user:${fx.users.analyst.id}`);

    const audit = items(ok(await api(owner, 'GET', `/api/orgs/${fx.orgId}/audit?action=finding.status&size=100`)));
    const forF = audit.filter((a: any) => a.object_id === fid);
    const byEng = forF.find((a: any) => a.actor === `user:${fx.users.engineerP1.id}`);
    const byAnalyst = forF.find((a: any) => a.actor === `user:${fx.users.analyst.id}`);
    expect(byEng, 'audit entry by engineer').toBeTruthy();
    expect(byAnalyst, 'audit entry by analyst').toBeTruthy();
    for (const a of [byEng, byAnalyst]) {
      const at = new Date(a.at).getTime();
      expect(at).toBeGreaterThanOrEqual(t0 - 5000);
      expect(at).toBeLessThanOrEqual(Date.now() + 5000);
    }
  });
});

describe('Flow 4: exception on the public course-material folder → expiry → review queue', () => {
  beforeAll(applyDemoSeed);

  it('flow4: admin exception covers /hoc-lieu/public/ on the web asset only; expiry flags review', async () => {
    const admin = await demoLogin('admin');
    // Control: same path on a different asset must not be covered.
    const control = uid('fnd');
    const t = new Date().toISOString();
    await E.DB.prepare(`INSERT INTO findings (id,org_id,project_id,asset_id,source_id,fingerprint,title,rule_id,location,severity,status,first_seen_at,last_seen_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(control, DEMO.org, 'prj_demo_emp_lms', DEMO.api, 'src_demo_emp_manual', control,
      'Đường dẫn /hoc-lieu/public/ trên API', 'manual/x', '/hoc-lieu/public/api', 'LOW', 'NEW', t, t, t, t).run();

    const exc = ok(await api(admin, 'POST', `/api/orgs/${DEMO.org}/exceptions`, {
      asset_id: DEMO.web, scope_type: 'PATH_PREFIX', scope_value: '/hoc-lieu/public/',
      reason: 'Học liệu công khai theo thiết kế (PUBLIC_BY_DESIGN) cho học viên.',
      approver_user_id: DEMO.owner, expires_at: hoursAhead(24 * 7),
    }), [200, 201]);
    expect(exc.id).toMatch(/^exc_/);

    expect((await getFinding(admin, DEMO.org, DEMO.findingHocLieu)).status).toBe('RISK_ACCEPTED');
    expect((await getFinding(admin, DEMO.org, control)).status).toBe('NEW');
    expect((await getFinding(admin, DEMO.org, DEMO.findingOther)).status).toBe('CONFIRMED');

    // Simulate time passing: the exception's expiry is now in the past; run the cron.
    await E.DB.prepare('UPDATE exceptions SET expires_at = ? WHERE id = ?').bind(hoursAgo(1), exc.id).run();
    await runCron(new Date());

    const exList = items(ok(await api(admin, 'GET', `/api/orgs/${DEMO.org}/exceptions?asset_id=${DEMO.web}`)));
    expect(exList.find((x: any) => x.id === exc.id)?.status).toBe('EXPIRED');
    const f = await getFinding(admin, DEMO.org, DEMO.findingHocLieu);
    expect(f.status).toBe('CONFIRMED');
    expect(f.needs_review).toBeTruthy();
    expect(f.review_reason).toBe('exception_expired');
    const queue = items(ok(await api(admin, 'GET', `/api/orgs/${DEMO.org}/exceptions/review-queue`)));
    expect(queue.map((x: any) => x.id)).toContain(DEMO.findingHocLieu);
    const nr = await findingsOf(admin, DEMO.org, 'needs_review=1');
    expect(nr.list.map((x: any) => x.id)).toContain(DEMO.findingHocLieu);
    expect(nr.list.map((x: any) => x.id)).not.toContain(control);
  });
});

describe('Flow 4 (revoke): revoking an exception reopens covered findings for review', () => {
  let fx: Fixture;
  beforeAll(async () => { fx = await seedOrg('flow4b'); });
  it('flow4: revoke → covered findings CONFIRMED + needs_review', async () => {
    const admin = await login(fx.users.admin.email);
    const f = await seedFinding(fx, { location: '/hoc-lieu/public/bai-giang.pdf', title: 'Bài giảng công khai' });
    const exc = ok(await api(admin, 'POST', `/api/orgs/${fx.orgId}/exceptions`, {
      asset_id: fx.assets.web, scope_type: 'PATH_PREFIX', scope_value: '/hoc-lieu/public/', reason: 'Công khai theo thiết kế cho học viên',
      approver_user_id: fx.users.owner.id, expires_at: hoursAhead(48),
    }), [200, 201]);
    expect((await getFinding(admin, fx.orgId, f)).status).toBe('RISK_ACCEPTED');
    ok(await api(admin, 'POST', `/api/orgs/${fx.orgId}/exceptions/${exc.id}/revoke`, {}), [200, 201]);
    const d = await getFinding(admin, fx.orgId, f);
    expect(d.status).toBe('CONFIRMED');
    expect(d.needs_review).toBeTruthy();
    // An expiry date more than a year ahead is rejected.
    const tooLong = await api(admin, 'POST', `/api/orgs/${fx.orgId}/exceptions`, {
      asset_id: fx.assets.web, scope_type: 'PATH_PREFIX', scope_value: '/x/', reason: 'quá dài hạn để chấp nhận',
      approver_user_id: fx.users.owner.id, expires_at: hoursAhead(24 * 400),
    });
    expect(tooLong.status).toBe(422);
  });
});

describe('Flow 5: PDF + CSV export with the selected org’s real data', () => {
  beforeAll(applyDemoSeed);

  const download = async (s: Session, orgId: string, id: string) => api(s, 'GET', `/api/orgs/${orgId}/reports/${id}/download`);

  it('flow5: CSV export contains seeded findings of this org only, downloaded as attachment', async () => {
    const analyst = await demoLogin('analyst');
    const rep = ok(await api(analyst, 'POST', `/api/orgs/${DEMO.org}/reports`, { kind: 'TECHNICAL', format: 'CSV', filters: {} }), [200, 201]);
    expect(rep.id).toBeTruthy();
    expect(rep.bytes).toBeGreaterThan(0);
    const r = await download(analyst, DEMO.org, rep.id);
    expect(r.status).toBe(200);
    expect(r.res.headers.get('content-disposition') ?? '').toMatch(/attachment/i);
    expect(r.text).toContain(DEMO.sqliTitle);
    expect(r.text).not.toContain(DEMO.minhAnTitle);
    const obj = await E.REPORTS.head(`orgs/${DEMO.org}/reports/${rep.id}.csv`);
    expect(obj, 'stored at orgs/<orgId>/reports/<id>.csv').not.toBeNull();
    const list = items(ok(await api(analyst, 'GET', `/api/orgs/${DEMO.org}/reports`)));
    expect(list.map((x: any) => x.id)).toContain(rep.id);
  });

  it('flow5: executive CSV carries org name, exported_at, source freshness and not-assessed scope (API.md Reports)', async () => {
    const analyst = await demoLogin('analyst');
    const rep = ok(await api(analyst, 'POST', `/api/orgs/${DEMO.org}/reports`, { kind: 'EXECUTIVE', format: 'CSV', filters: {} }), [200, 201]);
    const r = await download(analyst, DEMO.org, rep.id);
    expect(r.status).toBe(200);
    expect(r.text, 'org name').toContain('Học viện Empire (demo)');
    expect(r.text, 'exported_at').toMatch(/exported_at,\d{4}-\d{2}-\d{2}T/);
    expect(r.text, 'source freshness: overdue source is stale').toMatch(/source_freshness,SCA phụ thuộc \(SARIF\),stale/);
    expect(r.text, 'not assessed: never-reporting source').toMatch(/not_assessed_source,Máy quét đối tác \(JSON\) – chưa gửi dữ liệu/);
    expect(r.text).not.toContain('Minh An');
  });

  it('flow5: PDF export is a real PDF', async () => {
    const owner = await demoLogin('owner');
    const rep = ok(await api(owner, 'POST', `/api/orgs/${DEMO.org}/reports`, { kind: 'EXECUTIVE', format: 'PDF', filters: {} }), [200, 201]);
    const r = await download(owner, DEMO.org, rep.id);
    expect(r.status).toBe(200);
    expect(r.res.headers.get('content-type') ?? '').toMatch(/pdf/);
    expect(r.res.headers.get('content-disposition') ?? '').toMatch(/attachment/i);
    const bytes = new Uint8Array(await r.res.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(1000);
    expect(await E.REPORTS.head(`orgs/${DEMO.org}/reports/${rep.id}.pdf`)).not.toBeNull();
  });

  it('flow5: another org’s member and a non-exporting auditor are refused', async () => {
    const analyst = await demoLogin('analyst');
    const rep = ok(await api(analyst, 'POST', `/api/orgs/${DEMO.org}/reports`, { kind: 'TECHNICAL', format: 'CSV', filters: {} }), [200, 201]);
    const other = await demoLogin('owner', 'minhan-demo.test');
    expect((await download(other, DEMO.org, rep.id)).status).toBe(404);
    expect((await download(other, DEMO.orgB, rep.id)).status).toBe(404);
    const auditor = await demoLogin('auditor');
    expect((await api(auditor, 'POST', `/api/orgs/${DEMO.org}/reports`, { kind: 'TECHNICAL', format: 'CSV', filters: {} })).status).toBe(403);
  });
});

describe('Flow 6: dashboard source states never / error / stale', () => {
  beforeAll(applyDemoSeed);

  it('flow6: overview reports never, error, stale and fresh sources', async () => {
    const analyst = await demoLogin('analyst');
    const ov = ok(await api(analyst, 'GET', `/api/orgs/${DEMO.org}/overview`));
    const state = (id: string) => (ov.sources as any[]).find((s) => s.id === id)?.state;
    expect(state(DEMO.sources.never)).toBe('never');
    expect(state(DEMO.sources.error)).toBe('error');
    expect(state(DEMO.sources.stale)).toBe('stale');
    expect(state(DEMO.sources.fresh)).toBe('fresh');
    expect(ov.findings.open_by_severity.CRITICAL).toBeGreaterThanOrEqual(1);
    // round 3 seed: 4 original assets + DOMAIN + 3 CT-discovered subdomains (PENDING_APPROVAL)
    expect(ov.assets.total).toBe(8);
  });

  it('flow6: cron marks an overdue source LATE; sources API shows NEVER/ERROR', async () => {
    await E.DB.prepare("UPDATE sources SET health = 'OK' WHERE id = ?").bind(DEMO.sources.stale).run();
    await runCron(new Date());
    const analyst = await demoLogin('analyst');
    const src = items(ok(await api(analyst, 'GET', `/api/orgs/${DEMO.org}/sources`)));
    const h = (id: string) => src.find((s: any) => s.id === id)?.health;
    expect(h(DEMO.sources.stale)).toBe('LATE');
    expect(h(DEMO.sources.never)).toBe('NEVER');
    expect(h(DEMO.sources.error)).toBe('ERROR');
    expect(h(DEMO.sources.fresh)).toBe('OK');
  });
});
