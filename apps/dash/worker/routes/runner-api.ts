import { pumpBatches } from '../lib/automation';
import { pollScanWatches } from '../lib/telegram/commands/scan';
import { reportsTick } from './jobs';
import { redact } from '../lib/redact';
// OWNER: orchestrator. Self-hosted runner API (`/api/runner/v1/*`), no session/CSRF.
// Auth: `Authorization: Bearer nrn_<8>_<40>` (sha256 stored in runners.token_hash; shown once at creation).
// A runner can only lease engines it advertised, and only complete/progress jobs it currently leases.
// Findings are bound to the job's org/asset — the payload never names either.
import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { Env } from '../lib/types';
import { HttpError, parseWith, readBodyText, readJsonBody } from '../lib/errors';
import { now, parseJson, randomToken, safeEqual, sha256Hex } from '../lib/util';
import { EngineResultSchema } from '../lib/engine-ingest';
import { RUNNER_LEASE_GRACE_S, WORKER_LEASE_S, completeJob, leaseJobs, requeueExpired, type JobRow } from '../lib/orchestrator';
import type { EngineResult } from '../engines/types';

export const RUNNER_TOKEN_RE = /^nrn_([a-z0-9]{8})_([a-z0-9]{40})$/;
export const MAX_COMPLETE_BYTES = 4 * 1024 * 1024;

export async function mintRunnerToken(): Promise<{ token: string; prefix: string; hash: string }> {
  const prefix = randomToken(8);
  const token = `nrn_${prefix}_${randomToken(40)}`;
  return { token, prefix, hash: await sha256Hex(token) };
}

interface RunnerRow { id: string; name: string; token_hash: string; token_prefix: string; engines: string; version: string | null; disabled_at: string | null }
type RunnerEnv = { Bindings: Env; Variables: { runner: RunnerRow } };

const requireRunner: MiddlewareHandler<RunnerEnv> = async (c, next) => {
  const token = (c.req.header('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!RUNNER_TOKEN_RE.test(token)) throw new HttpError(401, 'unauthenticated', 'Runner token required');
  const hash = await sha256Hex(token);
  const row = await c.env.DB.prepare('SELECT id, name, token_hash, token_prefix, engines, version, disabled_at FROM runners WHERE token_hash = ?').bind(hash).first<RunnerRow>();
  if (!row || !safeEqual(row.token_hash, hash) || row.disabled_at) throw new HttpError(401, 'unauthenticated', 'Invalid or disabled runner token');
  c.set('runner', row);
  await next();
};

const r = new Hono<RunnerEnv>();
r.use('*', requireRunner);

/* ---- heartbeat: register advertised engine manifests (server-side re-validation) ---- */
const ManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9_]{3,40}$/),
  name: z.string().trim().min(1).max(120),
  version: z.string().trim().min(1).max(50),
  category: z.enum(['DISCOVERY', 'NETWORK', 'WEB', 'API', 'EMAIL', 'CLOUD', 'SUPPLY_CHAIN']),
  tier: z.enum(['L0', 'L1', 'L2']),
  execution: z.literal('RUNNER').default('RUNNER'),
  capabilities: z.array(z.string().max(60)).max(30).default([]),
  asset_types: z.array(z.enum(['WEB', 'API', 'DOMAIN', 'SUBDOMAIN', 'IP_ADDRESS', 'CERTIFICATE', 'SERVER'])).min(1).max(10),
  requires: z.object({ ownership: z.literal(true), scope: z.literal(true), consent: z.boolean(), credentials: z.boolean() }),
  risk: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  destructive: z.literal(false),
  config_schema: z.record(z.unknown()).default({}),
  input_schema: z.record(z.unknown()).default({}),
  output_schema: z.literal('noospire.engine-result/v1'),
  timeout_s: z.number().int().min(10).max(3600),
  rate_limit: z.object({ rps: z.number().min(0.1).max(50), max_requests: z.number().int().min(1).max(100_000) }),
  concurrency: z.object({ per_org: z.number().int().min(1).max(10), global: z.number().int().min(1).max(100) }),
  health: z.record(z.unknown()).default({}),
  docs: z.object({ vi: z.string().max(4000), en: z.string().max(4000), upstream: z.string().url().max(500).optional() }),
  normalization: z.record(z.unknown()).default({}),
}).passthrough();

