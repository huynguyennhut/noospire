// Telegram bot access per organization (0014). Admin plane, mounted at /api/admin/bot.
//   GET  /orgs/:orgId                (any admin)            key state (never the key)
//   POST /orgs/:orgId/key            (SUPERADMIN + step-up) {note?} → issues/re-issues the secret key, returned ONCE
//   POST /orgs/:orgId/revoke         (SUPERADMIN + step-up) turns the interactive bot off for the org
//   GET  /overview                   (any admin)            0015: every org's bot key state, linked chats, automation, quota use, webhook health
//   POST /telegram/setup             (SUPERADMIN + step-up) reconnects the webhook, registers the command menu + description (VI/EN)
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { auditStmt } from '../../lib/audit';
import { now } from '../../lib/util';
import { botAccessView, issueBotKeyStmt, loadBotAccess, MAX_KEYS_PER_ORG, mintBotKey, type BotKeyRow } from '../../lib/botkey';
import { registerBotProfile } from '../../lib/telegram/setup';
import { tgCallResult } from '../../lib/telegram/render';
import { botToken } from '../../lib/telegram/token';
import { ensureWebhook, HOST_STALE_MS, hostSeen, webhookUrl } from '../../lib/telegram/webhook';
import { DEFAULT_LIMITS } from '../../lib/types';
import { platformAuditStmt, requireStepUp, requireSuperadmin, type AdminCtx, type AdminEnv } from '../lib';

const r = new Hono<AdminEnv>();

async function orgOr404(db: D1Database, orgId: string) {
  const org = await db.prepare('SELECT id, name FROM organizations WHERE id = ?').bind(orgId).first<{ id: string; name: string }>();
  if (!org) throw notFound();
  return org;
}

r.get('/overview', async (c) => {
  const db = c.env.DB;
  const day = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
  const rows = (await db.prepare(
    `SELECT o.id, o.name, o.status, o.plan, o.limits,
            (SELECT COUNT(*) FROM telegram_chats t WHERE t.active_org_id = o.id) AS chats,
            (SELECT MAX(t.last_seen_at) FROM telegram_chats t WHERE t.active_org_id = o.id) AS last_seen_at,
            (SELECT COUNT(*) FROM tg_updates u WHERE u.org_id = o.id AND u.received_at >= ?2) AS requests_24h,
            a.scan_enabled, a.interval_hours, a.profile_id, a.next_scan_at, a.last_status, a.news_enabled,
            (SELECT COUNT(*) FROM scan_runs r WHERE r.org_id = o.id AND r.created_at >= ?1) AS scans_today,
            (SELECT s.status FROM scan_batches s WHERE s.org_id = o.id ORDER BY s.created_at DESC LIMIT 1) AS last_batch_status
       FROM organizations o LEFT JOIN org_automation a ON a.org_id = o.id
      WHERE o.status NOT IN ('REJECTED') ORDER BY o.name LIMIT 500`,
  ).bind(day, new Date(Date.now() - 86400_000).toISOString()).all<{ id: string; limits: string | null; chats: number; scan_enabled: number | null } & Record<string, unknown>>()).results;
  const allKeys = (await db.prepare('SELECT * FROM bot_keys ORDER BY revoked_at IS NOT NULL, issued_at DESC LIMIT 5000').all<BotKeyRow>()).results;
  const byOrg = new Map<string, BotKeyRow[]>();
  for (const k of allKeys) { const l = byOrg.get(k.org_id) ?? []; l.push(k); byOrg.set(k.org_id, l); }
  const items = rows.map(({ limits, ...o }) => ({
    ...o, max_scans_per_day: (JSON.parse(limits || '{}') as { max_scans_per_day?: number }).max_scans_per_day ?? DEFAULT_LIMITS.max_scans_per_day,
    access: botAccessView(byOrg.get(o.id) ?? []),
  })).sort((a, b) => Number(b.access.state === 'ACTIVE') - Number(a.access.state === 'ACTIVE'));
  let webhook: Record<string, unknown> | null = null;
  let bot: Record<string, unknown> | null = null;
  const token = await botToken(c.env);
  if (token) {
    const w = await tgCallResult<Record<string, unknown>>(c.env as never, 'getWebhookInfo', {}).catch(() => null);
    if (w) webhook = { configured: !!w.url, correct: w.url === webhookUrl(c.env as never), url_host: (() => { try { return new URL(String(w.url)).host; } catch { return null; } })(), pending_update_count: w.pending_update_count ?? 0,
      last_error_date: w.last_error_date ? new Date(Number(w.last_error_date) * 1000).toISOString() : null, last_error_message: w.last_error_message ?? null };
    const me = await tgCallResult<Record<string, unknown>>(c.env as never, 'getMe', {}).catch(() => null);
    if (me) bot = { username: me.username ?? null, name: me.first_name ?? null };
  }
  const totals = { orgs: items.length, active: items.filter((x) => x.access.state === 'ACTIVE').length, issued: items.filter((x) => x.access.state === 'ISSUED').length,
    chats: items.reduce((n, x) => n + Number(x.chats ?? 0), 0), automated: items.filter((x) => x.scan_enabled === 1).length };
  return c.json({ items, totals, webhook, bot, hosted: (await hostSeen(c.env as never).catch(() => 0)) > Date.now() - HOST_STALE_MS, token_configured: !!token });
});

