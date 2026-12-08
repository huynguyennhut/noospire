// OWNER: orchestrator. Tenant scan API (docs/PLATFORM_API.md § S3), mounted at /api/orgs/:orgId.
//   GET /scan-profiles · GET /engines · POST /scans · GET /scans · GET /scans/:id · POST /scans/:id/cancel
//   GET /finding-evidence/:findingId (structured evidence for one finding; finding.read + project scope)
import { Hono } from 'hono';
import type { AppEnv, Ctx } from '../lib/types';
import { HttpError, notFound, parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm, requireProject } from '../lib/rbac';
import { idempotencyKeyOf } from '../lib/ingest-core';
import { pageParams, parseJson } from '../lib/util';
import {
  CONSENT_TEXT, CONSENT_TEXT_VERSION, CreateScanSchema, cancelRun, createRun, jobView, manifestOf, runView, syncWorkerEngines,
  type JobRow, type ProfileRow, type RegistryRow, type RunRow,
} from '../lib/orchestrator';

const r = new Hono<AppEnv>();

r.get('/scan-profiles', async (c) => {
  const rs = await c.env.DB.prepare('SELECT * FROM scan_profiles ORDER BY CASE id WHEN \'QUICK\' THEN 1 WHEN \'STANDARD\' THEN 2 WHEN \'ADVANCED\' THEN 3 ELSE 9 END')
    .all<ProfileRow>();
  return c.json({
    consent: { text_version: CONSENT_TEXT_VERSION, vi: CONSENT_TEXT.vi, en: CONSENT_TEXT.en },
    items: rs.results.map((p) => ({ id: p.id, name: { vi: p.name_vi, en: p.name_en }, explain: { vi: p.explain_vi, en: p.explain_en },
      max_tier: p.max_tier, engines: parseJson<string[]>(p.engines, []), requires_consent: p.requires_consent === 1 || p.max_tier !== 'L0' })),
  });
});

r.get('/engines', async (c) => {
  requirePerm(c.get('org'), 'scan.read');
  await syncWorkerEngines(c.env.DB);
  const rs = await c.env.DB.prepare('SELECT * FROM engine_registry ORDER BY tier, id').all<RegistryRow>();
  return c.json(rs.results.map((e) => {
    const m = manifestOf(e);
    return { id: e.id, name: e.name, category: e.category, tier: e.tier, execution: e.execution, health: e.health, enabled: e.enabled === 1,
      version: e.current_version, asset_types: m.asset_types ?? [], docs: m.docs ? { vi: m.docs.vi, en: m.docs.en } : null };
  }));
});

r.post('/scans', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.run');
  const b = parseWith(CreateScanSchema, await readJsonBody(c.req, 16 * 1024));
  const { run, replayed } = await createRun(c.env, org, c.get('user'), b, idempotencyKeyOf(c, false));
  return c.json({ run, replayed }, replayed ? 200 : 201);
});

const RUN_COLS = `r.*, a.name AS asset_name, a.identifier AS asset_identifier, u.name AS requested_by_name`;
const RUN_FROM = `FROM scan_runs r LEFT JOIN assets a ON a.id = r.asset_id AND a.org_id = r.org_id LEFT JOIN users u ON u.id = r.requested_by`;

r.get('/scans', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.read');
  const pf = projectFilter(org, 'r.project_id');
  const { page, size, offset } = pageParams((k) => c.req.query(k));
  const where = [`r.org_id = ?`, pf.sql];
  const binds: unknown[] = [org.orgId, ...pf.binds];
  const assetId = c.req.query('asset_id');
  if (assetId) { where.push('r.asset_id = ?'); binds.push(assetId); }
  const status = c.req.query('status');
  if (status) {
    const list = status.split(',').filter((s) => /^[A-Z_]{3,12}$/.test(s)).slice(0, 6);
    if (list.length) { where.push(`r.status IN (${list.map(() => '?').join(',')})`); binds.push(...list); }
  }
  const projectId = c.req.query('project_id');
  if (projectId) { where.push('r.project_id = ?'); binds.push(projectId); }
  const w = where.join(' AND ');
  const [items, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${RUN_COLS} ${RUN_FROM} WHERE ${w} ORDER BY r.created_at DESC, r.id LIMIT ? OFFSET ?`).bind(...binds, size, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM scan_runs r WHERE ${w}`).bind(...binds),
  ]);
  return c.json({ items: (items.results as RunRow[]).map(runView), page, size, total: (total.results[0] as { n: number }).n });
});