const HeartbeatSchema = z.object({ version: z.string().trim().min(1).max(50), engines: z.array(z.unknown()).max(50).default([]) });

r.post('/heartbeat', async (c) => {
  const runner = c.get('runner');
  const b = parseWith(HeartbeatSchema, await readJsonBody(c.req, 512 * 1024));
  const db = c.env.DB;
  const t = now();
  const accepted: string[] = [];
  const rejected: { id: string | null; reason: string }[] = [];
  const existing = new Map((await db.prepare('SELECT id, execution FROM engine_registry').all<{ id: string; execution: string }>()).results.map((x) => [x.id, x.execution]));
  const stmts: D1PreparedStatement[] = [];
  for (const raw of b.engines) {
    const p = ManifestSchema.safeParse(raw);
    const rid = (raw as { id?: unknown })?.id;
    if (!p.success) { rejected.push({ id: typeof rid === 'string' ? rid.slice(0, 40) : null, reason: `invalid_manifest: ${p.error.issues.slice(0, 3).map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` }); continue; }
    const m = p.data;
    if (m.tier === 'L2') { rejected.push({ id: m.id, reason: 'tier_L2_not_available' }); continue; }
    if (existing.get(m.id) === 'WORKER') { rejected.push({ id: m.id, reason: 'id_reserved_by_worker_engine' }); continue; }
    const json = JSON.stringify({ ...m, execution: 'RUNNER' });
    if (json.length > 64 * 1024) { rejected.push({ id: m.id, reason: 'manifest_too_large' }); continue; }
    // New engines: HIGH risk starts disabled. Existing rows keep the admin's enabled flag.
    stmts.push(db.prepare(
      `INSERT INTO engine_registry (id, name, category, tier, execution, manifest, current_version, enabled, health, health_checked_at, updated_at)
       VALUES (?,?,?,?, 'RUNNER', ?,?,?, 'HEALTHY', ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, category = excluded.category, tier = excluded.tier, manifest = excluded.manifest,
         current_version = excluded.current_version, health = 'HEALTHY', health_checked_at = excluded.health_checked_at, updated_at = excluded.updated_at
       WHERE engine_registry.execution = 'RUNNER'`,
    ).bind(m.id, m.name, m.category, m.tier, json, m.version, m.risk === 'HIGH' ? 0 : 1, t, t));
    stmts.push(db.prepare('INSERT OR IGNORE INTO engine_versions (engine_id, version, manifest, registered_at) VALUES (?,?,?,?)').bind(m.id, m.version, json, t));
    accepted.push(m.id);
  }
  stmts.push(db.prepare('UPDATE runners SET engines = ?, version = ?, last_heartbeat_at = ? WHERE id = ?').bind(JSON.stringify(accepted), b.version, t, runner.id));
  await db.batch(stmts);
  return c.json({ runner_id: runner.id, accepted, rejected, server_time: t, lease_s_default: WORKER_LEASE_S });
});

/* ---- lease ---- */
const LeaseSchema = z.object({ engines: z.array(z.string().regex(/^[a-z0-9_]{3,40}$/)).min(1).max(50), max: z.number().int().min(1).max(4).default(1) });

r.post('/lease', async (c) => {
  const runner = c.get('runner');
  const b = parseWith(LeaseSchema, await readJsonBody(c.req, 16 * 1024));
  const advertised = new Set(parseJson<string[]>(runner.engines, []));
  const engines = b.engines.filter((e) => advertised.has(e));
  await requeueExpired(c.env.DB);
  const jobs = await leaseJobs(c.env.DB, { execution: 'RUNNER', leasedBy: runner.id, engines, max: b.max });
  const orgs = [...new Set(jobs.map((j) => j.org_id))];
  const unmasked = new Set(orgs.length ? (await c.env.DB.prepare(`SELECT id, limits FROM organizations WHERE id IN (${orgs.map(() => '?').join(',')})`).bind(...orgs)
    .all<{ id: string; limits: string }>()).results.filter((o) => parseJson<{ evidence_unmasked?: boolean }>(o.limits, {}).evidence_unmasked === true).map((o) => o.id) : []);
  const update = Promise.all([...new Set(jobs.map(j => j.run_id))].map(runId => pollScanWatches(c.env, 25, runId))).catch(() => undefined);
  try { c.executionCtx.waitUntil(update); } catch { await update; }
  return c.json({
    jobs: jobs.map((j) => ({
      id: j.id, run_id: j.run_id, engine_id: j.engine_id, attempt: j.attempts, timeout_s: j.timeout_s, lease_expires_at: j.lease_expires_at,
      unmasked: unmasked.has(j.org_id),
      input: parseJson(j.input, {}),
    })),
    ignored_engines: b.engines.filter((e) => !advertised.has(e)),
  });
});