r.get('/orgs/:orgId', async (c) => {
  const org = await orgOr404(c.env.DB, c.req.param('orgId'));
  return c.json({ org, access: botAccessView(await loadBotAccess(c.env.DB, org.id)) });
});

const IssueBody = z.object({ label: z.string().trim().min(1).max(80).optional(), note: z.string().trim().max(200).optional() }).strict();

// POST /orgs/:orgId/key (SUPERADMIN + step-up): adds a key (shown once). Existing keys keep working.
r.post('/orgs/:orgId/key', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const b = parseWith(IssueBody, await readJsonBody(c.req, 2048));
  const db = c.env.DB;
  const org = await orgOr404(db, c.req.param('orgId'));
  const admin = c.get('admin');
  const live = (await loadBotAccess(db, org.id)).filter((k) => !k.revoked_at);
  if (live.length >= MAX_KEYS_PER_ORG) throw new HttpError(409, 'too_many_keys', `At most ${MAX_KEYS_PER_ORG} keys per business; revoke unused keys first`);
  const k = await mintBotKey();
  const label = b.label ?? `Key ${live.length + 1}`;
  await db.batch([
    issueBotKeyStmt(db, org.id, k, admin.id, label, b.note ?? null),
    platformAuditStmt(db, { admin, action: 'org.bot_key_issue', orgId: org.id, objectType: 'bot_key', objectId: `bk_${k.prefix}`, meta: { prefix: k.prefix, label } }),
    auditStmt(db, { orgId: org.id, actor: `admin:${admin.id}`, actorLabel: `Platform admin ${admin.name}`, action: 'bot.key_issued',
      objectType: 'bot_key', objectId: `bk_${k.prefix}`, meta: { step: 'key_issued', prefix: k.prefix, label } }),
  ]);
  return c.json({ key: k.key, key_id: `bk_${k.prefix}`, label, access: botAccessView(await loadBotAccess(db, org.id)) }, 201);
});

// PATCH /orgs/:orgId/keys/:keyId (SUPERADMIN): rename / annotate a key.
r.patch('/orgs/:orgId/keys/:keyId', async (c) => {
  requireSuperadmin(c);
  const b = parseWith(IssueBody, await readJsonBody(c.req, 2048));
  if (b.label === undefined && b.note === undefined) throw new HttpError(422, 'nothing_to_change', 'Give a label or a note');
  const db = c.env.DB;
  const org = await orgOr404(db, c.req.param('orgId'));
  const res = await db.prepare('UPDATE bot_keys SET label = COALESCE(?, label), note = COALESCE(?, note) WHERE id = ? AND org_id = ?')
    .bind(b.label ?? null, b.note ?? null, c.req.param('keyId'), org.id).run();
  if (!res.meta.changes) throw notFound();
  await platformAuditStmt(db, { admin: c.get('admin'), action: 'bot.admin_action', orgId: org.id, objectType: 'bot_key', objectId: c.req.param('keyId'), meta: { step: 'key_update', ...b } }).run();
  return c.json({ access: botAccessView(await loadBotAccess(db, org.id)) });
});

async function revokeKeys(c: AdminCtx, keyId: string | null) {
  requireSuperadmin(c); requireStepUp(c);
  const db = c.env.DB;
  const org = await orgOr404(db, c.req.param('orgId') ?? '');
  const admin = c.get('admin');
  const res = await db.prepare(`UPDATE bot_keys SET revoked_at = ?, revoked_by = ? WHERE org_id = ? AND revoked_at IS NULL ${keyId ? 'AND id = ?' : ''}`)
    .bind(now(), admin.id, org.id, ...(keyId ? [keyId] : [])).run();
  if (!res.meta.changes) throw new HttpError(409, 'conflict', 'No live bot key to revoke');
  await db.batch([
    platformAuditStmt(db, { admin, action: 'org.bot_key_revoke', orgId: org.id, objectType: keyId ? 'bot_key' : 'org', objectId: keyId ?? org.id, meta: { revoked: res.meta.changes } }),
    auditStmt(db, { orgId: org.id, actor: `admin:${admin.id}`, actorLabel: `Platform admin ${admin.name}`, action: 'bot.key_revoked', objectType: keyId ? 'bot_key' : 'org', objectId: keyId ?? org.id, meta: { revoked: res.meta.changes } }),
  ]);
  return c.json({ revoked: res.meta.changes, access: botAccessView(await loadBotAccess(db, org.id)) });
}
r.post('/orgs/:orgId/keys/:keyId/revoke', (c) => revokeKeys(c, c.req.param('keyId')));
r.post('/orgs/:orgId/revoke', (c) => revokeKeys(c, null)); // every key of the business