async function loadRun(c: Ctx, id: string) {
  const org = c.get('org');
  const run = await c.env.DB.prepare(`SELECT ${RUN_COLS} ${RUN_FROM} WHERE r.id = ? AND r.org_id = ?`).bind(id, org.orgId).first<RunRow & { asset_name: string }>();
  if (!run) throw notFound();
  requireProject(org, run.project_id);
  return run;
}

r.get('/scans/:id', async (c) => {
  requirePerm(c.get('org'), 'scan.read');
  const run = await loadRun(c, c.req.param('id'));
  const db = c.env.DB;
  const [jobs, sev] = await db.batch([
    db.prepare('SELECT * FROM scan_jobs WHERE run_id = ? AND org_id = ? ORDER BY created_at, engine_id').bind(run.id, run.org_id),
    db.prepare(`SELECT engine_id, severity, verification_status, COUNT(*) AS n FROM findings WHERE org_id = ? AND last_scan_run_id = ?
                 GROUP BY engine_id, severity, verification_status`).bind(run.org_id, run.id),
  ]);
  type S = { engine_id: string; severity: string; verification_status: string; n: number };
  const rows = sev.results as S[];
  const by = (pred: (x: S) => boolean) => rows.filter(pred).reduce((s, x) => s + x.n, 0);
  const severity: Record<string, number> = {};
  for (const x of rows.filter((x) => x.verification_status !== 'VERIFIED_FIXED')) severity[x.severity] = (severity[x.severity] ?? 0) + x.n;
  return c.json({
    ...runView(run),
    jobs: (jobs.results as JobRow[]).map(jobView),
    findings: { detected: by((x) => x.verification_status !== 'VERIFIED_FIXED'), verified_fixed: by((x) => x.verification_status === 'VERIFIED_FIXED'),
      still_present: by((x) => x.verification_status === 'STILL_PRESENT'), by_severity: severity },
  });
});

r.post('/scans/:id/cancel', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.cancel');
  const run = await loadRun(c, c.req.param('id'));
  const user = c.get('user');
  const changed = await cancelRun(c.env.DB, org.orgId, run.id, { actor: `user:${user.id}`, label: user.name, userId: user.id });
  if (!changed) throw new HttpError(409, 'conflict', 'Scan is already finished');
  return c.json(runView((await c.env.DB.prepare('SELECT * FROM scan_runs WHERE id = ?').bind(run.id).first<RunRow>())!));
});

r.get('/finding-evidence/:findingId', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  const pf = projectFilter(org, 'project_id');
  const f = await c.env.DB.prepare(`SELECT id FROM findings WHERE id = ? AND org_id = ? AND ${pf.sql}`).bind(c.req.param('findingId'), org.orgId, ...pf.binds).first();
  if (!f) throw notFound();
  const rs = await c.env.DB.prepare(
    'SELECT id, scan_run_id, engine_id, kind, data, observed_at FROM finding_evidence WHERE org_id = ? AND finding_id = ? ORDER BY observed_at DESC LIMIT 20',
  ).bind(org.orgId, c.req.param('findingId')).all<{ id: string; scan_run_id: string | null; engine_id: string | null; kind: string; data: string; observed_at: string }>();
  return c.json(rs.results.map((e) => ({ ...e, data: parseJson(e.data, {}) })));
});

export default r;
