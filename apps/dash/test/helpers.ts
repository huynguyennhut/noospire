// Test helpers: HTTP client with cookie jar + CSRF, and synthetic fixtures written via env.DB.
// Everything here is local (miniflare D1/R2); no external network.
import { SELF, env } from 'cloudflare:test';
import { expect } from 'vitest';
import { hashPassword } from '../worker/lib/auth';
import { sha256Hex } from '../worker/lib/util';
import { runScheduled } from '../worker/routes/jobs';

export const BASE = 'https://dash.test';
export const PASSWORD = 'Test-only-Passw0rd!';

export interface TestEnv { DB: D1Database; REPORTS: R2Bucket; DEMO_SEED: string[]; DEMO_PASSWORD: string }
export const E = env as unknown as TestEnv;

let seq = 0;
export const uid = (p: string) => `${p}_t${Date.now().toString(36)}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const iso = (offsetHours = 0) => new Date(Date.now() + offsetHours * 3600_000).toISOString();
export const hoursAgo = (h: number) => iso(-h);
export const hoursAhead = (h: number) => iso(h);

/* ---------------- HTTP ---------------- */
export interface Session { cookie: string; csrf: string; userId?: string; email: string }

export interface ApiResult<T = any> { status: number; body: T; res: Response; text: string }

export async function raw(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, init);
}

function parseSetCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  const list = (res.headers as any).getSetCookie?.() ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
  for (const c of list as string[]) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  return out;
}

export async function login(email: string, password = PASSWORD): Promise<Session> {
  const res = await raw('/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  const text = await res.text();
  expect(res.status, `login ${email}: ${text}`).toBe(200);
  const body = JSON.parse(text);
  const cookies = parseSetCookies(res);
  expect(cookies.nd_session, 'nd_session cookie set').toBeTruthy();
  const csrf = body.csrf ?? decodeURIComponent(cookies.nd_csrf ?? '');
  return { cookie: `nd_session=${cookies.nd_session}; nd_csrf=${cookies.nd_csrf ?? csrf}`, csrf, userId: body.user?.id, email };
}

export interface CallOpts { csrf?: boolean; headers?: Record<string, string>; rawBody?: BodyInit; contentType?: string }

/** Calls the API as `s` (or anonymously). JSON body unless rawBody given. Unsafe methods send CSRF by default. */
export async function api<T = any>(s: Session | null, method: string, path: string, body?: unknown, o: CallOpts = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (s) headers.cookie = s.cookie;
  if (s && o.csrf !== false && !['GET', 'HEAD'].includes(method)) headers['x-csrf-token'] = s.csrf;
  let reqBody: BodyInit | undefined;
  if (o.rawBody !== undefined) { reqBody = o.rawBody; headers['content-type'] = o.contentType ?? 'application/octet-stream'; }
  else if (body !== undefined) { reqBody = JSON.stringify(body); headers['content-type'] = 'application/json'; }
  const res = await raw(path, { method, headers, body: reqBody });
  const ct = res.headers.get('content-type') ?? '';
  let text = '';
  let parsed: any = null;
  if (ct.includes('json')) { text = await res.text(); try { parsed = JSON.parse(text); } catch { parsed = null; } }
  else if (res.status !== 204) { text = await res.clone().text(); }
  return { status: res.status, body: parsed as T, res, text };
}

/** Asserts the status and returns the parsed body; failure message carries the response. */
export function ok<T = any>(r: ApiResult<T>, status: number | number[] = 200): T {
  const want = Array.isArray(status) ? status : [status];
  expect(want, `HTTP ${r.status} ${r.text.slice(0, 500)}`).toContain(r.status);
  return r.body;
}

/** List endpoints return `{items,...}`; some return a bare array. */
export const items = <T = any>(b: any): T[] => (Array.isArray(b) ? b : (b?.items ?? []));

/* ---------------- Fixtures ---------------- */
export type Role = 'OWNER' | 'ADMIN' | 'ANALYST' | 'ENGINEER' | 'AUDITOR';

export interface Fixture {
  orgId: string; slug: string; name: string;
  projects: { p1: string; p2: string };
  users: Record<'owner' | 'admin' | 'analyst' | 'engineer' | 'engineerP1' | 'auditor', { id: string; email: string; role: Role }>;
  assets: { web: string; repo: string; p2web: string };
  assetIdentifiers: { web: string; repo: string; p2web: string };
  sources: { sarif: string; json: string; manual: string };
}

let cachedHash: string | null = null;
async function pw(): Promise<string> { return (cachedHash ??= await hashPassword(PASSWORD)); }

export async function createUser(email: string, name = email): Promise<string> {
  const id = uid('usr');
  // Round 3 (qa3, additive): fixture users are email-verified (migration 0005 treats pre-existing accounts the same way).
  const t = iso();
  await E.DB.prepare('INSERT INTO users (id,email,name,password_hash,locale,created_at,email_verified_at) VALUES (?,?,?,?,?,?,?)')
    .bind(id, email, name, await pw(), 'vi', t, t).run();
  return id;
}

export async function addMember(orgId: string, userId: string, role: Role, projectIds: string[] | null = null) {
  await E.DB.prepare('INSERT INTO memberships (org_id,user_id,role,project_ids,created_at) VALUES (?,?,?,?,?)')
    .bind(orgId, userId, role, projectIds ? JSON.stringify(projectIds) : null, iso()).run();
}

/** Seeds an org with two projects, users for every role (+ an engineer restricted to p1), assets and sources. */
export async function seedOrg(label: string, settings: Record<string, unknown> = {}): Promise<Fixture> {
  const tag = uid('x').slice(2).toLowerCase().replace(/[^a-z0-9]/g, '');
  const orgId = uid('org');
  const slug = `${label}-${tag}`;
  const name = `Doanh nghiệp thử ${label} (test)`;
  const t = iso();
  const st = (sql: string, ...b: unknown[]) => E.DB.prepare(sql).bind(...b);
  const fullSettings = { default_due_days: { CRITICAL: 7, HIGH: 14, MEDIUM: 30, LOW: 90, INFO: 180 }, auditor_can_export: false, ...settings };
  await st('INSERT INTO organizations (id,name,slug,industry,settings,is_demo,created_at) VALUES (?,?,?,?,?,0,?)',
    orgId, name, slug, 'education', JSON.stringify(fullSettings), t).run();
  const p1 = uid('prj'), p2 = uid('prj');
  await E.DB.batch([
    st('INSERT INTO projects (id,org_id,name,key,created_at) VALUES (?,?,?,?,?)', p1, orgId, 'Dự án 1', 'p1', t),
    st('INSERT INTO projects (id,org_id,name,key,created_at) VALUES (?,?,?,?,?)', p2, orgId, 'Dự án 2', 'p2', t),
  ]);
  const users = {} as Fixture['users'];
  const roles: [keyof Fixture['users'], Role, string[] | null][] = [
    ['owner', 'OWNER', null], ['admin', 'ADMIN', null], ['analyst', 'ANALYST', null],
    ['engineer', 'ENGINEER', null], ['engineerP1', 'ENGINEER', [p1]], ['auditor', 'AUDITOR', null],
  ];
  for (const [k, role, pids] of roles) {
    const email = `${k.toLowerCase()}.${tag}@${label}.test`;
    const id = await createUser(email, `${k} ${label}`);
    await addMember(orgId, id, role, pids);
    users[k] = { id, email, role };
  }
  const assetIds = { web: uid('ast'), repo: uid('ast'), p2web: uid('ast') };
  const ident = { web: `https://web.${tag}.${label}.test`, repo: `git.${label}.test/${tag}/repo`, p2web: `https://p2.${tag}.${label}.test` };
  const asset = (id: string, project: string, nm: string, type: string, identifier: string, crit: string, exp: string) =>
    st(`INSERT INTO assets (id,org_id,project_id,name,type,identifier,environment,criticality,exposure,tags,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'production',?,?,'[]',?,?)`, id, orgId, project, nm, type, identifier, crit, exp, t, t);
  await E.DB.batch([
    asset(assetIds.web, p1, 'Cổng web', 'WEB', ident.web, 'HIGH', 'INTERNET'),
    asset(assetIds.repo, p1, 'Kho mã', 'REPOSITORY', ident.repo, 'MEDIUM', 'INTERNAL'),
    asset(assetIds.p2web, p2, 'Web dự án 2', 'WEB', ident.p2web, 'MEDIUM', 'INTERNET'),
  ]);
  const sources = { sarif: uid('src'), json: uid('src'), manual: uid('src') };
  const src = (id: string, nm: string, kind: string) =>
    st('INSERT INTO sources (id,org_id,project_id,name,kind,expected_interval_hours,health,created_at) VALUES (?,?,NULL,?,?,24,\'NEVER\',?)', id, orgId, nm, kind, t);
  await E.DB.batch([src(sources.sarif, 'CI SARIF', 'SARIF'), src(sources.json, 'JSON scanner', 'JSON'), src(sources.manual, 'Thủ công', 'MANUAL')]);
  return { orgId, slug, name, projects: { p1, p2 }, users, assets: assetIds, assetIdentifiers: ident, sources };
}

