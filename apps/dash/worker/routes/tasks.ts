// OWNER: intel agent (S4). Remediation tasks, mounted at /api/orgs/:orgId/tasks.
//   GET  /                     list (task.read; ?status, ?mine=1, ?asset_id, ?finding_id, ?kind)
//   GET  /assignees            members who can take a task (task.read) — engineers cannot read /members
//   POST /                     create from findings (task.manage); due date from the org SLA settings
//   POST /check-request        member → analyst "please check" (task.work): assign + event task.assigned
//   GET  /:id                  detail with findings + notes (settles finished re-checks first)
//   PATCH /:id                 status / assignee / due / note (task.manage, or assignee with task.work)
//   POST /:id/recheck          "Yêu cầu kiểm tra lại": single-engine rescan (scan.run + every scan gate)
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types';
import { parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm } from '../lib/rbac';
import { pageParams, parseJson } from '../lib/util';
import {
  CheckRequestSchema, CreateTaskSchema, PatchTaskSchema, RecheckSchema, TASK_STATUSES, createCheckRequest, createTask, loadTask, patchTask,
  queueRecheck, runWorkerJobNow, settleRechecks, taskDetail, taskPerm, taskView, type TaskRow,
} from '../lib/remediation';

const r = new Hono<AppEnv>();

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, taskPerm('task.read'));
  await settleRechecks(c.env.DB, { orgId: org.orgId, limit: 10 });
  const pf = projectFilter(org, 't.project_id');
  const { page, size, offset } = pageParams((k) => c.req.query(k));
  const where = ['t.org_id = ?', pf.sql];
  const binds: unknown[] = [org.orgId, ...pf.binds];
  const status = c.req.query('status');
  if (status) {
    const list = status.split(',').filter((s) => (TASK_STATUSES as readonly string[]).includes(s));
    if (list.length) { where.push(`t.status IN (${list.map(() => '?').join(',')})`); binds.push(...list); }
  }
  if (c.req.query('mine') === '1') { where.push('t.assignee_user_id = ?'); binds.push(c.get('user').id); }
  const assetId = c.req.query('asset_id');
  if (assetId) { where.push('t.asset_id = ?'); binds.push(assetId); }
  const kind = c.req.query('kind');
  if (kind === 'REMEDIATION' || kind === 'CHECK_REQUEST') { where.push('t.kind = ?'); binds.push(kind); }
  const findingId = c.req.query('finding_id');
  if (findingId) { where.push('EXISTS (SELECT 1 FROM remediation_task_findings x WHERE x.task_id = t.id AND x.org_id = t.org_id AND x.finding_id = ?)'); binds.push(findingId); }
  const w = where.join(' AND ');
  const db = c.env.DB;
  const [items, total] = await db.batch([
    db.prepare(`SELECT t.*, u.name AS assignee_name, a.name AS asset_name,
                       (SELECT COUNT(*) FROM remediation_task_findings x WHERE x.task_id = t.id AND x.org_id = t.org_id) AS finding_count
                  FROM remediation_tasks t LEFT JOIN users u ON u.id = t.assignee_user_id LEFT JOIN assets a ON a.id = t.asset_id AND a.org_id = t.org_id
                 WHERE ${w}
                 ORDER BY CASE t.status WHEN 'RECHECK_PENDING' THEN 0 WHEN 'OPEN' THEN 1 WHEN 'IN_PROGRESS' THEN 2 ELSE 3 END, COALESCE(t.due_at, '9999'), t.created_at DESC, t.id
                 LIMIT ? OFFSET ?`).bind(...binds, size, offset),
    db.prepare(`SELECT COUNT(*) AS n FROM remediation_tasks t WHERE ${w}`).bind(...binds),
  ]);
  return c.json({ items: (items.results as (TaskRow & { assignee_name: string | null; asset_name: string | null; finding_count: number })[]).map((t) => taskView(t)),
    page, size, total: (total.results[0] as { n: number }).n });
});

r.get('/assignees', async (c) => {
  const org = c.get('org');
  requirePerm(org, taskPerm('task.read'));
  const rows = (await c.env.DB.prepare(
    `SELECT m.user_id AS id, u.name, m.role, m.project_ids FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = ? AND m.role IN ('OWNER','ADMIN','ANALYST','ENGINEER') ORDER BY u.name`,
  ).bind(org.orgId).all<{ id: string; name: string; role: string; project_ids: string | null }>()).results;
  return c.json(rows.map((m) => ({ id: m.id, name: m.name, role: m.role, can_check: ['OWNER', 'ADMIN', 'ANALYST'].includes(m.role),
    project_ids: m.project_ids === null ? null : parseJson<string[]>(m.project_ids, []) })));
});

r.post('/', async (c) => {
  const org = c.get('org');
  const b = parseWith(CreateTaskSchema, await readJsonBody(c.req, 32 * 1024));
  const id = await createTask(c.env.DB, org, c.get('user'), b);
  return c.json(await taskDetail(c.env.DB, org, id), 201);
});

r.post('/check-request', async (c) => {
  const org = c.get('org');
  const b = parseWith(CheckRequestSchema, await readJsonBody(c.req, 32 * 1024));
  const id = await createCheckRequest(c.env.DB, org, c.get('user'), b);
  return c.json(await taskDetail(c.env.DB, org, id), 201);
});

r.get('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, taskPerm('task.read'));
  return c.json(await taskDetail(c.env.DB, org, c.req.param('id')));
});

r.patch('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, taskPerm('task.read'));
  const b = parseWith(PatchTaskSchema, await readJsonBody(c.req, 16 * 1024));
  const task = await loadTask(c.env.DB, org, c.req.param('id'));
  await patchTask(c.env.DB, org, c.get('user'), task, b);
  return c.json(await taskDetail(c.env.DB, org, task.id));
});

r.post('/:id/recheck', async (c) => {
  const org = c.get('org');
  requirePerm(org, taskPerm('task.read'));
  const b = parseWith(RecheckSchema, await readJsonBody(c.req, 8 * 1024));
  const task = await loadTask(c.env.DB, org, c.req.param('id'));
  const q = await queueRecheck(c.env, org, c.get('user'), task, b);
  if (q.execution === 'WORKER') {
    // Worker (L0) engines run now, after the response; runner engines wait for a runner lease.
    const env = c.env;
    const work = runWorkerJobNow(env, q.job_id)
      .catch((e) => console.error('recheck run failed', e instanceof Error ? e.message : String(e)))
      .then(() => settleRechecks(env.DB, { orgId: org.orgId, limit: 5 }));
    try { c.executionCtx.waitUntil(work); } catch { await work; }
  }
  return c.json({ recheck: q, task: await taskDetail(c.env.DB, org, task.id) }, 202);
});

export default r;
