// OWNER: AI agent (S6). Tenant AI API, mounted at /api/orgs/:orgId/ai (docs/PLATFORM_API.md § S6).
//   GET  /status                       configuration, masked BYO key, monthly usage (org.read)
//   PUT  /key  · DELETE /key           set / clear the org BYO Claude key (org.manage: OWNER/ADMIN)
//   GET  /findings/:id/explain         cached explanation only, never calls the model (finding.read)
//   POST /findings/:id/explain         generate (or return cached) explanation (ai.use)
//   GET  /scans/:id/summary            cached run summary only (scan.read)
//   POST /scans/:id/summary            change analysis vs. a previous run of the same asset (ai.use + scan.read)
//   POST /ask                          posture Q&A over stored findings/assets (ai.use + finding.read)
//
// RBAC note: reading a CACHED explanation/summary needs only the read permission of the object it
// explains (AUDITOR included). The text is derived solely from rows the reader can already see,
// costs no tokens and creates nothing; generating new text needs `ai.use` (AUDITOR lacks it).
import { effectiveEnv } from '../lib/platform-settings';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx } from '../lib/types';
import { HttpError, parseWith, readJsonBody } from '../lib/errors';
import { can, requirePerm } from '../lib/rbac';
import { audit } from '../lib/audit';
import { AI_MODEL, modelFor, AI_RATE_LIMIT, aiEnabledFlags, assertAiAvailable, gatewayBaseURL, maskedKey, monthUsage, parseLocale, platformProvider, readAiSettings, routeFor, setAiFlags, setOrgKey } from '../lib/ai';
import { askPosture, explainFinding, getCachedExplanation, getCachedRunSummary, summarizeRun } from '../lib/ai-features';
import { sha256Hex } from '../lib/util';

const r = new Hono<AppEnv>();

const actorOf = (c: Ctx) => ({ orgId: c.get('org').orgId, actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });

/** Audits the outcome of a generation attempt (success or error code) and rethrows errors. */
async function audited<T extends { cached?: boolean }>(c: Ctx, action: 'ai.explain' | 'ai.ask', objectType: string, objectId: string,
  meta: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  try {
    const out = await fn();
    await audit(c.env.DB, { ...actorOf(c), action, objectType, objectId, meta: { ...meta, outcome: out.cached ? 'cached' : 'ok', model: await modelFor(c.env, c.get('org').orgId) } });
    return out;
  } catch (e) {
    if (e instanceof HttpError && e.status !== 404) {
      await audit(c.env.DB, { ...actorOf(c), action, objectType, objectId, meta: { ...meta, outcome: e.code, model: await modelFor(c.env, c.get('org').orgId) } });
    }
    throw e;
  }
}

r.get('/status', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'org.read');
  const [settings, usage] = await Promise.all([readAiSettings(c.env.DB, org.orgId), monthUsage(c.env.DB, org.orgId, org.limits.ai_tokens_per_month)]);
  const route = routeFor(await effectiveEnv(c.env), settings);
  const masked = maskedKey(settings);
  const gw = gatewayBaseURL(c.env);
  return c.json({
    ...aiEnabledFlags(settings),
    configured: route !== null,
    key_source: route?.source ?? null,
    // Transparency: where requests go. `gateway` = a third-party Anthropic-compatible gateway.
    provider: route?.provider ?? null,
    platform_key: !!c.env.ANTHROPIC_API_KEY?.trim(),
    platform_provider: platformProvider(c.env),
    gateway_invalid: gw === 'invalid',
    byo_use_gateway: settings?.byo_use_gateway === 1,
    // The hint is shown only to members who may replace the key; never the key itself.
    org_key: can(org, 'org.manage') ? masked : { set: masked.set, hint: null, set_at: null },
    can_use: can(org, 'ai.use'),
    can_manage_key: can(org, 'org.manage'),
    model: route?.model ?? AI_MODEL,
    rate_limit: { calls: AI_RATE_LIMIT.calls, window_minutes: AI_RATE_LIMIT.windowMinutes },
    usage,
  });
});

const SettingsBody = z.object({ enabled: z.boolean().optional(), byo_use_gateway: z.boolean().optional() }).strict()
  .refine((b) => Object.keys(b).length > 0, 'empty_patch');

