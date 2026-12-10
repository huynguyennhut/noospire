// Tenant isolation, RBAC, CSRF and redaction. LOCAL SYNTHETIC TEST (miniflare D1/R2).
import { beforeAll, describe, expect, it } from 'vitest';
import {
  E, api, findingsDoc, hoursAhead, items, login, ok, raw, sarif, seedFinding, seedOrg, seedToken, uid, type Fixture, type Session,
} from './helpers';

let A: Fixture;
let B: Fixture;
let a: Session; // analyst of org A
const b: { finding: string; import: string; report: string; exception: string } = { finding: '', import: '', report: '', exception: '' };

beforeAll(async () => {
  A = await seedOrg('tena');
  B = await seedOrg('tenb');
  a = await login(A.users.analyst.email);
  const t = new Date().toISOString();
  b.finding = await seedFinding(B, { title: 'Bí mật của doanh nghiệp B' });
  b.import = uid('imp');
  await E.DB.prepare(`INSERT INTO imports (id,org_id,source_id,idempotency_key,format,status,asset_ids,actor,received_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(b.import, B.orgId, B.sources.json, 'k-b-1', 'JSON', 'SUCCEEDED', JSON.stringify([B.assets.web]), 'system', t, t).run();
  b.report = uid('rep');
  const key = `orgs/${B.orgId}/reports/${b.report}.csv`;
  await E.REPORTS.put(key, 'title\nBí mật của doanh nghiệp B\n');
  await E.DB.prepare('INSERT INTO reports (id,org_id,kind,format,filters,r2_key,bytes,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(b.report, B.orgId, 'TECHNICAL', 'CSV', '{}', key, 30, B.users.owner.id, t).run();
  b.exception = uid('exc');
  await E.DB.prepare(`INSERT INTO exceptions (id,org_id,asset_id,scope_type,scope_value,reason,approver_user_id,expires_at,status,created_by,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(b.exception, B.orgId, B.assets.web, 'PATH_PREFIX', '/public/', 'Ngoại lệ thử nghiệm của B',
    B.users.owner.id, hoursAhead(72), 'ACTIVE', B.users.owner.id, t, t).run();
});

describe('Cross-tenant access returns 404', () => {
  it('tenancy: org A member cannot use org B routes at all', async () => {
    for (const p of ['findings', 'imports', 'assets', 'exceptions', 'sources', 'reports', 'overview', 'projects']) {
      expect((await api(a, 'GET', `/api/orgs/${B.orgId}/${p}`)).status, p).toBe(404);
    }
    expect((await api(a, 'GET', `/api/orgs/${B.orgId}/findings/${b.finding}`)).status).toBe(404);
    expect((await api(a, 'GET', `/api/orgs/${B.orgId}/reports/${b.report}/download`)).status).toBe(404);
  });

  it('tenancy: org B object ids under org A path are 404 (findings, imports, report URL, assets, exceptions, sources)', async () => {
    const base = `/api/orgs/${A.orgId}`;
    const cases: [string, string, unknown?][] = [
      ['GET', `${base}/findings/${b.finding}`],
      ['PATCH', `${base}/findings/${b.finding}`, { status: 'CONFIRMED' }],
      ['GET', `${base}/imports/${b.import}`],
      ['GET', `${base}/reports/${b.report}/download`],
      ['GET', `${base}/assets/${B.assets.web}`],
      ['PATCH', `${base}/assets/${B.assets.web}`, { name: 'bị chiếm' }],
      ['PATCH', `${base}/exceptions/${b.exception}`, { reason: 'sửa ngoại lệ của doanh nghiệp khác' }],
      ['POST', `${base}/exceptions/${b.exception}/revoke`, {}],
      ['POST', `${base}/exceptions`, { asset_id: B.assets.web, scope_type: 'PATH_PREFIX', scope_value: '/x/', reason: 'ngoại lệ chéo doanh nghiệp', approver_user_id: A.users.owner.id, expires_at: hoursAhead(24) }],
      ['PATCH', `${base}/sources/${B.sources.json}`, { name: 'bị chiếm' }],
    ];
    const admin = await login(A.users.admin.email);
    for (const [m, p, body] of cases) {
      const r = await api(admin, m, p, body);
      expect(r.status, `${m} ${p} → ${r.text.slice(0, 200)}`).toBe(404);
    }
    const owner = await login(A.users.owner.email);
    expect((await api(owner, 'POST', `${base}/sources/${B.sources.json}/tokens`, { project_ids: [A.projects.p1] })).status).toBe(404);
    // B's data was not modified.
    const f = await E.DB.prepare('SELECT status FROM findings WHERE id = ?').bind(b.finding).first<{ status: string }>();
    expect(f?.status).toBe('NEW');
    const ex = await E.DB.prepare('SELECT status, reason FROM exceptions WHERE id = ?').bind(b.exception).first<{ status: string; reason: string }>();
    expect(ex).toEqual({ status: 'ACTIVE', reason: 'Ngoại lệ thử nghiệm của B' });
  });

  it('tenancy: list endpoints in org A never include org B rows', async () => {
    await seedFinding(A, { title: 'Lỗi của A' });
    const f = items(ok(await api(a, 'GET', `/api/orgs/${A.orgId}/findings?size=100`)));
    expect(f.length).toBeGreaterThan(0);
    expect(f.every((x: any) => x.id !== b.finding)).toBe(true);
    const imps = items(ok(await api(a, 'GET', `/api/orgs/${A.orgId}/imports`)));
    expect(imps.every((x: any) => x.id !== b.import)).toBe(true);
    const src = items(ok(await api(a, 'GET', `/api/orgs/${A.orgId}/sources`)));
    expect(src.map((s: any) => s.id).sort()).toEqual(Object.values(A.sources).sort());
    const ex = items(ok(await api(a, 'GET', `/api/orgs/${A.orgId}/exceptions`)));
    expect(ex.every((x: any) => x.id !== b.exception)).toBe(true);
    const rep = items(ok(await api(a, 'GET', `/api/orgs/${A.orgId}/reports`)));
    expect(rep.every((x: any) => x.id !== b.report)).toBe(true);
  });
});

describe('Ingestion tokens are tenant- and project-bound', () => {
  const ingest = (token: string, asset: string, key: string) => raw('/api/ingest/v1/findings', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(findingsDoc(asset, [{ rule_id: 'r1', title: 'Lỗi từ CI', severity: 'HIGH', location: '/a' }])),
  });
  const countB = async () => (await E.DB.prepare('SELECT count(*) n FROM findings WHERE org_id = ?').bind(B.orgId).first<{ n: number }>())!.n;

  it('tenancy: org A token cannot ingest into an org B asset (id or identifier)', async () => {
    const token = await seedToken(A, A.sources.json, [A.projects.p1, A.projects.p2]);
    const before = await countB();
    expect((await ingest(token, B.assets.web, 'x1')).status).toBe(404);
    expect((await ingest(token, B.assetIdentifiers.web, 'x2')).status).toBe(404);
    const s = await raw(`/api/ingest/v1/sarif?asset=${B.assets.web}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': 'x3' },
      body: JSON.stringify(sarif([{ ruleId: 'r', message: 'm', uri: 'a.ts' }])),
    });
    expect(s.status).toBe(404);
    expect(await countB()).toBe(before);
    // Positive control: same token into its own org's asset.
    const okRes = await ingest(token, A.assets.web, 'x4');
    expect(okRes.status, await okRes.clone().text()).toBe(202);
  });

  it('tenancy: rotated and revoked tokens stop working', async () => {
    const owner = await login(A.users.owner.email);
    const base = `/api/orgs/${A.orgId}/sources/${A.sources.json}/tokens`;
    const t1 = ok(await api(owner, 'POST', base, { project_ids: [A.projects.p1] }), [200, 201]);
    expect((await ingest(t1.token, A.assets.web, 'rot-1')).status).toBe(202);
    const id1 = (await E.DB.prepare('SELECT id FROM source_tokens WHERE prefix = ?').bind(t1.prefix).first<{ id: string }>())!.id;
    const t2 = ok(await api(owner, 'POST', `${base}/${id1}/rotate`, {}), [200, 201]);
    expect((await ingest(t1.token, A.assets.web, 'rot-2')).status).toBe(401);
    expect((await ingest(t2.token, A.assets.web, 'rot-3')).status).toBe(202);
    const id2 = (await E.DB.prepare('SELECT id FROM source_tokens WHERE prefix = ?').bind(t2.prefix).first<{ id: string }>())!.id;
    ok(await api(owner, 'POST', `${base}/${id2}/revoke`, {}), [200, 201, 204]);
    expect((await ingest(t2.token, A.assets.web, 'rot-4')).status).toBe(401);
    // Tokens are stored hashed only.
    const row = await E.DB.prepare('SELECT secret_hash FROM source_tokens WHERE id = ?').bind(id2).first<{ secret_hash: string }>();
    expect(row!.secret_hash).not.toContain(t2.token);
  });

  it('tenancy: token limited to project p1 cannot write to a p2 asset; invalid token → 401', async () => {
    const token = await seedToken(A, A.sources.json, [A.projects.p1]);
    expect((await ingest(token, A.assets.p2web, 'p2-1')).status).toBe(404);
    expect((await ingest(token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a'), A.assets.web, 'bad-1')).status).toBe(401);
    expect((await ingest('', A.assets.web, 'none-1')).status).toBe(401);
  });
});

describe('RBAC', () => {
  it('tenancy: engineer restricted to p1 cannot see or touch p2 findings', async () => {
    const p2f = await seedFinding(A, { asset: A.assets.p2web, project: A.projects.p2, title: 'Lỗi dự án 2' });
    const p1f = await seedFinding(A, { title: 'Lỗi dự án 1' });
    const eng = await login(A.users.engineerP1.email);
    const list = items(ok(await api(eng, 'GET', `/api/orgs/${A.orgId}/findings?size=100`)));
    expect(list.map((x: any) => x.id)).toContain(p1f);
    expect(list.map((x: any) => x.id)).not.toContain(p2f);
    expect((await api(eng, 'GET', `/api/orgs/${A.orgId}/findings/${p2f}`)).status).toBe(404);
    expect((await api(eng, 'PATCH', `/api/orgs/${A.orgId}/findings/${p2f}`, { status: 'IN_PROGRESS' })).status).toBe(404);
    expect((await api(eng, 'GET', `/api/orgs/${A.orgId}/assets/${A.assets.p2web}`)).status).toBe(404);
    // Unrestricted engineer does see it.
    const engAll = await login(A.users.engineer.email);
    expect((await api(engAll, 'GET', `/api/orgs/${A.orgId}/findings/${p2f}`)).status).toBe(200);
  });

  it('tenancy: auditor is read-only', async () => {
    const f = await seedFinding(A, { title: 'Lỗi cho kiểm toán' });
    const aud = await login(A.users.auditor.email);
    const base = `/api/orgs/${A.orgId}`;
    expect((await api(aud, 'GET', `${base}/findings`)).status).toBe(200);
    expect((await api(aud, 'GET', `${base}/audit`)).status).toBe(200);
    const writes: [string, string, unknown][] = [
      ['PATCH', `${base}/findings/${f}`, { status: 'CONFIRMED' }],
      ['POST', `${base}/assets`, { project_id: A.projects.p1, name: 'x', type: 'WEB', identifier: 'https://aud.test', environment: 'production', criticality: 'LOW', exposure: 'INTERNAL', tags: [] }],
      ['POST', `${base}/projects`, { name: 'x', key: 'aud-x' }],
      ['POST', `${base}/exceptions`, { asset_id: A.assets.web, scope_type: 'PATH_PREFIX', scope_value: '/a/', reason: 'kiểm toán không được ghi', approver_user_id: A.users.owner.id, expires_at: hoursAhead(24) }],
      ['POST', `${base}/imports/manual`, { asset_id: A.assets.web, title: 'x', severity: 'LOW' }],
      ['POST', `${base}/reports`, { kind: 'TECHNICAL', format: 'CSV', filters: {} }],
      ['POST', `${base}/sources`, { name: 'x', kind: 'JSON' }],
      ['POST', `${base}/members/invites`, { email: 'x@aud.test', role: 'ANALYST', project_ids: null }],
    ];
    for (const [m, p, body] of writes) {
      const r = await api(aud, m, p, body);
      expect(r.status, `${m} ${p} → ${r.text.slice(0, 200)}`).toBe(403);
    }
    const row = await E.DB.prepare('SELECT status FROM findings WHERE id = ?').bind(f).first<{ status: string }>();
    expect(row?.status).toBe('NEW');
  });

  it('tenancy: analyst cannot read audit log or manage members', async () => {
    expect((await api(a, 'GET', `/api/orgs/${A.orgId}/audit`)).status).toBe(403);
    expect((await api(a, 'POST', `/api/orgs/${A.orgId}/members/invites`, { email: 'y@x.test', role: 'OWNER', project_ids: null })).status).toBe(403);
  });
});

describe('Session, CSRF', () => {
  it('tenancy: unauthenticated → 401; missing or wrong CSRF → 403', async () => {
    expect((await api(null, 'GET', `/api/orgs/${A.orgId}/findings`)).status).toBe(401);
    expect((await api(null, 'GET', '/api/auth/me')).status).toBe(401);
    const s = await login(A.users.admin.email);
    const missing = await api(s, 'POST', `/api/orgs/${A.orgId}/projects`, { name: 'csrf', key: 'csrf-1' }, { csrf: false });
    expect(missing.status).toBe(403);
    expect(missing.body?.error?.code).toBe('csrf');
    const wrong = await api({ ...s, csrf: 'x'.repeat(s.csrf.length) }, 'PATCH', `/api/orgs/${A.orgId}/me/settings`, { name: 'đổi tên' });
    expect(wrong.status).toBe(403);
    const f = await seedFinding(A);
    expect((await api(s, 'PATCH', `/api/orgs/${A.orgId}/findings/${f}`, { status: 'CONFIRMED' }, { csrf: false })).status).toBe(403);
    const n = await E.DB.prepare("SELECT count(*) n FROM projects WHERE org_id = ? AND key = 'csrf-1'").bind(A.orgId).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it('tenancy: 10 failed logins for one email → 429', async () => {
    const email = A.users.auditor.email;
    const tryLogin = () => raw('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'sai-mat-khau-0' }) });
    for (let i = 0; i < 10; i++) expect((await tryLogin()).status).toBe(401);
    expect((await tryLogin()).status).toBe(429);
  });

  it('tenancy: wrong password is rejected without a session', async () => {
    const r = await raw('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: A.users.owner.email, password: 'sai-mat-khau' }) });
    expect(r.status).toBe(401);
    expect(r.headers.get('set-cookie') ?? '').not.toMatch(/nd_session=[^;]+/);
  });
});

describe('Redaction', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXItMTIzIn0.c2lnbmF0dXJlLXRlc3Qtb25seQ';
  const BEARER = 'Bearer AbCdEf0123456789SyntheticTokenValue';
  const PASSWORD_SECRET = 'Hunter2-SyntheticSecret';
  const evidence = `GET /api/me\nAuthorization: ${BEARER}\nCookie: sid=abc\nbody: {"password":"${PASSWORD_SECRET}"} jwt=${JWT}\npassword=${PASSWORD_SECRET}`;
  const assertRedacted = (s: string | null | undefined) => {
    expect(s ?? '').not.toContain(JWT);
    expect(s ?? '').not.toContain('AbCdEf0123456789SyntheticTokenValue');
    expect(s ?? '').not.toContain(PASSWORD_SECRET);
    expect(s ?? '').toMatch(/REDACTED/);
  };

  it('tenancy: evidence with JWT/Bearer/password is stored redacted (session JSON import, manual, token ingest)', async () => {
    const r1 = ok(await api(a, 'POST', `/api/orgs/${A.orgId}/imports/json?source_id=${A.sources.json}`,
      findingsDoc(A.assets.web, [{ id: 'red-1', rule_id: 'auth/leak', title: 'Lộ token trong phản hồi', severity: 'HIGH', location: '/api/me', evidence, recommendation: `Thu hồi ${JWT}` }]),
      { headers: { 'Idempotency-Key': 'red-json-1' } }), [200, 201, 202]);
    expect(r1.counts.new).toBe(1);
    const m = ok(await api(a, 'POST', `/api/orgs/${A.orgId}/imports/manual`, { asset_id: A.assets.web, title: 'Lộ mật khẩu thủ công', severity: 'MEDIUM', evidence }), [200, 201]);
    const token = await seedToken(A, A.sources.sarif, [A.projects.p1]);
    const r3 = await raw('/api/ingest/v1/findings', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': 'red-ing-1' },
      body: JSON.stringify(findingsDoc(A.assets.repo, [{ rule_id: 'auth/leak2', title: 'Lộ token qua CI', severity: 'LOW', location: 'ci.log', evidence }])),
    });
    expect(r3.status).toBe(202);

    const rows = await E.DB.prepare("SELECT id, title, evidence, recommendation FROM findings WHERE org_id = ? AND title IN ('Lộ token trong phản hồi','Lộ mật khẩu thủ công','Lộ token qua CI')").bind(A.orgId).all<{ id: string; evidence: string; recommendation: string }>();
    expect(rows.results).toHaveLength(3);
    for (const r of rows.results) assertRedacted(r.evidence);
    expect(rows.results.find((r) => r.id === (m.id ?? m.finding?.id))).toBeTruthy();
    const rec = rows.results.find((r: any) => r.title === 'Lộ token trong phản hồi')!.recommendation;
    expect(rec).not.toContain(JWT);
    // API output is redacted as well.
    const d = ok(await api(a, 'GET', `/api/orgs/${A.orgId}/findings/${rows.results[0].id}`));
    assertRedacted(d.evidence);
  });

  it('tenancy: failed import stores a redacted error and marks the source ERROR', async () => {
    const r = await api(a, 'POST', `/api/orgs/${A.orgId}/imports/json?source_id=${A.sources.json}`,
      { schema: 'noospire.findings/v1', asset: A.assets.web, findings: [{ title: `bad ${JWT}`, severity: `password=${PASSWORD_SECRET}` }] },
      { headers: { 'Idempotency-Key': 'red-fail-1' } });
    expect(r.status).toBe(422);
    expect(r.text).not.toContain(PASSWORD_SECRET);
    const imp = await E.DB.prepare("SELECT status, error FROM imports WHERE org_id = ? AND idempotency_key = 'red-fail-1'").bind(A.orgId).first<{ status: string; error: string }>();
    expect(imp?.status).toBe('FAILED');
    expect(imp?.error ?? '').not.toContain(PASSWORD_SECRET);
    expect(imp?.error ?? '').not.toContain(JWT);
    const src = await E.DB.prepare('SELECT health FROM sources WHERE id = ?').bind(A.sources.json).first<{ health: string }>();
    expect(src?.health).toBe('ERROR');
  });

  it('tenancy: audit meta never contains tokens, session or CSRF values', async () => {
    const owner = await login(A.users.owner.email);
    const minted = ok(await api(owner, 'POST', `/api/orgs/${A.orgId}/sources/${A.sources.sarif}/tokens`, { project_ids: [A.projects.p1] }), [200, 201]);
    expect(minted.token).toMatch(/^nst_/);
    const rotated = ok(await api(owner, 'POST', `/api/orgs/${A.orgId}/sources/${A.sources.sarif}/tokens/${(await tokenIdByPrefix(minted.prefix))}/rotate`, {}), [200, 201]);
    const secrets = [minted.token, rotated.token, owner.csrf, owner.cookie.split(';')[0].split('=')[1], PASSWORD_SECRET, JWT];
    const rows = await E.DB.prepare('SELECT action, meta, actor_label FROM audit_log WHERE org_id = ?').bind(A.orgId).all<{ action: string; meta: string; actor_label: string | null }>();
    const actions = rows.results.map((r) => r.action);
    expect(actions).toContain('token.create');
    expect(actions).toContain('token.rotate');
    for (const r of rows.results) {
      for (const s of secrets) {
        expect(r.meta, `${r.action} meta leaks a secret`).not.toContain(s);
        expect(r.actor_label ?? '').not.toContain(s);
      }
      expect(r.meta).not.toMatch(/nst_[a-z0-9]{8}_[a-z0-9]{20,}/);
    }
    const viaApi = ok(await api(owner, 'GET', `/api/orgs/${A.orgId}/audit?size=100`));
    const text = JSON.stringify(viaApi);
    for (const s of secrets) expect(text).not.toContain(s);
  });
});

async function tokenIdByPrefix(prefix: string): Promise<string> {
  const r = await E.DB.prepare('SELECT id FROM source_tokens WHERE prefix = ?').bind(prefix).first<{ id: string }>();
  return r?.id ?? 'missing';
}
