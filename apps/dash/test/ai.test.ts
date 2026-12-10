// S6 AI layer. LOCAL SYNTHETIC TEST (miniflare D1) — the Anthropic API is mocked by a fetch spy;
// nothing leaves the test isolate (vitest.config.ts also blocks all egress). No real key is used:
// the "keys" below are fixed test-only strings.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app as tenantApp } from '../worker/index';
import { BASE, E, seedFinding, seedOrg, uid, type ApiResult, type Fixture, type Session } from './helpers';
import { tlogin } from './helpers-platform';
import { adminApi, adminLogin, createPlatformAdmin, setOrgLimits } from './helpers-admin';

const PLATFORM_KEY = 'test-only-platform-key-0000000000000000';
const BYO_KEY = 'test-only-byo-key-AAAABBBBCCCCDDDD9999';

/* ---------------- In-process client with an env override ---------------- */
async function call<T = any>(s: Session | null, method: string, path: string, body?: unknown, envOver: Record<string, unknown> = { ANTHROPIC_API_KEY: PLATFORM_KEY }): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (s) headers.cookie = s.cookie;
  if (s && method !== 'GET') headers['x-csrf-token'] = s.csrf;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const ctx = createExecutionContext();
  const res = await tenantApp.fetch(new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    { ...(env as object), ...envOver } as any, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: parsed as T, res, text };
}
const errOf = (r: ApiResult) => r.body?.error?.code;

/* ---------------- Mock Anthropic API ---------------- */
interface Captured { url: string; headers: Record<string, string>; body: any; raw: string }
type Responder = (req: Captured) => { stop_reason?: string; answer?: unknown; text?: string; usage?: Record<string, number>; status?: number; error?: { type: string; message: string } };
const GATEWAY = 'https://gw.example.net/anthropic';
let calls: Captured[] = [];
let responder: Responder = () => ({ answer: {} });

/** Ids (fields named "id") present in the prompt's <stored_data>. */
function promptIds(req: Captured): string[] {
  const user = String(req.body?.messages?.[0]?.content ?? '');
  const m = /<stored_data>\n([\s\S]*?)\n<\/stored_data>/.exec(user);
  const out: string[] = [];
  const walk = (v: any) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (typeof v.id === 'string') out.push(v.id); Object.values(v).forEach(walk); } };
  if (m) walk(JSON.parse(m[1]));
  return out;
}