async function heldJob(c: { env: Env; get: (k: 'runner') => RunnerRow }, jobId: string): Promise<JobRow> {
  const runner = c.get('runner');
  const j = await c.env.DB.prepare('SELECT * FROM scan_jobs WHERE id = ?').bind(jobId).first<JobRow>();
  // Same answer for "missing" and "someone else's" — a runner never learns about other jobs.
  if (!j || j.leased_by !== runner.id || j.execution !== 'RUNNER') throw new HttpError(404, 'not_found', 'Job not leased by this runner');
  if (j.status !== 'LEASED') throw new HttpError(409, 'job_not_leased', `Job is ${j.status}`, { status: j.status });
  if (!j.lease_expires_at || j.lease_expires_at < now()) {
    await requeueExpired(c.env.DB);
    throw new HttpError(409, 'lease_expired', 'Lease expired; the job was returned to the queue');
  }
  return j;
}

/* ---- progress: extends the lease (bounded by timeout_s + grace from first start) ---- */
const ProgressSchema = z.object({ message: z.string().max(500).optional(), percent: z.number().min(0).max(100).optional() });
r.post('/jobs/:id/progress', async (c) => {
  const progress = parseWith(ProgressSchema, await readJsonBody(c.req, 8 * 1024));
  const j = await heldJob(c, c.req.param('id'));
  const t = now();
  const cap = new Date(new Date(j.started_at ?? t).getTime() + (j.timeout_s * j.attempts + RUNNER_LEASE_GRACE_S) * 1000).toISOString();
  const want = new Date(Date.now() + RUNNER_LEASE_GRACE_S * 1000).toISOString();
  const next = want < cap ? want : cap;
  const ext = next > (j.lease_expires_at ?? '') ? next : j.lease_expires_at!;
  await c.env.DB.prepare(`UPDATE scan_jobs SET lease_expires_at = ?, progress = ? WHERE id = ? AND status = 'LEASED' AND leased_by = ?`).bind(ext, JSON.stringify({ ...progress, message: redact(progress.message, 400), at: t }), j.id, c.get('runner').id).run();
  const update = pollScanWatches(c.env, 25, j.run_id).catch(() => undefined);
  try { c.executionCtx.waitUntil(update); } catch { await update; }
  return c.json({ lease_expires_at: ext });
});

/* ---- complete ---- */
r.post('/jobs/:id/complete', async (c) => {
  const text = await readBodyText(c.req, MAX_COMPLETE_BYTES);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new HttpError(400, 'bad_request', 'Malformed JSON body'); }
  const b = parseWith(EngineResultSchema, raw);
  const j = await heldJob(c, c.req.param('id'));
  const runner = c.get('runner');
  const out = await completeJob(c.env, j, runner.id, b as unknown as EngineResult, `runner:${runner.token_prefix}`);
  if (!out) throw new HttpError(409, 'job_not_leased', 'Lease no longer held');
  const update = pumpBatches(c.env).then(() => pollScanWatches(c.env, 25, j.run_id)).then(() => reportsTick(c.env)).catch(() => undefined);
  try { c.executionCtx.waitUntil(update); } catch { await update; }
  return c.json({ job: { id: j.id, status: out.job_status }, run: { id: j.run_id, status: out.run_status }, counts: out.counts ?? null,
    verified_fixed: out.verified_fixed ?? 0, still_present: out.still_present ?? 0 });
});

export default r;
