// Admin plane (noospire-admin) — WORKPLAN2 acceptance 1, 5, 6 + platform audit + login rate limit.
// The admin Worker is called in-process (test/helpers-admin.ts) on the same D1/R2 as the tenant SELF.
// LOCAL SYNTHETIC TEST (miniflare); not Empire assessment evidence.
import { beforeAll, describe, expect, it } from 'vitest';
import { E, PASSWORD, api, applyDemoSeed, hoursAgo, items, login, ok, seedFinding, seedOrg, seedToken, uid, type Fixture, type Session } from './helpers';
import {
  adminApi, adminLogin, adminLoginRaw, createPlatformAdmin, errCode, expectError, grantPlatformRole, platformAuditRows, setCookies,
} from './helpers-admin';

let superA: { id: string; email: string };
let supportA: { id: string; email: string };
let sa: Session; // SUPERADMIN admin session
let sp: Session; // SUPPORT admin session
let T: Fixture;  // an ordinary ACTIVE tenant

beforeAll(async () => {
  superA = await createPlatformAdmin('SUPERADMIN', 'super');
  supportA = await createPlatformAdmin('SUPPORT', 'support');
  sa = await adminLogin(superA.email);
  sp = await adminLogin(supportA.email);
  T = await seedOrg('admt');
});

