// OWNER: reports agent. GET /api/orgs/:orgId/overview — dashboard aggregates.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/types';
import { requirePerm, requireProject } from '../lib/rbac';
import { HttpError } from '../lib/errors';
import { now } from '../lib/util';
import { overviewOps } from '../lib/overview-ops';
import { computeOverview, ENVIRONMENTS } from '../lib/report-data';

const r = new Hono<AppEnv>();

const Query = z.object({
  project_id: z.string().min(1).max(64).optional(),
  environment: z.enum(ENVIRONMENTS as [string, ...string[]]).optional(),
  from: z.string().min(1).max(40).optional(),
  to: z.string().min(1).max(40).optional(),
});

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  const parsed = Query.safeParse(c.req.query());
  if (!parsed.success) throw new HttpError(422, 'validation', 'Invalid query', parsed.error.issues);
  const q = parsed.data;
  if (q.project_id) {
    requireProject(org, q.project_id);
    const p = await c.env.DB.prepare('SELECT 1 AS ok FROM projects WHERE id = ? AND org_id = ?').bind(q.project_id, org.orgId).first();
    if (!p) throw new HttpError(404, 'not_found', 'Not found');
  }
  const data = await computeOverview(c.env.DB, org, {
    project_id: q.project_id, environment: q.environment as never, from: q.from, to: q.to,
  }, now());
  return c.json(data);
});

r.get('/ops', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  const d = Number(c.req.query('days') ?? 30);
  return c.json(await overviewOps(c.env, org, [7, 30, 90].includes(d) ? d : 30));
});

export default r;
