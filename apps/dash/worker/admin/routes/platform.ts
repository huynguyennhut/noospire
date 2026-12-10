// OWNER: platform (0017). Admin plane, mounted at /api/admin/platform.
//   GET  /settings                              (SUPERADMIN) AI key + mail provider state; secrets never returned (last 4 only)
//   PUT  /settings                              (SUPERADMIN + step-up) {ai_api_key?, ai_use_gateway?, telegram_bot_token?, mail_provider?, mail_from?,
//                                               resend_api_key?, reason}; null clears a value (falls back to the Worker secret/var)
//   POST /settings/ai-test                      (SUPERADMIN) GET /v1/models with the effective platform key (no tokens used)
//   POST /mail/test                             (SUPERADMIN) test mail to the signed-in admin with the current provider
//   GET  /ownership-requests?status=            (any admin) manual verification requests (all orgs)
//   POST /ownership-requests/:id/approve        (SUPERADMIN + step-up) {reason, valid_days?} → ADMIN_ATTESTATION
//   POST /ownership-requests/:id/reject         (SUPERADMIN) {reason}
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { auditStmt } from '../../lib/audit';
import { now } from '../../lib/util';
import { ATTESTATION_MAX_DAYS } from '../../lib/ownership';
import { AI_PROVIDERS, NGHIMMO_BASE_URL, effectiveEnv, setPlatformSetting, settingsView, type SettingKey } from '../../lib/platform-settings';
import { AI_MODEL, gatewayBaseURL, OFFICIAL_BASE_URL } from '../../lib/ai';
import { sendMail } from '../../lib/mailer';
import { tgToUsers } from '../../lib/platform-notify';
import { esc, tgCallResult } from '../../lib/telegram/render';
import { BOT_TOKEN_RE } from '../../lib/telegram/token';
import { ensureWebhook } from '../../lib/telegram/webhook';
import { registerBotProfile } from '../../lib/telegram/setup';
import { attestAsset } from './orgs';
import { platformAudit, requireStepUp, requireSuperadmin, type AdminEnv } from '../lib';

const r = new Hono<AdminEnv>();

r.get('/settings', async (c) => { requireSuperadmin(c); return c.json(await settingsView(c.env)); });

const secret = (min: number) => z.string().trim().min(min).max(400).regex(/^\S+$/, 'no whitespace').nullable().optional();
const SettingsBody = z.object({
  ai_api_key: secret(20),
  ai_use_gateway: z.boolean().optional(),
  ai_provider: z.enum(AI_PROVIDERS).optional(),
  ai_base_url: z.string().trim().min(8).max(200).nullable().optional(),
  ai_model: z.string().trim().max(80).regex(/^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]*$/).nullable().optional(),
  telegram_bot_token: z.string().trim().regex(BOT_TOKEN_RE, 'not a bot token').nullable().optional(),
  mail_provider: z.enum(['outbox', 'resend']).nullable().optional(),
  mail_from: z.string().trim().min(3).max(200).regex(/^[^\r\n]+$/).nullable().optional(),
  resend_api_key: secret(10),
  reason: z.string().trim().min(5).max(500),
}).strict();