describe('Acceptance 1 — plane isolation and SUPPORT read-only', () => {
  it('admin1: platform admin signs in; /api/auth/me returns the admin with role, cookie is HttpOnly + SameSite=Strict', async () => {
    const r = await adminLoginRaw(superA.email);
    expect(r.status, r.text).toBe(200);
    expect(r.body.admin).toMatchObject({ id: superA.id, email: superA.email, role: 'SUPERADMIN' });
    expect(typeof r.body.csrf).toBe('string');
    const list: string[] = (r.res.headers as any).getSetCookie?.() ?? [];
    const sess = list.find((c) => c.startsWith('na_session='));
    expect(sess, 'na_session Set-Cookie').toBeTruthy();
    expect(sess!).toMatch(/HttpOnly/i);
    expect(sess!).toMatch(/SameSite=Strict/i);
    const me = ok(await adminApi(sa, 'GET', '/api/auth/me'));
    expect(JSON.stringify(me)).toContain(superA.email);
    expect(JSON.stringify(me)).toContain('SUPERADMIN');
  });

  it('admin1: a tenant session cookie gets 401 on the admin API', async () => {
    const tenant = await login(T.users.owner.email);
    for (const p of ['/api/auth/me', '/api/admin/overview', '/api/admin/orgs', `/api/admin/orgs/${T.orgId}`, '/api/admin/users']) {
      expectError(await adminApi(tenant, 'GET', p), 401);
    }
    // Even a tenant session value replayed under the admin cookie name is not an admin session.
    const token = /nd_session=([^;]+)/.exec(tenant.cookie)![1];
    const forged: Session = { cookie: `na_session=${token}; na_csrf=${tenant.csrf}`, csrf: tenant.csrf, email: tenant.email };
    expectError(await adminApi(forged, 'GET', '/api/admin/overview'), 401);
    expectError(await adminApi(forged, 'POST', `/api/admin/orgs/${T.orgId}/suspend`, { reason: 'thử giả mạo phiên' }), 401);
  });

  it('admin1: a platform admin who is also a tenant member still needs a separate tenant login (admin cookie → 401 on tenant API)', async () => {
    // grant the tenant owner SUPPORT so the same user exists on both planes
    const both = await seedOrg('admboth');
    await grantPlatformRole(both.users.owner.id, 'SUPPORT');
    const adm = await adminLogin(both.users.owner.email);
    for (const p of ['/api/auth/me', '/api/orgs', `/api/orgs/${both.orgId}/me`, `/api/orgs/${both.orgId}/findings`]) {
      const r = await api(adm, 'GET', p);
      expect(r.status, `${p} → ${r.text.slice(0, 200)}`).toBe(401);
    }
    // Admin session token replayed under the tenant cookie name is not a tenant session.
    const token = /na_session=([^;]+)/.exec(adm.cookie)![1];
    const forged: Session = { cookie: `nd_session=${token}; nd_csrf=${adm.csrf}`, csrf: adm.csrf, email: adm.email };
    expect((await api(forged, 'GET', '/api/auth/me')).status).toBe(401);
  });

  it('admin1: a non-admin user with the correct password gets the same 401 as a wrong password', async () => {
    const nonAdmin = await adminLoginRaw(T.users.owner.email, PASSWORD);
    const wrong = await adminLoginRaw(superA.email, 'definitely-wrong-password');
    expect(nonAdmin.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(errCode(nonAdmin)).toBe(errCode(wrong));
    expect(setCookies(nonAdmin.res).na_session).toBeFalsy();
  });

  it('admin1: unauthenticated admin API → 401; unsafe call without CSRF → 403 csrf', async () => {
    expectError(await adminApi(null, 'GET', '/api/admin/overview'), 401);
    expectError(await adminApi(null, 'GET', '/api/admin/orgs'), 401);
    const target = await seedOrg('admcsrf');
    expectError(await adminApi(sa, 'POST', `/api/admin/orgs/${target.orgId}/suspend`, { reason: 'kiểm tra CSRF' }, { csrf: false }), 403, 'csrf');
    const o = await E.DB.prepare('SELECT status FROM organizations WHERE id = ?').bind(target.orgId).first<{ status: string }>();
    expect(o?.status).toBe('ACTIVE');
  });

  it('admin1: SUPPORT can read every admin GET but every mutation is 403 and changes nothing', async () => {
    for (const p of ['/api/auth/me', '/api/admin/overview', '/api/admin/orgs', `/api/admin/orgs/${T.orgId}`, '/api/admin/users',
      '/api/admin/users/admins', '/api/admin/audit', '/api/admin/system']) {
      const r = await adminApi(sp, 'GET', p);
      expect(r.status, `SUPPORT GET ${p} → ${r.text.slice(0, 200)}`).toBe(200);
    }
    const victim = await seedOrg('admsup');
    const pending = await seedOrg('admsupp');
    await E.DB.prepare("UPDATE organizations SET status = 'PENDING' WHERE id = ?").bind(pending.orgId).run();
    const muts: [string, string, unknown][] = [
      ['POST', `/api/admin/orgs/${pending.orgId}/approve`, { note: 'support thử duyệt' }],
      ['POST', `/api/admin/orgs/${pending.orgId}/reject`, { reason: 'support thử từ chối' }],
      ['POST', `/api/admin/orgs/${victim.orgId}/suspend`, { reason: 'support thử đình chỉ' }],
      ['PATCH', `/api/admin/orgs/${victim.orgId}/plan`, { plan: 'ENTERPRISE', limits: { max_assets: 1 } }],
      ['POST', `/api/admin/users/${victim.users.analyst.id}/disable`, { reason: 'support thử khoá' }],
      ['POST', `/api/admin/users/${victim.users.analyst.id}/revoke-sessions`, {}],
      ['POST', '/api/admin/users/admins', { email: victim.users.analyst.email, role: 'SUPERADMIN' }],
      ['DELETE', `/api/admin/users/admins/${superA.id}`, undefined],
    ];
    for (const [m, p, b] of muts) {
      const r = await adminApi(sp, m, p, b);
      expect(r.status, `SUPPORT ${m} ${p} → ${r.text.slice(0, 200)}`).toBe(403);
    }
    const st = await E.DB.prepare('SELECT id, status, plan FROM organizations WHERE id IN (?,?) ORDER BY id').bind(victim.orgId, pending.orgId).all<{ id: string; status: string; plan: string }>();
    expect(Object.fromEntries(st.results.map((r) => [r.id, r.status]))).toEqual({ [victim.orgId]: 'ACTIVE', [pending.orgId]: 'PENDING' });
    expect(st.results.find((r) => r.id === victim.orgId)?.plan).not.toBe('ENTERPRISE');
    const u = await E.DB.prepare('SELECT disabled_at FROM users WHERE id = ?').bind(victim.users.analyst.id).first<{ disabled_at: string | null }>();
    expect(u?.disabled_at).toBeNull();
    const adm = await E.DB.prepare('SELECT count(*) n FROM platform_admins WHERE user_id IN (?,?)').bind(victim.users.analyst.id, superA.id).first<{ n: number }>();
    expect(adm?.n).toBe(1);
  });

  it('admin1: logout ends the admin session', async () => {
    const s = await adminLogin(superA.email);
    expect((await adminApi(s, 'POST', '/api/auth/logout')).status).toBeLessThan(300);
    expectError(await adminApi(s, 'GET', '/api/admin/overview'), 401);
  });
});

describe('Acceptance 5 — admin org detail: usage vs limits, sources, imports, no evidence', () => {
  const canary = {
    evidence: `EVIDENCE-CANARY-${uid('e')}`,
    recommendation: `RECOMMEND-CANARY-${uid('r')}`,
    title: `TITLE-CANARY-${uid('t')}`,
    auditMeta: `AUDITMETA-CANARY-${uid('m')}`,
    report: `REPORT-CANARY-${uid('p')}`,
  };
  let D: Fixture;
  let token = '';
  const imp = { ok: '', failed: '' };

  beforeAll(async () => {
    D = await seedOrg('admdet');
    const f = await seedFinding(D, { title: canary.title });
    await E.DB.prepare('UPDATE findings SET evidence = ?, recommendation = ? WHERE id = ?').bind(canary.evidence, canary.recommendation, f).run();
    token = await seedToken(D, D.sources.json, [D.projects.p1]);
    const t = new Date().toISOString();
    imp.ok = uid('imp'); imp.failed = uid('imp');
    await E.DB.batch([
      E.DB.prepare(`INSERT INTO imports (id,org_id,source_id,idempotency_key,format,status,asset_ids,count_new,count_updated,actor,received_at,finished_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(imp.ok, D.orgId, D.sources.sarif, uid('k'), 'SARIF', 'SUCCEEDED', JSON.stringify([D.assets.web]), 1, 0, 'system', t, t),
      E.DB.prepare(`INSERT INTO imports (id,org_id,source_id,idempotency_key,format,status,asset_ids,error,actor,received_at,finished_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind(imp.failed, D.orgId, D.sources.json, uid('k'), 'JSON', 'FAILED', '[]', 'schema invalid at findings[0]', 'system', t, t),
      E.DB.prepare("UPDATE sources SET health = 'ERROR', last_error_at = ?, last_error = 'schema invalid' WHERE id = ?").bind(t, D.sources.json),
      E.DB.prepare("UPDATE sources SET health = 'OK', last_success_at = ? WHERE id = ?").bind(hoursAgo(1), D.sources.sarif),
      E.DB.prepare('INSERT INTO audit_log (id,org_id,actor,actor_label,action,object_type,object_id,meta,at) VALUES (?,?,?,?,?,?,?,?,?)')
        .bind(uid('aud'), D.orgId, `user:${D.users.owner.id}`, 'owner', 'finding.status', 'finding', f, JSON.stringify({ note: canary.auditMeta }), t),
    ]);
    const rep = uid('rep');
    const key = `orgs/${D.orgId}/reports/${rep}.csv`;
    await E.REPORTS.put(key, `title\n${canary.report}\n`);
    await E.DB.prepare('INSERT INTO reports (id,org_id,kind,format,filters,r2_key,bytes,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(rep, D.orgId, 'TECHNICAL', 'CSV', '{}', key, 30, D.users.owner.id, t).run();
  });

  it('admin5: GET /api/admin/orgs/:id has members, projects, usage vs limits, sources health and recent imports', async () => {
    for (const s of [sa, sp]) {
      const d = ok(await adminApi(s, 'GET', `/api/admin/orgs/${D.orgId}`));
      const org = d.org ?? d;
      expect(org.id ?? d.id).toBe(D.orgId);
      expect(org.status ?? d.status).toBe('ACTIVE');
      expect(d.usage).toMatchObject({ assets: 3, members: 6, projects: 2 });
      expect(d.usage.imports_7d).toBeGreaterThanOrEqual(2);
      expect(d.usage.reports_today).toBeGreaterThanOrEqual(1);
      const limits = d.limits ?? org.limits;
      for (const k of ['max_assets', 'max_members', 'max_projects', 'max_import_mb', 'max_reports_per_day']) expect(typeof limits[k], k).toBe('number');
      expect(d.members.map((m: any) => m.email).sort()).toEqual(Object.values(D.users).map((u) => u.email).sort());
      expect(d.projects.map((p: any) => p.id).sort()).toEqual([D.projects.p1, D.projects.p2].sort());
      const srcs = Object.fromEntries(d.sources.map((x: any) => [x.id, x]));
      expect(Object.keys(srcs).sort()).toEqual(Object.values(D.sources).sort());
      expect(srcs[D.sources.json].health).toBe('ERROR');
      expect(srcs[D.sources.sarif].health).toBe('OK');
      const ri = Object.fromEntries(d.recent_imports.map((x: any) => [x.id, x]));
      expect(ri[imp.ok]?.status).toBe('SUCCEEDED');
      expect(ri[imp.failed]?.status).toBe('FAILED');
      expect(d.recent_imports.length).toBeLessThanOrEqual(20);
      expect(Array.isArray(d.audit_tail)).toBe(true);
      expect(d.audit_tail.length).toBeLessThanOrEqual(30);
    }
  });

  it('admin5: no admin response carries evidence, recommendation, finding titles, report content, tokens, password hashes or audit meta', async () => {
    const forbidden = [canary.evidence, canary.recommendation, canary.title, canary.report, canary.auditMeta, token, 'password_hash', 'secret_hash', 'pbkdf2$'];
    const paths = [`/api/admin/orgs/${D.orgId}`, `/api/admin/orgs?q=${encodeURIComponent(D.slug)}`, '/api/admin/orgs?size=100', '/api/admin/overview',
      '/api/admin/system', `/api/admin/audit?org_id=${D.orgId}`, `/api/admin/users?q=${encodeURIComponent(D.users.owner.email)}`];
    for (const p of paths) {
      const r = await adminApi(sa, 'GET', p);
      expect(r.status, `${p} → ${r.text.slice(0, 200)}`).toBe(200);
      for (const needle of forbidden) expect(r.text.includes(needle), `${p} leaks ${needle.slice(0, 24)}`).toBe(false);
    }
    // There is no admin route that reaches findings or report files.
    for (const p of [`/api/admin/orgs/${D.orgId}/findings`, `/api/admin/orgs/${D.orgId}/reports`, `/api/admin/findings`]) {
      expect((await adminApi(sa, 'GET', p)).status, p).toBe(404);
    }
  });

  it('admin5: org list row has counts; overview has the by_status breakdown and sources/imports summary', async () => {
    const list = items(ok(await adminApi(sa, 'GET', `/api/admin/orgs?q=${encodeURIComponent(D.slug)}`)));
    const row = list.find((o: any) => o.id === D.orgId);
    expect(row, 'org listed by q=slug').toBeTruthy();
    expect(row).toMatchObject({ status: 'ACTIVE', members: 6, projects: 2, assets: 3, open_findings: 1 });
    expect(row.sources_error).toBeGreaterThanOrEqual(1);
    const ov = ok(await adminApi(sa, 'GET', '/api/admin/overview'));
    for (const k of ['PENDING', 'ACTIVE', 'SUSPENDED', 'REJECTED']) expect(typeof ov.orgs.by_status[k], k).toBe('number');
    expect(ov.orgs.total).toBeGreaterThanOrEqual(ov.orgs.by_status.ACTIVE);
    expect(ov.imports.last_7d.failed).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(ov.pending_queue)).toBe(true);
    const sys = ok(await adminApi(sa, 'GET', '/api/admin/system'));
    expect(Array.isArray(sys.jobs)).toBe(true);
    expect(sys.failing_imports.some((x: any) => JSON.stringify(x).includes(D.orgId) || JSON.stringify(x).includes(imp.failed))).toBe(true);
  });

  it('admin5: PATCH plan/limits (SUPERADMIN) is visible on tenant /me and audited; invalid values → 422', async () => {
    expectError(await adminApi(sa, 'PATCH', `/api/admin/orgs/${D.orgId}/plan`, { plan: 'PLATINUM' }), 422);
    expectError(await adminApi(sa, 'PATCH', `/api/admin/orgs/${D.orgId}/plan`, { plan: 'STANDARD', limits: { max_assets: -5 } }), 422);
    ok(await adminApi(sa, 'PATCH', `/api/admin/orgs/${D.orgId}/plan`, { plan: 'ENTERPRISE', limits: { max_assets: 3, max_members: 40 } }));
    const owner = await login(D.users.owner.email);
    const me = ok(await api(owner, 'GET', `/api/orgs/${D.orgId}/me`));
    const m = me.org ?? me;
    expect(me.plan ?? m.plan).toBe('ENTERPRISE');
    expect((me.limits ?? m.limits).max_assets).toBe(3);
    expect((me.limits ?? m.limits).max_members).toBe(40);
    const a = await api(owner, 'POST', `/api/orgs/${D.orgId}/assets`, {
      project_id: D.projects.p1, name: 'Vượt hạn mức', type: 'WEB', identifier: `https://over.${uid('q')}.test`, environment: 'production', criticality: 'LOW', exposure: 'INTERNAL', tags: [],
    });
    expectError(a, 422, 'quota_assets');
    const rows = [...await platformAuditRows('org.plan_set', { orgId: D.orgId }), ...await platformAuditRows('org.limits_set', { orgId: D.orgId })];
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((r) => r.admin_user_id === superA.id)).toBe(true);
  });
});

describe('Acceptance 6 — disabling a user kills tenant + admin sessions immediately', () => {
  it('admin6: disable → both sessions 401 at once, rows deleted, login refused; audited with reason; enable restores login', async () => {
    const U = await seedOrg('admdis');
    const victim = U.users.analyst;
    await grantPlatformRole(victim.id, 'SUPPORT');
    const tSess = await login(victim.email);
    const aSess = await adminLogin(victim.email);
    expect((await api(tSess, 'GET', `/api/orgs/${U.orgId}/findings`)).status).toBe(200);
    expect((await adminApi(aSess, 'GET', '/api/admin/overview')).status).toBe(200);

    const reason = 'Nhân sự đã nghỉ việc (thử nghiệm)';
    ok(await adminApi(sa, 'POST', `/api/admin/users/${victim.id}/disable`, { reason }));
    expect((await api(tSess, 'GET', `/api/orgs/${U.orgId}/findings`)).status).toBe(401);
    expect((await api(tSess, 'GET', '/api/auth/me')).status).toBe(401);
    expect((await adminApi(aSess, 'GET', '/api/admin/overview')).status).toBe(401);
    const n1 = await E.DB.prepare('SELECT count(*) n FROM sessions WHERE user_id = ?').bind(victim.id).first<{ n: number }>();
    const n2 = await E.DB.prepare('SELECT count(*) n FROM admin_sessions WHERE user_id = ?').bind(victim.id).first<{ n: number }>();
    expect([n1?.n, n2?.n]).toEqual([0, 0]);
    expect((await adminLoginRaw(victim.email)).status).toBe(401);
    expect((await api(null, 'POST', '/api/auth/login', { email: victim.email, password: PASSWORD })).status).toBe(401);
    const au = await platformAuditRows('user.disable', { objectId: victim.id });
    expect(au.length).toBe(1);
    expect(au[0].admin_user_id).toBe(superA.id);
    expect(JSON.stringify(au[0].metaObj)).toContain(reason);
    // Other members of the org are unaffected.
    expect((await api(await login(U.users.owner.email), 'GET', `/api/orgs/${U.orgId}/findings`)).status).toBe(200);

    ok(await adminApi(sa, 'POST', `/api/admin/users/${victim.id}/enable`, {}));
    expect((await api(await login(victim.email), 'GET', `/api/orgs/${U.orgId}/findings`)).status).toBe(200);
    expect((await platformAuditRows('user.enable', { objectId: victim.id })).length).toBe(1);
  });

  it('admin6: revoke-sessions logs the user out everywhere but does not disable', async () => {
    const U = await seedOrg('admrev');
    const v = U.users.engineer;
    await grantPlatformRole(v.id, 'SUPPORT');
    const tSess = await login(v.email);
    const aSess = await adminLogin(v.email);
    ok(await adminApi(sa, 'POST', `/api/admin/users/${v.id}/revoke-sessions`, {}));
    expect((await api(tSess, 'GET', '/api/auth/me')).status).toBe(401);
    expect((await adminApi(aSess, 'GET', '/api/auth/me')).status).toBe(401);
    expect((await api(await login(v.email), 'GET', '/api/auth/me')).status).toBe(200);
    expect((await platformAuditRows('user.sessions_revoke', { objectId: v.id })).length).toBe(1);
  });

  it('admin6: an admin cannot disable themself or remove their own admin role', async () => {
    const r1 = await adminApi(sa, 'POST', `/api/admin/users/${superA.id}/disable`, { reason: 'tự khoá chính mình' });
    expect([400, 403, 409, 422], r1.text).toContain(r1.status);
    const r2 = await adminApi(sa, 'DELETE', `/api/admin/users/admins/${superA.id}`);
    expect([400, 403, 409, 422], r2.text).toContain(r2.status);
    const u = await E.DB.prepare('SELECT disabled_at FROM users WHERE id = ?').bind(superA.id).first<{ disabled_at: string | null }>();
    expect(u?.disabled_at).toBeNull();
    expect((await adminApi(sa, 'GET', '/api/admin/overview')).status).toBe(200);
  });

  it('admin6: grant/revoke platform role takes effect immediately and is audited', async () => {
    const U = await seedOrg('admgr');
    const who = U.users.auditor;
    expect((await adminLoginRaw(who.email)).status).toBe(401);
    ok(await adminApi(sa, 'POST', '/api/admin/users/admins', { email: who.email, role: 'SUPPORT' }), [200, 201]);
    const s = await adminLogin(who.email);
    expect((await adminApi(s, 'GET', '/api/admin/overview')).status).toBe(200);
    const admins = items(ok(await adminApi(sa, 'GET', '/api/admin/users/admins')));
    expect(JSON.stringify(admins)).toContain(who.id);
    ok(await adminApi(sa, 'DELETE', `/api/admin/users/admins/${who.id}`), [200, 204]);
    expect((await adminApi(s, 'GET', '/api/admin/overview')).status).toBe(401);
    expect((await platformAuditRows('admin.grant', { objectId: who.id })).length).toBe(1);
    expect((await platformAuditRows('admin.revoke', { objectId: who.id })).length).toBe(1);
  });
});

describe('Platform audit and admin login rate limit', () => {
  it('audit: every org mutation writes platform_audit with admin, org and reason; GET /api/admin/audit filters by org', async () => {
    const O = await seedOrg('admaud');
    const reason = 'Vi phạm điều khoản sử dụng (thử nghiệm)';
    ok(await adminApi(sa, 'POST', `/api/admin/orgs/${O.orgId}/suspend`, { reason }));
    ok(await adminApi(sa, 'POST', `/api/admin/orgs/${O.orgId}/reactivate`, { note: 'Đã khắc phục' }));
    const sus = await platformAuditRows('org.suspend', { orgId: O.orgId });
    expect(sus).toHaveLength(1);
    expect(sus[0].admin_user_id).toBe(superA.id);
    expect(JSON.stringify(sus[0].metaObj)).toContain(reason);
    expect(await platformAuditRows('org.reactivate', { orgId: O.orgId })).toHaveLength(1);
    const list = items(ok(await adminApi(sp, 'GET', `/api/admin/audit?org_id=${O.orgId}`)));
    const actions = list.map((e: any) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['org.suspend', 'org.reactivate']));
    expect(list.every((e: any) => e.org_id === undefined || e.org_id === O.orgId)).toBe(true);
    expect(JSON.stringify(list)).toContain(reason);
    const byAction = items(ok(await adminApi(sa, 'GET', `/api/admin/audit?action=org.suspend&org_id=${O.orgId}`)));
    expect(byAction.map((e: any) => e.action)).toEqual(['org.suspend']);
  });

  it('ratelimit: 5 failed admin logins for one email → 429 even with the right password; failures audited by email hash', async () => {
    const A = await createPlatformAdmin('SUPERADMIN', 'rl');
    for (let i = 0; i < 5; i++) expect((await adminLoginRaw(A.email, `wrong-password-${i}`)).status).toBe(401);
    const blocked = await adminLoginRaw(A.email, PASSWORD);
    expectError(blocked, 429);
    expect(setCookies(blocked.res).na_session).toBeFalsy();
    const rows = await platformAuditRows('admin.login_failed');
    const mine = rows.filter((r) => r.at >= hoursAgo(1)).slice(0, 5);
    expect(mine).toHaveLength(5);
    const ids = new Set(mine.map((r) => r.object_id));
    expect(ids.size).toBe(1);
    const oid = [...ids][0]!;
    expect(oid).toMatch(/^[0-9a-f]{64}$/);
    for (const r of rows) expect(JSON.stringify(r)).not.toContain(A.email);
    // A different admin is not affected.
    expect((await adminLoginRaw(superA.email)).status).toBe(200);
  });
});

describe('Demo seed — platform operators and lifecycle orgs (scripts/seed-demo.mjs)', () => {
  it('seed: demo SUPERADMIN/SUPPORT sign in to the admin app only; PENDING and SUSPENDED demo orgs behave per lifecycle', async () => {
    await applyDemoSeed();
    await applyDemoSeed(); // idempotent
    const pw = E.DEMO_PASSWORD;
    const sup = await adminLogin('admin@noospire-demo.test', pw);
    const me = ok(await adminApi(sup, 'GET', '/api/auth/me'));
    expect(JSON.stringify(me)).toContain('SUPERADMIN');
    const supp = await adminLogin('support@noospire-demo.test', pw);
    expect(JSON.stringify(ok(await adminApi(supp, 'GET', '/api/auth/me')))).toContain('SUPPORT');
    // Platform operators have no tenant membership.
    const t = await login('admin@noospire-demo.test', pw);
    expect(items(ok(await api(t, 'GET', '/api/orgs')))).toHaveLength(0);
    const orgs = await E.DB.prepare("SELECT id, status, is_demo, name FROM organizations WHERE id LIKE 'org_demo_%' ORDER BY id").all<{ id: string; status: string; is_demo: number; name: string }>();
    expect(Object.fromEntries(orgs.results.map((o) => [o.id, o.status]))).toEqual({
      org_demo_empire: 'ACTIVE', org_demo_minhan: 'ACTIVE', org_demo_pending: 'PENDING', org_demo_suspended: 'SUSPENDED',
    });
    for (const o of orgs.results) { expect(o.is_demo).toBe(1); expect(o.name).toContain('(demo)'); }
    const det = ok(await adminApi(supp, 'GET', '/api/admin/orgs/org_demo_pending'));
    expect(JSON.stringify(det)).toContain('Chị Lan (demo)');
    const pendingOwner = await login('owner@phuongnam-demo.test', pw);
    expectError(await api(pendingOwner, 'POST', '/api/orgs/org_demo_pending/projects', { name: 'X', key: 'x' }), 403, 'org_pending');
    const susOwner = await login('owner@hoaian-demo.test', pw);
    expect((await api(susOwner, 'GET', '/api/orgs/org_demo_suspended/assets')).status).toBe(200);
    expectError(await api(susOwner, 'POST', '/api/orgs/org_demo_suspended/projects', { name: 'X', key: 'x' }), 403, 'org_suspended');
    const empire = await login('owner@empire-demo.test', pw);
    expect((await api(empire, 'GET', '/api/orgs/org_demo_empire/me')).status).toBe(200);
    expect((await platformAuditRows('org.suspend', { orgId: 'org_demo_suspended' })).length).toBe(1);
  });
});