function installMock() {
  calls = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = req.url;
    if (!url.startsWith('https://api.anthropic.com/') && !url.startsWith(GATEWAY + '/')) return new Response('blocked in test', { status: 599 });
    const raw = await req.text();
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const cap = { url, headers, body: JSON.parse(raw), raw };
    calls.push(cap);
    const r = responder(cap);
    if (r.status && r.status >= 400) {
      return new Response(JSON.stringify({ type: 'error', error: r.error ?? { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
      content: [{ type: 'text', text: r.text ?? JSON.stringify(r.answer ?? {}) }],
      stop_reason: r.stop_reason ?? 'end_turn', stop_sequence: null, stop_details: null,
      usage: { input_tokens: 1200, output_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...(r.usage ?? {}) },
    }), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
  });
}

const explainAnswer = (cited: string[], over: Record<string, unknown> = {}) => ({
  risk_summary: 'Kẻ tấn công có thể đọc dữ liệu khách hàng.', technical_detail: 'Bằng chứng cho thấy tiêu đề thiếu.',
  remediation_steps: ['Bật tiêu đề bảo mật'], verification_steps: ['Chạy lại đánh giá trong NoosPire'],
  confidence: 'MEDIUM', confidence_reason: 'Có một bằng chứng.', limitations: 'Chỉ dựa trên dữ liệu đã lưu.', cited, ...over,
});
/** Default: cite every id the prompt contained (a well-behaved model). */
const citeAll: Responder = (req) => ({ answer: explainAnswer(promptIds(req).filter((x) => /^(fnd|fev)_/.test(x))) });

async function seedEvidence(fx: Fixture, findingId: string, data: unknown, runId: string | null = null): Promise<string> {
  const id = uid('fev');
  await E.DB.prepare('INSERT INTO finding_evidence (id, org_id, finding_id, scan_run_id, engine_id, kind, data, observed_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(id, fx.orgId, findingId, runId, 'web_headers', 'HTTP_EXCHANGE', JSON.stringify(data), new Date().toISOString()).run();
  return id;
}

let A: Fixture, B: Fixture;
let sA: Record<string, Session>;
let sB: Session;

beforeAll(async () => {
  A = await seedOrg('aia');
  B = await seedOrg('aib');
  sA = {};
  for (const k of ['owner', 'admin', 'analyst', 'engineerP1', 'auditor'] as const) sA[k] = await tlogin(A.users[k].email);
  sB = await tlogin(B.users.owner.email);
});
beforeEach(async () => {
  installMock(); responder = citeAll;
  // Org A is shared by several tests: reset its metering so the per-user rate limit does not carry over.
  if (A) await E.DB.prepare('DELETE FROM ai_usage WHERE org_id = ?').bind(A.orgId).run();
});
afterEach(() => { vi.restoreAllMocks(); });

describe('AI: configuration', () => {
  it('returns 503 ai_not_configured without org or platform key and never calls the API', async () => {
    const f = await seedFinding(A);
    const st = await call(sA.owner, 'GET', `/api/orgs/${A.orgId}/ai/status`, undefined, {});
    expect(st.status).toBe(200);
    expect(st.body.configured).toBe(false);
    const r = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {}, {});
    expect(r.status).toBe(503);
    expect(errOf(r)).toBe('ai_not_configured');
    const ask = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/ask`, { question: 'Tình hình thế nào?' }, {});
    expect(errOf(ask)).toBe('ai_not_configured');
    expect(calls.length).toBe(0);
  });
});

describe('AI: explain a finding', () => {
  it('sends a redacted, tool-free structured request and caches the validated answer', async () => {
    const f = await seedFinding(A, { title: 'Thiếu tiêu đề bảo mật' });
    await E.DB.prepare('UPDATE findings SET evidence = ? WHERE id = ?')
      .bind('password=hunter2secretpw AKIAABCDEFGHIJKLMNOP contact admin@victim-corp.example', f).run();
    const ev = await seedEvidence(A, f, {
      request: { headers: { cookie: 'sessid=COOKIEVALUE-should-not-leave', authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXRlc3Q' } },
      response: { body: 'debug: api_key=zz_live_SECRETVALUE123456 token=ghp_abcdefghijklmnopqrstuvwxyz0123' },
    });
    const r = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, { locale: 'vi' });
    expect(r.status, r.text).toBe(200);
    expect(r.body.explanation.cached).toBe(false);
    expect(r.body.explanation.cited.sort()).toEqual([f, ev].sort());
    expect(r.body.explanation.evidence.map((e: any) => e.id)).toEqual([ev]);

    expect(calls.length).toBe(1);
    const req = calls[0];
    expect(req.url).toContain('/v1/messages');
    expect(req.body.model).toBe('claude-opus-5-5');
    expect(req.body.output_config.effort).toBe('medium');
    expect(req.body.output_config.format.type).toBe('json_schema');
    expect(req.body.fallbacks).toBe('default');
    expect(req.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(req.body.tools).toBeUndefined();
    expect(req.body.mcp_servers).toBeUndefined();
    // Redaction: none of the secrets / personal data reach the prompt.
    expect(req.raw).not.toContain('sessid');
    for (const secret of ['hunter2secretpw', 'AKIAABCDEFGHIJKLMNOP', 'admin@victim-corp.example', 'eyJhbGciOiJIUzI1NiJ9', 'SECRETVALUE123456', 'ghp_abcdefghijklmnopqrstuvwxyz0123']) {
      expect(req.raw, secret).not.toContain(secret);
    }

    // Cached: same evidence → no second upstream call; AUDITOR can read the cached text.
    const again = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, { locale: 'vi' });
    expect(again.body.explanation.cached).toBe(true);
    expect(calls.length).toBe(1);
    const usage = await E.DB.prepare('SELECT feature, outcome, input_tokens, output_tokens, key_source FROM ai_usage WHERE org_id = ?').bind(A.orgId).all();
    expect(usage.results.filter((u: any) => u.feature === 'EXPLAIN' && u.outcome === 'OK').length).toBeGreaterThanOrEqual(1);
    const aud = await E.DB.prepare(`SELECT meta FROM audit_log WHERE org_id = ? AND action = 'ai.explain' AND object_id = ?`).bind(A.orgId, f).all<{ meta: string }>();
    expect(aud.results.length).toBe(2);

    // A different locale or changed evidence is a new cache entry.
    await seedEvidence(A, f, { note: 'new observation' });
    const changed = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, { locale: 'vi' });
    expect(changed.body.explanation.cached).toBe(false);
    expect(calls.length).toBe(2);
  });

  it('drops answers that cite ids outside the finding (other org, invented) and caches nothing', async () => {
    const f = await seedFinding(A);
    const foreign = await seedFinding(B);
    for (const bad of [[f, foreign], [f, 'fev_inventedid12345678'], []]) {
      responder = () => ({ answer: explainAnswer(bad) });
      const r = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {});
      expect(r.status, JSON.stringify(bad)).toBe(502);
      expect(errOf(r)).toBe('ai_citation_invalid');
    }
    // An id smuggled into the prose (not in `cited`) is also rejected.
    responder = () => ({ answer: explainAnswer([f], { technical_detail: `Xem thêm ${foreign}` }) });
    expect(errOf(await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {}))).toBe('ai_citation_invalid');
    // Never claim secure.
    responder = () => ({ answer: explainAnswer([f], { risk_summary: 'Hệ thống của bạn hoàn toàn an toàn.' }) });
    expect(errOf(await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {}))).toBe('ai_citation_invalid');

    const cached = await call(sA.analyst, 'GET', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`);
    expect(cached.status).toBe(200);
    expect(cached.body.explanation).toBeNull();
    const rej = await E.DB.prepare(`SELECT COUNT(*) AS n FROM ai_usage WHERE org_id = ? AND outcome = 'CITATION_REJECTED'`).bind(A.orgId).first<{ n: number }>();
    expect(rej!.n).toBeGreaterThanOrEqual(5);
  });

  it('handles refusal and max_tokens stop reasons without caching', async () => {
    const f = await seedFinding(A);
    responder = () => ({ stop_reason: 'refusal', answer: {} });
    const r1 = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {});
    expect(r1.status).toBe(422);
    expect(errOf(r1)).toBe('ai_refused');
    responder = () => ({ stop_reason: 'max_tokens', answer: {} });
    expect(errOf(await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {}))).toBe('ai_truncated');
    expect((await call(sA.analyst, 'GET', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`)).body.explanation).toBeNull();
  });
});

describe('AI: tenant isolation', () => {
  it('org B cannot explain, read cached explanations of, or see usage of org A', async () => {
    const f = await seedFinding(A);
    expect((await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {})).status).toBe(200);
    const n = calls.length;
    // B's member using A's org id → 404 (not a member); using B's org id with A's finding → 404.
    expect((await call(sB, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {})).status).toBe(404);
    expect((await call(sB, 'GET', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`)).status).toBe(404);
    expect((await call(sB, 'POST', `/api/orgs/${B.orgId}/ai/findings/${f}/explain`, {})).status).toBe(404);
    expect((await call(sB, 'GET', `/api/orgs/${B.orgId}/ai/findings/${f}/explain`)).status).toBe(404);
    expect((await call(sB, 'GET', `/api/orgs/${A.orgId}/ai/status`)).status).toBe(404);
    const st = await call(sB, 'GET', `/api/orgs/${B.orgId}/ai/status`);
    expect(st.body.usage.used).toBe(0);
    expect(calls.length).toBe(n);
    // Project scope: an engineer limited to p1 cannot explain a p2 finding.
    const p2f = await seedFinding(A, { project: A.projects.p2, asset: A.assets.p2web });
    expect((await call(sA.engineerP1, 'POST', `/api/orgs/${A.orgId}/ai/findings/${p2f}/explain`, {})).status).toBe(404);
  });

  it('posture Q&A only sees and cites this org\'s data', async () => {
    const mine = await seedFinding(A, { title: 'TLS cũ trên cổng web', severity: 'CRITICAL' });
    const theirs = await seedFinding(B, { title: 'TLS cũ của doanh nghiệp B', severity: 'CRITICAL' });
    responder = (req) => {
      const ids = promptIds(req);
      expect(ids).toContain(mine);
      expect(ids).not.toContain(theirs);
      expect(req.raw).not.toContain(B.orgId);
      return { answer: { answer: `Có một phát hiện nghiêm trọng (${mine}).`, cited: [mine], not_assessed: ['Kho mã chưa được đánh giá'], confidence: 'MEDIUM' } };
    };
    const r = await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/ask`, { question: 'TLS có vấn đề gì không?', locale: 'vi' });
    expect(r.status, r.text).toBe(200);
    expect(r.body.cited).toEqual([mine]);
    expect(r.body.refs.findings.map((x: any) => x.id)).toEqual([mine]);
    expect(r.body.answer.not_assessed.length).toBe(1);

    responder = () => ({ answer: { answer: 'x', cited: [theirs], not_assessed: [], confidence: 'LOW' } });
    expect(errOf(await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/ask`, { question: 'TLS?' }))).toBe('ai_citation_invalid');
    responder = () => ({ answer: { answer: 'Your organization is fully secure.', cited: [mine], not_assessed: [], confidence: 'HIGH' } });
    expect(errOf(await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/ask`, { question: 'Are we safe?' }))).toBe('ai_citation_invalid');
    expect((await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'ai.ask'`).bind(A.orgId).first<{ n: number }>())!.n).toBeGreaterThanOrEqual(3);
  });

  it('posture Q&A on an org with no stored data accepts an empty citation list but still drops invented ids', async () => {
    const Z = await seedOrg('aiempty');
    await E.DB.prepare('UPDATE assets SET archived_at = ? WHERE org_id = ?').bind(new Date().toISOString(), Z.orgId).run();
    const s = await tlogin(Z.users.analyst.email);
    responder = () => ({ answer: { answer: 'Chưa có tài sản nào được đánh giá.', cited: [], not_assessed: ['Toàn bộ hệ thống'], confidence: 'LOW' } });
    const r = await call(s, 'POST', `/api/orgs/${Z.orgId}/ai/ask`, { question: 'Tình hình thế nào?', locale: 'vi' });
    expect(r.status, r.text).toBe(200);
    responder = () => ({ answer: { answer: 'x', cited: ['fnd_inventedinvented'], not_assessed: [], confidence: 'LOW' } });
    expect(errOf(await call(s, 'POST', `/api/orgs/${Z.orgId}/ai/ask`, { question: 'TLS?' }))).toBe('ai_citation_invalid');
  });
});

