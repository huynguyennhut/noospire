// 0015 — org-wide automation (mounted at /api/orgs/:orgId/automation) and scan-all batches (/api/orgs/:orgId/scan-batches).
//   GET    /automation                (scan.read)       settings + last batch
//   PUT    /automation                (monitor.manage)  {scan_enabled, interval_hours 3|6|12|24|168, profile_id, engines?, consent?, news_enabled, news_min_cvss?}
//   POST   /scan-batches              (scan.run)        {profile_id, engines?, consent?, asset_ids?} → 201 batch (first runs queued immediately)
//   GET    /scan-batches              (scan.read)       latest 20
//   GET    /scan-batches/:id          (scan.read)       batch + results
//   POST   /scan-batches/:id/cancel   (scan.cancel)     stops queuing further assets (already queued runs continue)
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/types';
import { notFound, parseWith, readJsonBody } from '../lib/errors';
import { requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { batchTiming } from '../lib/batch-timing';
import { INTERVALS, automationView, batchResults, batchView, cancelBatch, loadAutomation, saveAutomation, scannableAssets, startBatch, type BatchRow } from '../lib/automation';

const engines = z.array(z.string().regex(/^[a-z0-9_]{2,40}$/)).min(1).max(30).nullish();
const consent = z.object({ accepted: z.boolean(), text_version: z.string().max(40) }).nullish();

export const automationRoutes = new Hono<AppEnv>();
automationRoutes.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.read');
  const a = await loadAutomation(c.env.DB, org.orgId);
  const last = a?.last_batch_id ? await c.env.DB.prepare('SELECT * FROM scan_batches WHERE id = ? AND org_id = ?').bind(a.last_batch_id, org.orgId).first<BatchRow>() : null;
  return c.json({ automation: automationView(a), intervals: INTERVALS, scannable_assets: (await scannableAssets(c.env.DB, org)).length, max_scans_per_day: org.limits.max_scans_per_day, last_batch: last ? batchView(last) : null });
});
const Put = z.object({
  scan_enabled: z.boolean().optional(), interval_hours: z.union([z.literal(3), z.literal(6), z.literal(12), z.literal(24), z.literal(168)]).optional(),
  profile_id: z.string().min(1).max(32).optional(), engines, consent, news_enabled: z.boolean().optional(), news_min_cvss: z.number().min(0).max(10).nullish(),
}).strict();
automationRoutes.put('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'monitor.manage');
  const b = parseWith(Put, await readJsonBody(c.req, 8 * 1024));
  const automation = await saveAutomation(c.env, org, c.get('user'), b);
  return c.json({ automation });
});

export const batchRoutes = new Hono<AppEnv>();
const Create = z.object({ profile_id: z.string().min(1).max(32), engines, consent, asset_ids: z.array(z.string().min(1).max(64)).max(200).nullish() }).strict();
batchRoutes.post('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.run');
  const b = parseWith(Create, await readJsonBody(c.req, 16 * 1024));
  const batch = await startBatch(c.env, org, c.get('user'), { ...b, source: 'MANUAL' });
  return c.json({ batch }, 201);
});
batchRoutes.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.read');
  const rows = (await c.env.DB.prepare('SELECT * FROM scan_batches WHERE org_id = ? ORDER BY created_at DESC LIMIT 20').bind(org.orgId).all<BatchRow>()).results;
  return c.json({ items: rows.map(batchView) });
});
batchRoutes.get('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.read');
  const r = await c.env.DB.prepare('SELECT * FROM scan_batches WHERE id = ? AND org_id = ?').bind(c.req.param('id'), org.orgId).first<BatchRow>();
  if (!r) throw notFound();
  return c.json({ batch: { ...batchView(r), timing: await batchTiming(c.env.DB, r) }, results: await batchResults(c.env.DB, r) });
});
batchRoutes.post('/:id/cancel', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.cancel');
  const id = c.req.param('id');
  if (!(await cancelBatch(c.env.DB, org.orgId, id))) throw notFound();
  const u = c.get('user');
  await auditStmt(c.env.DB, { orgId: org.orgId, actor: `user:${u.id}`, actorLabel: u.name, action: 'scan.batch_cancel', objectType: 'scan_batch', objectId: id }).run();
  return c.json({ ok: true });
});