/** Inserts a finding directly (fixture, not via API). */
export async function seedFinding(fx: Fixture, o: { asset?: string; project?: string; title?: string; severity?: string; location?: string; status?: string; source?: string } = {}): Promise<string> {
  const id = uid('fnd');
  const t = iso();
  const title = o.title ?? `Lỗi thử nghiệm ${id}`;
  await E.DB.prepare(
    `INSERT INTO findings (id,org_id,project_id,asset_id,source_id,fingerprint,title,rule_id,location,severity,status,first_seen_at,last_seen_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(id, fx.orgId, o.project ?? fx.projects.p1, o.asset ?? fx.assets.web, o.source ?? fx.sources.manual, await sha256Hex(id),
    title, 'test/rule', o.location ?? '/x', o.severity ?? 'HIGH', o.status ?? 'NEW', t, t, t, t).run();
  return id;
}

/** Inserts a source token directly and returns the plaintext (format nst_<8>_<secret>). */
export async function seedToken(fx: Fixture, sourceId: string, projectIds: string[]): Promise<string> {
  const B32 = 'abcdefghijkmnpqrstuvwxyz23456789';
  const r = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => B32[b % 32]).join('');
  const prefix = r(8);
  const token = `nst_${prefix}_${r(40)}`;
  await E.DB.prepare('INSERT INTO source_tokens (id,org_id,source_id,prefix,secret_hash,project_ids,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(uid('tok'), fx.orgId, sourceId, prefix, await sha256Hex(token), JSON.stringify(projectIds), fx.users.owner.id, iso()).run();
  return token;
}

/** Applies the demo seed produced by scripts/seed-demo.mjs (bound by vitest.config.ts). */
export async function applyDemoSeed(): Promise<void> {
  const stmts = E.DEMO_SEED;
  for (let i = 0; i < stmts.length; i += 50) await E.DB.batch(stmts.slice(i, i + 50).map((s) => E.DB.prepare(s)));
}

/** Runs the cron entry (exception expiry, source lateness…) as the scheduled handler would. */
export async function runCron(at = new Date()): Promise<Record<string, unknown>> {
  return runScheduled(E as unknown as Parameters<typeof runScheduled>[0], at);
}

/* ---------------- Payloads ---------------- */
export function sarif(results: { ruleId: string; message: string; uri: string; line?: number; level?: 'error' | 'warning' | 'note' }[], tool = 'synthetic-sast') {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: tool, version: '1.0.0', rules: results.map((r) => ({ id: r.ruleId, shortDescription: { text: r.message } })) } },
      results: results.map((r) => ({
        ruleId: r.ruleId, level: r.level ?? 'error', message: { text: r.message },
        locations: [{ physicalLocation: { artifactLocation: { uri: r.uri }, region: { startLine: r.line ?? 1 } } }],
      })),
    }],
  };
}

export function findingsDoc(asset: string, findings: Record<string, unknown>[]) {
  return { schema: 'noospire.findings/v1', asset, generated_at: iso(), tool: { name: 'synthetic-scanner', version: '0.0.1' }, findings };
}