describe('AI: RBAC', () => {
  it('AUDITOR reads cached explanations but cannot generate; only OWNER/ADMIN set the key', async () => {
    const f = await seedFinding(A);
    expect((await call(sA.analyst, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {})).status).toBe(200);
    const n = calls.length;
    const gen = await call(sA.auditor, 'POST', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`, {});
    expect(gen.status).toBe(403);
    const read = await call(sA.auditor, 'GET', `/api/orgs/${A.orgId}/ai/findings/${f}/explain`);
    expect(read.status).toBe(200);
    expect(read.body.explanation.cited).toContain(f);
    expect((await call(sA.auditor, 'POST', `/api/orgs/${A.orgId}/ai/ask`, { question: 'Tổng quan?' })).status).toBe(403);
    expect(calls.length).toBe(n);
    for (const who of ['analyst', 'auditor', 'engineerP1'] as const) {
      expect((await call(sA[who], 'PUT', `/api/orgs/${A.orgId}/ai/key`, { api_key: BYO_KEY })).status, who).toBe(403);
    }
  });
});

describe('AI: BYO key', () => {
  it('is stored encrypted, never returned, and used instead of the platform key', async () => {
    const C = await seedOrg('aic');
    const owner = await tlogin(C.users.owner.email);
    const admin = await tlogin(C.users.admin.email);
    const analyst = await tlogin(C.users.analyst.email);
    const put = await call(owner, 'PUT', `/api/orgs/${C.orgId}/ai/key`, { api_key: BYO_KEY }, {});
    expect(put.status, put.text).toBe(200);
    expect(put.text).not.toContain(BYO_KEY);
    expect(put.body.org_key).toMatchObject({ set: true, hint: '••••9999' });
    const row = await E.DB.prepare('SELECT * FROM ai_settings WHERE org_id = ?').bind(C.orgId).first<Record<string, string>>();
    expect(JSON.stringify(row)).not.toContain(BYO_KEY);
    expect(row!.key_ciphertext).toMatch(/^v1\./);
    for (const s of [owner, admin, analyst]) {
      const st = await call(s, 'GET', `/api/orgs/${C.orgId}/ai/status`, undefined, {});
      expect(st.text).not.toContain(BYO_KEY);
      expect(st.text).not.toContain('v1.');
      expect(st.body.configured).toBe(true);
      expect(st.body.key_source).toBe('ORG');
    }
    expect((await call(analyst, 'GET', `/api/orgs/${C.orgId}/ai/status`, undefined, {})).body.org_key.hint).toBeNull();
    const aud = await E.DB.prepare(`SELECT meta FROM audit_log WHERE org_id = ? AND action = 'ai.key_set'`).bind(C.orgId).all<{ meta: string }>();
    expect(aud.results.length).toBe(1);
    expect(JSON.stringify(aud.results)).not.toContain(BYO_KEY);

    // No platform key configured: the org key is used.
    const f = await seedFinding(C);
    const r = await call(analyst, 'POST', `/api/orgs/${C.orgId}/ai/findings/${f}/explain`, {}, {});
    expect(r.status, r.text).toBe(200);
    const h = calls.at(-1)!.headers;
    expect(`${h['x-api-key'] ?? ''} ${h.authorization ?? ''}`.includes(BYO_KEY), 'request authenticated with the org key').toBe(true);
    expect((await E.DB.prepare('SELECT key_source FROM ai_usage WHERE org_id = ?').bind(C.orgId).first<{ key_source: string }>())!.key_source).toBe('ORG');

    // A rejected key maps to ai_key_invalid without echoing it.
    responder = () => ({ status: 401 });
    const bad = await call(analyst, 'POST', `/api/orgs/${C.orgId}/ai/findings/${f}/explain`, { refresh: true }, {});
    expect(bad.status).toBe(502);
    expect(errOf(bad)).toBe('ai_key_invalid');
    expect(bad.text).not.toContain(BYO_KEY);

    // Clearing the key → not configured again.
    expect((await call(owner, 'DELETE', `/api/orgs/${C.orgId}/ai/key`, undefined, {})).status).toBe(200);
    expect(errOf(await call(analyst, 'POST', `/api/orgs/${C.orgId}/ai/findings/${f}/explain`, { refresh: true }, {}))).toBe('ai_not_configured');
  });
});

describe('AI: budget and rate limit', () => {
  it('enforces the monthly token budget and emits ai.budget_exhausted once', async () => {
    const D = await seedOrg('aid');
    await setOrgLimits(D.orgId, { ai_tokens_per_month: 2000 });
    const s = await tlogin(D.users.analyst.email);
    const f1 = await seedFinding(D);
    const f2 = await seedFinding(D);
    responder = (req) => ({ ...citeAll(req), usage: { input_tokens: 1500, output_tokens: 600 } });
    expect((await call(s, 'POST', `/api/orgs/${D.orgId}/ai/findings/${f1}/explain`, {})).status).toBe(200);
    const n = calls.length;
    const r = await call(s, 'POST', `/api/orgs/${D.orgId}/ai/findings/${f2}/explain`, {});
    expect(r.status).toBe(429);
    expect(errOf(r)).toBe('ai_budget_exhausted');
    expect(r.body.error.details).toMatchObject({ limit: 2000, used: 2100 });
    expect(calls.length).toBe(n);
    // Cached answers stay readable when the budget is used up.
    expect((await call(s, 'POST', `/api/orgs/${D.orgId}/ai/findings/${f1}/explain`, {})).body.explanation.cached).toBe(true);
    const ev = await E.DB.prepare(`SELECT COUNT(*) AS n FROM notification_events WHERE org_id = ? AND kind = 'ai.budget_exhausted'`).bind(D.orgId).first<{ n: number }>();
    expect(ev!.n).toBe(1);
    const st = await call(s, 'GET', `/api/orgs/${D.orgId}/ai/status`);
    expect(st.body.usage).toMatchObject({ used: 2100, limit: 2000 });
  });

  it('rate-limits upstream calls per user', async () => {
    const G = await seedOrg('aig');
    const s = await tlogin(G.users.analyst.email);
    const t = new Date().toISOString();
    await E.DB.batch(Array.from({ length: 10 }, () => E.DB.prepare(
      `INSERT INTO ai_usage (id, org_id, user_id, feature, model, key_source, outcome, created_at) VALUES (?,?,?,'EXPLAIN','claude-opus-5-5','PLATFORM','OK',?)`,
    ).bind(uid('aiu'), G.orgId, G.users.analyst.id, t)));
    const f = await seedFinding(G);
    const r = await call(s, 'POST', `/api/orgs/${G.orgId}/ai/findings/${f}/explain`, {});
    expect(r.status).toBe(429);
    expect(errOf(r)).toBe('ai_rate_limited');
    // Another user of the same org is not limited.
    const o = await tlogin(G.users.owner.email);
    expect((await call(o, 'POST', `/api/orgs/${G.orgId}/ai/findings/${f}/explain`, {})).status).toBe(200);
  });
});

describe('AI: scan-run change analysis', () => {
  it('diffs two runs of the same asset and exposes the narrative to the executive report', async () => {
    const H = await seedOrg('aih');
    const s = await tlogin(H.users.analyst.email);
    const t0 = new Date(Date.now() - 3600_000).toISOString();
    const t1 = new Date().toISOString();
    const run1 = uid('run'), run2 = uid('run'), other = uid('run');
    const ins = (id: string, asset: string, at: string) => E.DB.prepare(`INSERT INTO scan_runs (id, org_id, project_id, asset_id, profile_id, status, trigger, created_at, finished_at)
      VALUES (?,?,?,?, 'QUICK', 'SUCCEEDED', 'MANUAL', ?, ?)`).bind(id, H.orgId, H.projects.p1, asset, at, at);
    await E.DB.batch([ins(run1, H.assets.web, t0), ins(run2, H.assets.web, t1), ins(other, H.assets.repo, t1)]);
    const fixedF = await seedFinding(H, { title: 'Đã sửa' });
    const stillF = await seedFinding(H, { title: 'Vẫn còn' });
    const newF = await seedFinding(H, { title: 'Mới', severity: 'CRITICAL' });
    await seedEvidence(H, fixedF, { a: 1 }, run1);
    await seedEvidence(H, stillF, { a: 1 }, run1);
    await seedEvidence(H, stillF, { a: 2 }, run2);
    await seedEvidence(H, newF, { a: 3 }, run2);
    let diffSeen: any = null;
    responder = (req) => {
      const m = /<stored_data>\n([\s\S]*?)\n<\/stored_data>/.exec(req.body.messages[0].content);
      diffSeen = JSON.parse(m![1]);
      return { answer: { headline: 'Một lỗi mới nghiêm trọng.', executive_narrative: 'Lần đánh giá này phát hiện một lỗi nghiêm trọng mới và một lỗi đã được khắc phục.',
        key_changes: ['Mới: lỗi nghiêm trọng'], next_steps: ['Sửa lỗi mới'], confidence: 'MEDIUM', cited: [newF, fixedF] } };
    };
    const r = await call(s, 'POST', `/api/orgs/${H.orgId}/ai/scans/${run2}/summary`, { locale: 'vi' });
    expect(r.status, r.text).toBe(200);
    expect(diffSeen.base.id).toBe(run1);
    expect(r.body.summary.diff.counts).toEqual({ new: 1, resolved: 1, still_present: 1 });
    expect(r.body.summary.diff.new[0].id).toBe(newF);
    expect(r.body.summary.diff.resolved[0].id).toBe(fixedF);
    expect(r.body.summary.diff.still_present[0].id).toBe(stillF);
    // Cached summary is readable by the auditor (scan.read).
    const aud = await tlogin(H.users.auditor.email);
    expect((await call(aud, 'GET', `/api/orgs/${H.orgId}/ai/scans/${run2}/summary?locale=vi`)).body.summary.answer.headline).toBe('Một lỗi mới nghiêm trọng.');
    // Comparing with a run of another asset is refused.
    const bad = await call(s, 'POST', `/api/orgs/${H.orgId}/ai/scans/${run2}/summary`, { compare_to: other });
    expect(bad.status).toBe(422);
    // Report hook: the executive report data carries the narrative.
    const { gatherReportData } = await import('../worker/lib/report-data');
    const org = { orgId: H.orgId, role: 'OWNER', projectIds: null, settings: {}, status: 'ACTIVE', plan: 'STANDARD', limits: {} } as any;
    const d = await gatherReportData(E.DB, org, 'EXECUTIVE', {}, { nowIso: new Date(Date.now() + 1000).toISOString() });
    expect(d.ai_narratives?.[0]?.text).toContain('lỗi nghiêm trọng mới');
  });
});

describe('AI: admin usage panel', () => {
  it('shows per-org token usage read-only, never the key', async () => {
    const K = await seedOrg('aik');
    const owner = await tlogin(K.users.owner.email);
    await call(owner, 'PUT', `/api/orgs/${K.orgId}/ai/key`, { api_key: BYO_KEY }, {});
    const f = await seedFinding(K);
    expect((await call(owner, 'POST', `/api/orgs/${K.orgId}/ai/findings/${f}/explain`, {}, {})).status).toBe(200);
    const sa = await adminLogin((await createPlatformAdmin('SUPPORT', 'aisupport')).email);
    const r = await adminApi(sa, 'GET', `/api/admin/ai/orgs/${K.orgId}/usage`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.current.used).toBe(1600);
    expect(r.body.limit).toBe(200000);
    expect(r.body.key_source).toBe('ORG');
    expect(r.text).not.toContain(BYO_KEY);
    expect(r.text).not.toContain('9999');
    expect((await adminApi(sa, 'GET', `/api/admin/ai/orgs/org_missing_x/usage`)).status).toBe(404);
    // Limit is editable through the existing admin plan/limits route.
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'aisuper')).email);
    const p = await adminApi(sup, 'PATCH', `/api/admin/orgs/${K.orgId}/plan`, { plan: 'STANDARD', limits: { ai_tokens_per_month: 500000 } });
    expect(p.status, p.text).toBe(200);
    expect(p.body.limits.ai_tokens_per_month).toBe(500000);
  });
});

describe('AI: third-party gateway and switches', () => {
  it('routes the platform key through an https gateway, retries without rejected beta params and validates output itself', async () => {
    const M = await seedOrg('aim');
    const s = await tlogin(M.users.analyst.email);
    const gwEnv = { ANTHROPIC_API_KEY: PLATFORM_KEY, ANTHROPIC_BASE_URL: GATEWAY };
    const st = await call(s, 'GET', `/api/orgs/${M.orgId}/ai/status`, undefined, gwEnv);
    expect(st.body).toMatchObject({ configured: true, provider: 'gateway', platform_provider: 'gateway', key_source: 'PLATFORM' });

    const f = await seedFinding(M);
    let n = 0;
    responder = (req) => {
      n++;
      if (req.body.fallbacks !== undefined) return { status: 400, error: { type: 'invalid_request_error', message: 'Unknown parameter: fallbacks (beta not supported)' } };
      // Gateway ignores output_config.format and wraps the JSON in prose + a code fence.
      return { text: 'Here you go:\n```json\n' + JSON.stringify(explainAnswer([f])) + '\n```' };
    };
    const r = await call(s, 'POST', `/api/orgs/${M.orgId}/ai/findings/${f}/explain`, {}, gwEnv);
    expect(r.status, r.text).toBe(200);
    expect(n).toBe(2);
    expect(calls[0].url.startsWith(GATEWAY + '/')).toBe(true);
    expect(calls[1].body.fallbacks).toBeUndefined();
    expect(calls[1].headers['anthropic-beta'] ?? '').not.toContain('server-side-fallback');
    expect(calls[1].body.output_config?.effort).toBe('medium');
    expect((await E.DB.prepare('SELECT provider FROM ai_usage WHERE org_id = ?').bind(M.orgId).first<{ provider: string }>())!.provider).toBe('gateway');

    // Output that does not match the schema is dropped (ai_bad_output), even with valid citations.
    responder = () => ({ answer: { risk_summary: 'x', cited: [f] } });
    const bad = await call(s, 'POST', `/api/orgs/${M.orgId}/ai/findings/${f}/explain`, { refresh: true }, gwEnv);
    expect(bad.status).toBe(502);
    expect(errOf(bad)).toBe('ai_bad_output');
    responder = () => ({ text: 'Sorry, I cannot produce JSON.' });
    expect(errOf(await call(s, 'POST', `/api/orgs/${M.orgId}/ai/findings/${f}/explain`, { refresh: true }, gwEnv))).toBe('ai_bad_output');
    // A non-beta 400 is not retried.
    const before = calls.length;
    responder = () => ({ status: 400, error: { type: 'invalid_request_error', message: 'prompt is too long' } });
    expect(errOf(await call(s, 'POST', `/api/orgs/${M.orgId}/ai/findings/${f}/explain`, { refresh: true }, gwEnv))).toBe('ai_upstream_error');
    expect(calls.length - before).toBe(1);
  });

  it('treats a non-https gateway URL as not configured and keeps BYO keys on the official API unless opted in', async () => {
    const P = await seedOrg('aip');
    const owner = await tlogin(P.users.owner.email);
    const f = await seedFinding(P);
    for (const badUrl of ['http://gw.example.net', 'https://user:pw@gw.example.net', 'not a url']) {
      const env = { ANTHROPIC_API_KEY: PLATFORM_KEY, ANTHROPIC_BASE_URL: badUrl };
      const r = await call(owner, 'POST', `/api/orgs/${P.orgId}/ai/findings/${f}/explain`, {}, env);
      expect(errOf(r), badUrl).toBe('ai_not_configured');
      expect((await call(owner, 'GET', `/api/orgs/${P.orgId}/ai/status`, undefined, env)).body.gateway_invalid).toBe(true);
    }
    expect(calls.length).toBe(0);
    const gwEnv = { ANTHROPIC_API_KEY: PLATFORM_KEY, ANTHROPIC_BASE_URL: GATEWAY };
    expect((await call(owner, 'PUT', `/api/orgs/${P.orgId}/ai/key`, { api_key: BYO_KEY }, gwEnv)).status).toBe(200);
    expect((await call(owner, 'POST', `/api/orgs/${P.orgId}/ai/findings/${f}/explain`, {}, gwEnv)).status).toBe(200);
    expect(calls.at(-1)!.url.startsWith('https://api.anthropic.com/')).toBe(true);
    expect((await call(owner, 'GET', `/api/orgs/${P.orgId}/ai/status`, undefined, gwEnv)).body).toMatchObject({ provider: 'anthropic', key_source: 'ORG' });
    expect((await call(owner, 'PATCH', `/api/orgs/${P.orgId}/ai/settings`, { byo_use_gateway: true }, gwEnv)).status).toBe(200);
    expect((await call(owner, 'POST', `/api/orgs/${P.orgId}/ai/findings/${f}/explain`, { refresh: true }, gwEnv)).status).toBe(200);
    expect(calls.at(-1)!.url.startsWith(GATEWAY + '/')).toBe(true);
  });

  it('org OWNER/ADMIN and platform SUPERADMIN can turn AI off; cached answers stay readable', async () => {
    const Q = await seedOrg('aiq');
    const owner = await tlogin(Q.users.owner.email);
    const analyst = await tlogin(Q.users.analyst.email);
    const f = await seedFinding(Q);
    expect((await call(analyst, 'POST', `/api/orgs/${Q.orgId}/ai/findings/${f}/explain`, {})).status).toBe(200);
    expect((await call(analyst, 'PATCH', `/api/orgs/${Q.orgId}/ai/settings`, { enabled: false })).status).toBe(403);
    expect((await call(owner, 'PATCH', `/api/orgs/${Q.orgId}/ai/settings`, { enabled: false })).body.enabled).toBe(false);
    const off = await call(analyst, 'POST', `/api/orgs/${Q.orgId}/ai/findings/${f}/explain`, { refresh: true });
    expect(off.status).toBe(403);
    expect(errOf(off)).toBe('ai_disabled');
    expect(errOf(await call(analyst, 'POST', `/api/orgs/${Q.orgId}/ai/ask`, { question: 'Tổng quan?' }))).toBe('ai_disabled');
    expect((await call(analyst, 'GET', `/api/orgs/${Q.orgId}/ai/findings/${f}/explain`)).body.explanation.cached).toBe(true);
    expect((await call(owner, 'PATCH', `/api/orgs/${Q.orgId}/ai/settings`, { enabled: true })).body.enabled).toBe(true);

    const support = await adminLogin((await createPlatformAdmin('SUPPORT', 'aiqsup')).email);
    expect((await adminApi(support, 'PATCH', `/api/admin/ai/orgs/${Q.orgId}`, { ai_enabled: false })).status).toBe(403);
    const sup = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'aiqsa')).email);
    const p = await adminApi(sup, 'PATCH', `/api/admin/ai/orgs/${Q.orgId}`, { ai_enabled: false, reason: 'test' });
    expect(p.status, p.text).toBe(200);
    expect(p.body).toMatchObject({ enabled: false, platform_disabled: true, org_enabled: true });
    const blocked = await call(analyst, 'POST', `/api/orgs/${Q.orgId}/ai/findings/${f}/explain`, { refresh: true });
    expect(errOf(blocked)).toBe('ai_disabled');
    // The org cannot override the platform switch.
    await call(owner, 'PATCH', `/api/orgs/${Q.orgId}/ai/settings`, { enabled: true });
    expect(errOf(await call(analyst, 'POST', `/api/orgs/${Q.orgId}/ai/findings/${f}/explain`, { refresh: true }))).toBe('ai_disabled');
    const u = await adminApi(sup, 'GET', `/api/admin/ai/orgs/${Q.orgId}/usage`);
    expect(u.body).toMatchObject({ enabled: false, platform_provider: 'anthropic' });
  });
});