r.post('/telegram/setup', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const webhook = await ensureWebhook(c.env as never, { force: true });
  const out = { ...(await registerBotProfile(c.env)), webhook };
  await platformAuditStmt(c.env.DB, { admin: c.get('admin'), action: 'bot.admin_action', objectType: 'telegram', objectId: 'profile', meta: { step: 'setup', ...out } }).run();
  return c.json(out);
});

/* ---------------- 0017: bot request log + broadcasts ---------------- */
// GET /requests?org_id=&user_id=&key_id=&outcome= (any admin): last-24h volume/latency and the latest requests with
// who (user, business, key), what (command / button action / menu) and the outcome. Never message text.
r.get('/requests', async (c) => {
  const db = c.env.DB;
  const since = new Date(Date.now() - 86400_000).toISOString();
  const f: string[] = []; const fb: unknown[] = [];
  const q = (k: string, col: string, re: RegExp) => { const v = c.req.query(k); if (v && re.test(v)) { f.push(`${col} = ?`); fb.push(v); } };
  q('org_id', 'u.org_id', /^org_[a-z0-9]{4,40}$/); q('user_id', 'u.user_id', /^usr_[a-z0-9]{4,40}$/); q('key_id', 'u.bot_key_id', /^bk_[a-z0-9]{4,40}$/);
  q('outcome', 'u.outcome', /^[a-z_]{2,20}$/);
  const W = f.length ? ` AND ${f.join(' AND ')}` : '';
  const lat = (await db.prepare(`SELECT u.ms FROM tg_updates u WHERE u.received_at >= ? AND u.ms IS NOT NULL${W} ORDER BY u.ms`).bind(since, ...fb).all<{ ms: number }>()).results.map((x) => x.ms);
  const pct = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : null);
  const [kinds, hours, recent, outcomes] = await db.batch([
    db.prepare(`SELECT COALESCE(u.kind,'?') AS kind, COUNT(*) AS n, CAST(AVG(u.ms) AS INTEGER) AS avg_ms, MAX(u.ms) AS max_ms,
                       SUM(CASE WHEN u.ok = 0 OR u.outcome = 'error' THEN 1 ELSE 0 END) AS errors
                  FROM tg_updates u WHERE u.received_at >= ?${W} GROUP BY u.kind ORDER BY n DESC LIMIT 40`).bind(since, ...fb),
    db.prepare(`SELECT substr(u.received_at, 1, 13) AS hour, COUNT(*) AS n, CAST(AVG(u.ms) AS INTEGER) AS avg_ms FROM tg_updates u WHERE u.received_at >= ?${W} GROUP BY hour ORDER BY hour`).bind(since, ...fb),
    db.prepare(`SELECT u.update_id, u.kind, u.ms, u.ok, u.outcome, u.received_at, u.user_id, u.org_id, u.bot_key_id,
                       us.name AS user_name, us.email AS user_email, o.name AS org_name, k.label AS key_label, k.key_prefix
                  FROM tg_updates u LEFT JOIN users us ON us.id = u.user_id LEFT JOIN organizations o ON o.id = u.org_id LEFT JOIN bot_keys k ON k.id = u.bot_key_id
                 WHERE 1 = 1${W} ORDER BY u.received_at DESC LIMIT 200`).bind(...fb),
    db.prepare(`SELECT COALESCE(u.outcome,'?') AS outcome, COUNT(*) AS n FROM tg_updates u WHERE u.received_at >= ?${W} GROUP BY u.outcome`).bind(since, ...fb),
  ]);
  return c.json({
    window: '24h', total: lat.length, p50_ms: pct(0.5), p95_ms: pct(0.95), max_ms: lat.length ? lat[lat.length - 1] : null,
    kinds: kinds.results, hours: hours.results, recent: recent.results, outcomes: outcomes.results,
  });
});