r.put('/settings', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const admin = c.get('admin');
  const b = parseWith(SettingsBody, await readJsonBody(c.req, 4 * 1024));
  const changed: string[] = [];
  const set = async (k: SettingKey, v: string | null | undefined) => { if (v === undefined) return; await setPlatformSetting(c.env, k, v, admin.id); changed.push(`${k}:${v === null ? 'cleared' : 'set'}`); };
  if ((b.ai_api_key || b.resend_api_key || b.telegram_bot_token) && !c.env.DATA_KEY) throw new HttpError(503, 'data_key_missing', 'DATA_KEY is not configured; secrets cannot be stored');
  // A bot token is checked with Telegram before it replaces the working one.
  if (b.telegram_bot_token) {
    // Only with the shared key can the tenant Worker (the bot itself) read a token saved here.
    if (!c.env.DATA_KEY_SHARED) throw new HttpError(503, 'shared_key_missing', 'DATA_KEY_SHARED is not configured on both Workers');
    const me = await tgCallResult<{ is_bot?: boolean }>(c.env as never, 'getMe', {}, { token: b.telegram_bot_token }).catch(() => null);
    if (!me?.is_bot) throw new HttpError(422, 'telegram_token_rejected', 'Telegram rejected this bot token');
  }
  if (b.ai_base_url && gatewayBaseURL({ ANTHROPIC_BASE_URL: b.ai_base_url }) === 'invalid') throw new HttpError(422, 'gateway_invalid', 'The address must be a plain https URL');
  if ((b.ai_provider !== undefined || b.ai_base_url !== undefined) && !b.ai_api_key) {
    // A key must never be sent to a provider it was not issued by.
    const cur = (await settingsView(c.env)).ai;
    const moved = (b.ai_provider !== undefined && b.ai_provider !== cur.provider) || (b.ai_base_url !== undefined && b.ai_base_url !== cur.base_url);
    if (moved && cur.api_key.source === 'STORED') throw new HttpError(422, 'key_required', 'Changing the AI provider needs that provider\'s key');
  }
  if (b.ai_provider === 'custom' && !b.ai_base_url && !(await settingsView(c.env)).ai.base_url) throw new HttpError(422, 'gateway_invalid', 'A custom provider needs its https address');
  await set('ai_provider', b.ai_provider);
  await set('ai_base_url', b.ai_base_url);
  await set('ai_model', b.ai_model);
  await set('telegram_bot_token', b.telegram_bot_token);
  await set('ai_api_key', b.ai_api_key);
  if (b.ai_use_gateway !== undefined) await set('ai_use_gateway', b.ai_use_gateway ? '1' : '0');
  await set('mail_provider', b.mail_provider);
  await set('mail_from', b.mail_from);
  await set('resend_api_key', b.resend_api_key);
  // The tenant Worker caches settings for up to 30 s; until then it may refuse the new secret and Telegram retries.
  let telegram: string | null = null;
  if (b.telegram_bot_token !== undefined) {
    telegram = await ensureWebhook(c.env as never, { force: true }).catch(() => 'failed');
    await registerBotProfile(c.env as never).catch(() => undefined);
  }
  if (!changed.length) throw new HttpError(422, 'nothing_to_change', 'No setting given');
  await platformAudit(c.env.DB, { admin, action: 'platform.settings_set', objectType: 'platform', objectId: 'settings', meta: { changed, reason: b.reason } });
  return c.json({ ...(await settingsView(c.env)), ...(telegram ? { telegram_webhook: telegram } : {}) });
});

r.post('/settings/ai-test', async (c) => {
  requireSuperadmin(c);
  const env = await effectiveEnv(c.env);
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) return c.json({ ok: false, code: 'ai_not_configured' });
  const gw = gatewayBaseURL(env);
  if (gw === 'invalid') return c.json({ ok: false, code: 'gateway_invalid' });
  const base = (gw ?? OFFICIAL_BASE_URL).replace(/\/+$/, '');
  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/v1/models?limit=5`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(10_000) });
    const ms = Date.now() - t0;
    if (res.status === 401 || res.status === 403) return c.json({ ok: false, code: 'ai_key_invalid', status: res.status, ms });
    if (!res.ok) return c.json({ ok: false, code: 'ai_upstream_error', status: res.status, ms });
    const j = await res.json<{ data?: { id: string }[] }>().catch(() => ({ data: [] as { id: string }[] }));
    return c.json({ ok: true, ms, provider: gw ? 'gateway' : 'anthropic', models: (j.data ?? []).map((m) => m.id).slice(0, 5) });
  } catch { return c.json({ ok: false, code: 'ai_upstream_unreachable', ms: Date.now() - t0 }); }
});

/** One short real answer from the configured model (costs tokens; nghimmo bills at least 20,000 per call). */
r.post('/settings/ai-chat', async (c) => {
  requireSuperadmin(c);
  const env = await effectiveEnv(c.env);
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) return c.json({ ok: false, code: 'ai_not_configured' });
  const gw = gatewayBaseURL(env);
  if (gw === 'invalid') return c.json({ ok: false, code: 'gateway_invalid' });
  const model = env.AI_MODEL?.trim() || AI_MODEL;
  const t0 = Date.now();
  try {
    const res = await fetch(`${gw ?? OFFICIAL_BASE_URL}/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 300, messages: [{ role: 'user', content: 'Trả lời đúng một câu tiếng Việt ngắn: HSTS là gì?' }] }), signal: AbortSignal.timeout(60_000),
    });
    const ms = Date.now() - t0;
    const j = await res.json<{ content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number } }>().catch(() => null);
    const text = (j?.content ?? []).filter((x) => x.type === 'text').map((x) => x.text ?? '').join(' ').trim().slice(0, 400);
    if (!res.ok || !text) return c.json({ ok: false, code: res.status === 401 || res.status === 403 ? 'ai_key_invalid' : 'ai_upstream_error', status: res.status, ms, model });
    return c.json({ ok: true, ms, model, text, tokens: (j?.usage?.input_tokens ?? 0) + (j?.usage?.output_tokens ?? 0) });
  } catch { return c.json({ ok: false, code: 'ai_upstream_unreachable', ms: Date.now() - t0, model }); }
});