/** Org switch (OWNER/ADMIN): turn AI off/on; opt the BYO key into the gateway. */
r.patch('/settings', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'org.manage');
  const b = parseWith(SettingsBody, await readJsonBody(c.req, 2 * 1024));
  await setAiFlags(c.env.DB, org.orgId, { org_enabled: b.enabled, byo_use_gateway: b.byo_use_gateway });
  await audit(c.env.DB, { ...actorOf(c), action: 'ai.settings_set', objectType: 'org', objectId: org.orgId, meta: b });
  const s = await readAiSettings(c.env.DB, org.orgId);
  return c.json({ ...aiEnabledFlags(s), byo_use_gateway: s?.byo_use_gateway === 1 });
});

const KeyBody = z.object({
  api_key: z.string().trim().min(20).max(300).regex(/^[A-Za-z0-9_-]+$/, 'invalid_key_format'),
}).strict();

r.put('/key', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'org.manage');
  const b = parseWith(KeyBody, await readJsonBody(c.req, 4 * 1024));
  await setOrgKey(c.env, org.orgId, c.get('user').id, b.api_key);
  await audit(c.env.DB, { ...actorOf(c), action: 'ai.key_set', objectType: 'org', objectId: org.orgId, meta: { cleared: false } });
  return c.json({ org_key: maskedKey(await readAiSettings(c.env.DB, org.orgId)) });
});

r.delete('/key', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'org.manage');
  await setOrgKey(c.env, org.orgId, c.get('user').id, null);
  await audit(c.env.DB, { ...actorOf(c), action: 'ai.key_set', objectType: 'org', objectId: org.orgId, meta: { cleared: true } });
  return c.json({ org_key: maskedKey(null) });
});

/* ---------------- Explain a finding ---------------- */
r.get('/findings/:id/explain', async (c) => {
  requirePerm(c.get('org'), 'finding.read');
  const out = await getCachedExplanation(c, c.req.param('id'), parseLocale(c.req.query('locale')));
  return c.json({ explanation: out });
});

const GenBody = z.object({ locale: z.enum(['vi', 'en']).optional(), refresh: z.boolean().optional() }).strict();

r.post('/findings/:id/explain', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  requirePerm(org, 'ai.use');
  const b = parseWith(GenBody, await readJsonBody(c.req, 4 * 1024));
  const locale = parseLocale(b.locale);
  await assertAiAvailable(c.env, org.orgId);
  const id = c.req.param('id');
  const out = await audited(c, 'ai.explain', 'finding', id, { locale, refresh: !!b.refresh },
    () => explainFinding(c, id, locale, !!b.refresh));
  return c.json({ explanation: out });
});

/* ---------------- Scan-run summary ---------------- */
r.get('/scans/:id/summary', async (c) => {
  requirePerm(c.get('org'), 'scan.read');
  return c.json({ summary: await getCachedRunSummary(c, c.req.param('id'), parseLocale(c.req.query('locale'))) });
});

const SummaryBody = z.object({
  locale: z.enum(['vi', 'en']).optional(), refresh: z.boolean().optional(), compare_to: z.string().max(64).nullable().optional(),
}).strict();

r.post('/scans/:id/summary', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.read');
  requirePerm(org, 'ai.use');
  const b = parseWith(SummaryBody, await readJsonBody(c.req, 4 * 1024));
  const locale = parseLocale(b.locale);
  await assertAiAvailable(c.env, org.orgId);
  const id = c.req.param('id');
  const out = await audited(c, 'ai.explain', 'scan_run', id, { locale, kind: 'run_summary', compare_to: b.compare_to ?? null },
    () => summarizeRun(c, id, b.compare_to ?? null, locale, !!b.refresh));
  return c.json({ summary: out });
});

/* ---------------- Ask ---------------- */
const AskBody = z.object({ question: z.string().trim().min(3).max(1000), locale: z.enum(['vi', 'en']).optional() }).strict();

r.post('/ask', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  requirePerm(org, 'ai.use');
  const b = parseWith(AskBody, await readJsonBody(c.req, 8 * 1024));
  const locale = parseLocale(b.locale);
  await assertAiAvailable(c.env, org.orgId);
  // Audit stores a hash of the question, not its text.
  const qHash = (await sha256Hex(b.question)).slice(0, 16);
  const out = await audited(c, 'ai.ask', 'org', org.orgId, { locale, question_sha256_16: qHash, question_chars: b.question.length },
    () => askPosture(c, b.question, locale));
  return c.json(out);
});

export default r;