// GET /users (any admin): every linked bot user — business, key they activated with, last seen, request volume.
r.get('/users', async (c) => {
  const d1 = new Date(Date.now() - 86400_000).toISOString(), d7 = new Date(Date.now() - 7 * 86400_000).toISOString();
  const { results } = await c.env.DB.prepare(
    `SELECT t.chat_ref, t.user_id, us.name AS user_name, us.email AS user_email, t.active_org_id AS org_id, o.name AS org_name,
            m.role, t.bot_key_id, k.label AS key_label, k.key_prefix, k.revoked_at AS key_revoked_at, t.locale, t.created_at AS linked_at, t.last_seen_at,
            (SELECT COUNT(*) FROM tg_updates u WHERE u.chat_ref = t.chat_ref AND u.received_at >= ?) AS requests_24h,
            (SELECT COUNT(*) FROM tg_updates u WHERE u.chat_ref = t.chat_ref AND u.received_at >= ?) AS requests_7d,
            (SELECT u.kind FROM tg_updates u WHERE u.chat_ref = t.chat_ref ORDER BY u.received_at DESC LIMIT 1) AS last_request
       FROM telegram_chats t LEFT JOIN users us ON us.id = t.user_id LEFT JOIN organizations o ON o.id = t.active_org_id
       LEFT JOIN memberships m ON m.user_id = t.user_id AND m.org_id = t.active_org_id LEFT JOIN bot_keys k ON k.id = t.bot_key_id
      WHERE t.chat_type = 'private' ORDER BY t.last_seen_at IS NULL, t.last_seen_at DESC LIMIT 500`).bind(d1, d7).all();
  return c.json({ items: results.map(({ chat_ref, ...x }) => ({ ...x, ref: String(chat_ref).slice(0, 10) })) });
});

const Broadcast = z.object({
  target: z.union([z.literal('ALL'), z.string().regex(/^org_[a-z0-9]{6,40}$/)]),
  text: z.string().trim().min(3).max(3000),
  reason: z.string().trim().min(5).max(500),
}).strict();

// POST /broadcast (SUPERADMIN + step-up): plain text (HTML-escaped) to every linked private chat of one org or of
// every org whose bot key is ACTIVE. Max 3 per hour. Stored in bot_broadcasts and platform-audited.
r.post('/broadcast', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  if (!(await botToken(c.env))) throw new HttpError(503, 'telegram_not_configured', 'TELEGRAM_BOT_TOKEN is not set');
  const admin = c.get('admin');
  const db = c.env.DB;
  const b = parseWith(Broadcast, await readJsonBody(c.req, 8 * 1024));
  const recent = (await db.prepare('SELECT COUNT(*) AS n FROM bot_broadcasts WHERE created_at > ?').bind(new Date(Date.now() - 3600_000).toISOString()).first<{ n: number }>())?.n ?? 0;
  if (recent >= 3) throw new HttpError(429, 'rate_limited', 'At most 3 broadcasts per hour');
  let orgs: { id: string; name: string }[];
  if (b.target === 'ALL') {
    orgs = (await db.prepare(`SELECT o.id, o.name FROM organizations o WHERE o.status = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM bot_keys k WHERE k.org_id = o.id AND k.activated_at IS NOT NULL AND k.revoked_at IS NULL)`).all<{ id: string; name: string }>()).results;
  } else {
    orgs = [await orgOr404(db, b.target)];
  }
  const { tgToOrgChats } = await import('../../lib/platform-notify');
  const { esc } = await import('../../lib/telegram/render');
  const html = `📣 <b>NoosPire</b>\n\n${esc(b.text)}`;
  const tot = { chats: 0, sent: 0, failed: 0 };
  for (const o of orgs) { const x = await tgToOrgChats(c.env, o.id, html); tot.chats += x.chats; tot.sent += x.sent; tot.failed += x.failed; }
  const id = `bbc_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  await db.batch([
    db.prepare('INSERT INTO bot_broadcasts (id, created_by, target, text, chats, sent, failed, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .bind(id, admin.id, b.target, b.text, tot.chats, tot.sent, tot.failed, now()),
    platformAuditStmt(db, { admin, action: 'bot.broadcast', orgId: b.target === 'ALL' ? null : b.target, objectType: 'bot_broadcast', objectId: id,
      meta: { target: b.target, orgs: orgs.length, ...tot, chars: b.text.length, reason: b.reason } }),
    ...orgs.map((o) => auditStmt(db, { orgId: o.id, actor: `platform:${admin.id}`, actorLabel: 'NoosPire platform admin', action: 'bot.admin_message', objectType: 'bot_broadcast', objectId: id, meta: { chars: b.text.length } })),
  ]);
  return c.json({ id, orgs: orgs.length, ...tot }, 201);
});

r.get('/broadcasts', async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT b.id, b.target, b.text, b.chats, b.sent, b.failed, b.created_at, u.name AS created_by_name, o.name AS org_name
      FROM bot_broadcasts b LEFT JOIN users u ON u.id = b.created_by LEFT JOIN organizations o ON o.id = b.target ORDER BY b.created_at DESC LIMIT 50`).all();
  return c.json({ items: results });
});

export default r;
