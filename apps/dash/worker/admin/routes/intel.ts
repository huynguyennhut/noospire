// OWNER: intel agent (S4). Admin intel feeds: status + manual sync. Mounted at /api/admin/intel.
//   GET  /        feed status (last sync, status, counts) — any platform admin
//   POST /sync    { feed?: kev|epss|osv|nvd|match|all, reason } — SUPERADMIN + step-up; platform-audited
import { Hono } from 'hono';
import { z } from 'zod';
import { parseWith, readJsonBody } from '../../lib/errors';
import { FEEDS, feedStatus, syncFeed, type FeedId } from '../../lib/intel';
import { platformAudit, requireStepUp, requireSuperadmin, type AdminEnv, type PlatformAction } from '../lib';

const r = new Hono<AdminEnv>();

r.get('/', async (c) => c.json({ ...(await feedStatus(c.env.DB)), nvd_configured: !!c.env.NVD_API_KEY, cron_enabled: c.env.INTEL_FEEDS !== 'off' && (c.env.APP_ENV !== 'demo' || c.env.INTEL_FEEDS === 'true') }));

const SyncBody = z.object({ feed: z.enum(['kev', 'epss', 'osv', 'nvd', 'match', 'all']).default('all'), reason: z.string().trim().min(3).max(500) });
r.post('/sync', async (c) => {
  requireSuperadmin(c);
  requireStepUp(c);
  const b = parseWith(SyncBody, await readJsonBody(c.req, 4 * 1024));
  const feeds: FeedId[] = b.feed === 'all' ? FEEDS : [b.feed];
  const checked = new Set<string>();
  const results: Record<string, unknown> = {};
  for (const f of feeds) results[f] = await syncFeed(c.env, f, { force: true, checked });
  await platformAudit(c.env.DB, { admin: c.get('admin'), action: 'intel.sync' as PlatformAction, objectType: 'intel_feed', objectId: b.feed,
    meta: { reason: b.reason, results: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, (v as { status: string }).status])) } });
  return c.json({ results, ...(await feedStatus(c.env.DB)) });
});

export default r;