/** Remaining quota. Only nghimmo reports one, and the key is only ever sent to the provider it belongs to. */
r.get('/settings/ai-quota', async (c) => {
  requireSuperadmin(c);
  const env = await effectiveEnv(c.env);
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key || gatewayBaseURL(env) !== NGHIMMO_BASE_URL) return c.json({ available: false });
  try {
    const res = await fetch(`${NGHIMMO_BASE_URL}/api/key-info`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return c.json({ available: false, status: res.status });
    const j = await res.json<Record<string, unknown>>();
    const num = (k: string) => (typeof j[k] === 'number' ? (j[k] as number) : null);
    return c.json({ available: true, total: num('tokens_total'), used: num('tokens_used'), remaining: num('tokens_remaining'), rate_per_min: num('rate_limit_per_min'),
      expires_at: typeof j.expires_at === 'string' ? j.expires_at : typeof j.expires === 'string' ? j.expires : null, active: j.is_active !== false });
  } catch { return c.json({ available: false }); }
});

r.post('/mail/test', async (c) => {
  requireSuperadmin(c);
  const admin = c.get('admin');
  const env = await effectiveEnv(c.env);
  const provider = (env.MAIL_PROVIDER || 'outbox').toLowerCase();
  const out = await sendMail(c.env, { to: admin.email, template: 'platform_test', vars: { admin: admin.name, at: now().slice(0, 19).replace('T', ' '), provider } });
  await platformAudit(c.env.DB, { admin, action: 'platform.mail_test', objectType: 'mail', objectId: out.id, meta: { provider, status: out.status } });
  const row = await c.env.DB.prepare('SELECT error FROM mail_outbox WHERE id = ?').bind(out.id).first<{ error: string | null }>();
  return c.json({ ...out, provider, error: row?.error ?? null });
});

/* ---------------- Manual ownership verification requests ---------------- */
const STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);
interface ReqRow { id: string; org_id: string; asset_id: string; hostname: string; requested_by: string; reference: string; note: string | null; status: string }

