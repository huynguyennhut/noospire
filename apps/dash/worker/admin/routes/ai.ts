// OWNER: AI agent (S6). Platform admin, read-only AI usage per org (mounted at /api/admin/ai).
//   GET   /orgs/:id/usage  → { configured, key_source, provider, enabled flags, limit, current, months[], outcomes }
//   PATCH /orgs/:id        → { ai_enabled } platform switch (SUPERADMIN)
// Data minimization: token counts and outcomes only. Never the BYO key, its hint, prompts or answers.
import { effectiveEnv } from '../../lib/platform-settings';
import { Hono } from 'hono';
import { z } from 'zod';
import { notFound, parseWith, readJsonBody } from '../../lib/errors';
import { DEFAULT_LIMITS, type OrgLimits } from '../../lib/types';
import { parseJson } from '../../lib/util';
import { AI_MODEL, aiEnabledFlags, gatewayBaseURL, monthStart, monthUsage, platformProvider, readAiSettings, routeFor, setAiFlags } from '../../lib/ai';
import { platformAudit, requireSuperadmin, type AdminEnv } from '../lib';

const r = new Hono<AdminEnv>();

r.get('/orgs/:id/usage', async (c) => {
  const db = c.env.DB;
  const orgId = c.req.param('id');
  const org = await db.prepare('SELECT id, limits FROM organizations WHERE id = ?').bind(orgId).first<{ id: string; limits: string }>();
  if (!org) throw notFound();
  const limits: OrgLimits = { ...DEFAULT_LIMITS, ...parseJson<Partial<OrgLimits>>(org.limits, {}) };
  const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 5, 1)).toISOString();
  const [current, settings, months, outcomes] = await Promise.all([
    monthUsage(db, orgId, limits.ai_tokens_per_month),
    readAiSettings(db, orgId),
    db.prepare(`SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                       SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens
                  FROM ai_usage WHERE org_id = ? AND created_at >= ? GROUP BY month ORDER BY month DESC`).bind(orgId, since).all(),
    db.prepare(`SELECT outcome, key_source, provider, COUNT(*) AS n FROM ai_usage WHERE org_id = ? AND created_at >= ? GROUP BY outcome, key_source, provider`)
      .bind(orgId, monthStart()).all(),
  ]);
  const route = routeFor(await effectiveEnv(c.env), settings);
  return c.json({
    org_id: orgId, model: route?.model ?? AI_MODEL, configured: route !== null, key_source: route?.source ?? null, provider: route?.provider ?? null,
    platform_provider: platformProvider(c.env), gateway_invalid: gatewayBaseURL(c.env) === 'invalid', ...aiEnabledFlags(settings),
    limit: limits.ai_tokens_per_month, current, months: months.results, outcomes: outcomes.results,
  });
});

const SwitchBody = z.object({ ai_enabled: z.boolean(), reason: z.string().trim().max(1000).optional() }).strict();

r.patch('/orgs/:id', async (c) => {
  requireSuperadmin(c);
  const db = c.env.DB;
  const orgId = c.req.param('id');
  const b = parseWith(SwitchBody, await readJsonBody(c.req, 2 * 1024));
  if (!(await db.prepare('SELECT id FROM organizations WHERE id = ?').bind(orgId).first())) throw notFound();
  await setAiFlags(db, orgId, { platform_disabled: !b.ai_enabled });
  await platformAudit(db, { admin: c.get('admin'), action: 'org.limits_set', orgId, objectType: 'org', objectId: orgId,
    meta: { ai_enabled: b.ai_enabled, reason: b.reason ?? null } });
  return c.json({ org_id: orgId, ...aiEnabledFlags(await readAiSettings(db, orgId)) });
});

export default r;