r.get('/ownership-requests', async (c) => {
  const st = c.req.query('status');
  const where = st && STATUSES.has(st) ? 'WHERE q.status = ?' : '';
  const { results } = await c.env.DB.prepare(
    `SELECT q.id, q.org_id, q.asset_id, q.hostname, q.reference, q.note, q.contact, q.status, q.decision_note, q.decided_at, q.decided_by,
            q.verification_id, q.created_at, o.name AS org_name, u.name AS requested_by_name, u.email AS requested_by_email,
            a.type AS asset_type, a.name AS asset_name, a.verification_status
       FROM ownership_requests q JOIN organizations o ON o.id = q.org_id LEFT JOIN users u ON u.id = q.requested_by
       LEFT JOIN assets a ON a.id = q.asset_id ${where}
      ORDER BY CASE q.status WHEN 'PENDING' THEN 0 ELSE 1 END, q.created_at DESC LIMIT 200`).bind(...(where ? [st] : [])).all();
  const pending = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM ownership_requests WHERE status = 'PENDING'`).first<{ n: number }>())?.n ?? 0;
  return c.json({ items: results, pending });
});

async function loadPending(db: D1Database, id: string): Promise<ReqRow> {
  const q = await db.prepare('SELECT id, org_id, asset_id, hostname, requested_by, reference, note, status FROM ownership_requests WHERE id = ?').bind(id).first<ReqRow>();
  if (!q) throw notFound();
  if (q.status !== 'PENDING') throw new HttpError(409, 'not_pending', `Request is ${q.status}`);
  return q;
}

async function tellRequester(c: { env: AdminEnv['Bindings'] }, q: ReqRow, approved: boolean, note: string) {
  const u = await c.env.DB.prepare('SELECT id, name, email, locale FROM users WHERE id = ?').bind(q.requested_by).first<{ id: string; name: string; email: string; locale: string | null }>();
  if (!u) return;
  const en = u.locale === 'en';
  await sendMail(c.env, { to: u.email, template: 'ownership_decision', locale: u.locale,
    vars: { name: u.name, host: q.hostname, decision: approved ? (en ? 'approved' : 'chấp thuận') : (en ? 'rejected' : 'từ chối'), note } }).catch(() => undefined);
  await tgToUsers(c.env, [u.id], (l) => approved
    ? (l === 'en' ? `✅ Manual verification for <code>${esc(q.hostname)}</code> was <b>approved</b>. The asset can be scanned within its scope.` : `✅ Yêu cầu xác minh thủ công cho <code>${esc(q.hostname)}</code> đã được <b>chấp thuận</b>. Tài sản có thể quét trong phạm vi đã duyệt.`)
    : (l === 'en' ? `❌ Manual verification for <code>${esc(q.hostname)}</code> was <b>rejected</b>.\n${esc(note)}` : `❌ Yêu cầu xác minh thủ công cho <code>${esc(q.hostname)}</code> bị <b>từ chối</b>.\n${esc(note)}`)).catch(() => 0);
}

const Approve = z.object({ reason: z.string().trim().min(5).max(1000), valid_days: z.number().int().min(1).max(ATTESTATION_MAX_DAYS).default(180) }).strict();
r.post('/ownership-requests/:id/approve', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const admin = c.get('admin');
  const db = c.env.DB;
  const b = parseWith(Approve, await readJsonBody(c.req, 4 * 1024));
  const q = await loadPending(db, c.req.param('id'));
  const att = await attestAsset(db, admin, q.org_id, { asset_id: q.asset_id, reference: `manual-request:${q.id} · ${q.reference}`.slice(0, 300), reason: b.reason, valid_days: b.valid_days });
  await db.batch([
    db.prepare(`UPDATE ownership_requests SET status = 'APPROVED', decided_by = ?, decided_at = ?, decision_note = ?, verification_id = ? WHERE id = ? AND status = 'PENDING'`)
      .bind(`platform:${admin.id}`, now(), b.reason, att.id, q.id),
  ]);
  await platformAudit(db, { admin, action: 'org.ownership_request_approve', orgId: q.org_id, objectType: 'ownership_request', objectId: q.id, meta: { hostname: q.hostname, verification_id: att.id, valid_days: b.valid_days } });
  await tellRequester(c, q, true, b.reason);
  return c.json({ id: q.id, status: 'APPROVED', attestation: att });
});

const Reject = z.object({ reason: z.string().trim().min(5).max(1000) }).strict();
r.post('/ownership-requests/:id/reject', async (c) => {
  requireSuperadmin(c);
  const admin = c.get('admin');
  const db = c.env.DB;
  const b = parseWith(Reject, await readJsonBody(c.req, 4 * 1024));
  const q = await loadPending(db, c.req.param('id'));
  await db.batch([
    db.prepare(`UPDATE ownership_requests SET status = 'REJECTED', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ? AND status = 'PENDING'`)
      .bind(`platform:${admin.id}`, now(), b.reason, q.id),
    auditStmt(db, { orgId: q.org_id, actor: `platform:${admin.id}`, actorLabel: 'NoosPire platform admin', action: 'ownership.manual_rejected', objectType: 'asset', objectId: q.asset_id, meta: { request_id: q.id, reason: b.reason } }),
  ]);
  await platformAudit(db, { admin, action: 'org.ownership_request_reject', orgId: q.org_id, objectType: 'ownership_request', objectId: q.id, meta: { hostname: q.hostname, reason: b.reason } });
  await tellRequester(c, q, false, b.reason);
  return c.json({ id: q.id, status: 'REJECTED' });
});

export default r;
