// OWNER: monitoring/notifications (S5). Mounted at /api/orgs/:orgId/notifications.
// In-app center (finding.read; project-scoped members see only events on their projects' assets):
//   GET  /                ?unread=1&page&size     GET /unread-count
//   POST /read {ids[]}    POST /read-all
// Channels + rules (integration.manage). Destination secrets are write-only: never returned, only `host`
// and `has_secret` flags.
//   GET /kinds · GET /channels · POST /channels · PATCH /channels/:id · DELETE /channels/:id
//   POST /channels/:id/test · POST /channels/:id/telegram-code · GET /channels/:id/deliveries
import { activateBotKey } from '../lib/botkey';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx } from '../lib/types';
import { SEVERITIES } from '../lib/types';
import { HttpError, notFound, parseWith, readJsonBody } from '../lib/errors';
import { requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { requireDataKey } from '../lib/crypto';
import { UnsafeTargetError } from '../lib/net';
import { id as newId, now, pageParams, parseJson } from '../lib/util';
import { redact } from '../lib/redact';
import {
  CHANNEL_KINDS, ChannelError, URL_KINDS, openSecret, sealSecret, sendToChannel, validateDestination, type ChannelConfig, type ChannelKind, type ChannelRow,
} from '../lib/channels';
import { issueLinkCode, linkInstructions } from '../lib/telegram/link';
import { botToken } from '../lib/telegram/token';
import { botAccessView, loadBotAccess } from '../lib/botkey';
import { audit } from '../lib/audit';
import { EVENT_KINDS, TIMEZONES, eventVisibility, notifyAudit } from '../lib/notify';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });
const TEST_SENDS_PER_10MIN = 5;
const MAX_CHANNELS = 20;

/* ---------------- in-app center ---------------- */
function visible(c: Ctx) {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  return eventVisibility(org.projectIds);
}

r.get('/', async (c) => {
  const org = c.get('org');
  const vis = visible(c);
  const user = c.get('user');
  const { page, size, offset } = pageParams((k) => c.req.query(k), 20);
  const unread = c.req.query('unread') === '1';
  const mark = await c.env.DB.prepare('SELECT read_before FROM notification_read_marks WHERE org_id = ? AND user_id = ?').bind(org.orgId, user.id).first<{ read_before: string }>();
  const rb = mark?.read_before ?? '';
  const readExpr = `(e.created_at <= ? OR EXISTS (SELECT 1 FROM notification_reads nr WHERE nr.user_id = ? AND nr.event_id = e.id))`;
  const where = `e.org_id = ? AND ${vis.sql} ${unread ? `AND NOT ${readExpr}` : ''}`;
  const binds = [org.orgId, ...vis.binds, ...(unread ? [rb, user.id] : [])];
  const [rows, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT e.*, ${readExpr} AS is_read FROM notification_events e WHERE ${where} ORDER BY e.created_at DESC LIMIT ? OFFSET ?`)
      .bind(rb, user.id, ...binds, size, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM notification_events e WHERE ${where}`).bind(...binds),
  ]);
  type Ev = { id: string; kind: string; severity: string; title: string; body: string | null; object_type: string | null; object_id: string | null; asset_id: string | null; data: string; created_at: string; is_read: number };
  return c.json({
    items: (rows.results as Ev[]).map((e) => {
      const d = parseJson<Record<string, unknown>>(e.data, {});
      return { id: e.id, kind: e.kind, severity: e.severity, title: e.title, title_en: typeof d.title_en === 'string' ? d.title_en : null, body: e.body,
        object_type: e.object_type, object_id: e.object_id, asset_id: e.asset_id, created_at: e.created_at, read: !!e.is_read };
    }),
    page, size, total: (total.results[0] as { n: number })?.n ?? 0,
  });
});

r.get('/unread-count', async (c) => {
  const org = c.get('org');
  const vis = visible(c);
  const user = c.get('user');
  const mark = await c.env.DB.prepare('SELECT read_before FROM notification_read_marks WHERE org_id = ? AND user_id = ?').bind(org.orgId, user.id).first<{ read_before: string }>();
  const row = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM notification_events e WHERE e.org_id = ? AND ${vis.sql} AND e.created_at > ?
       AND NOT EXISTS (SELECT 1 FROM notification_reads nr WHERE nr.user_id = ? AND nr.event_id = e.id)`,
  ).bind(org.orgId, ...vis.binds, mark?.read_before ?? '', user.id).first<{ n: number }>();
  return c.json({ unread: row?.n ?? 0 });
});

const ReadBody = z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(100) }).strict();
r.post('/read', async (c) => {
  const org = c.get('org');
  const vis = visible(c);
  const b = parseWith(ReadBody, await readJsonBody(c.req));
  const db = c.env.DB;
  // Only events of this org that the member can see are marked (ids of other orgs are silently ignored).
  const ok = (await db.prepare(`SELECT e.id FROM notification_events e WHERE e.org_id = ? AND ${vis.sql} AND e.id IN (${b.ids.map(() => '?').join(',')})`)
    .bind(org.orgId, ...vis.binds, ...b.ids).all<{ id: string }>()).results;
  const t = now();
  if (ok.length) await db.batch(ok.map((e) => db.prepare('INSERT OR IGNORE INTO notification_reads (org_id, user_id, event_id, read_at) VALUES (?,?,?,?)').bind(org.orgId, c.get('user').id, e.id, t)));
  return c.json({ marked: ok.length });
});

r.post('/read-all', async (c) => {
  const org = c.get('org');
  visible(c);
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO notification_read_marks (org_id, user_id, read_before) VALUES (?,?,?)
                      ON CONFLICT (org_id, user_id) DO UPDATE SET read_before = excluded.read_before`).bind(org.orgId, c.get('user').id, t),
    c.env.DB.prepare('DELETE FROM notification_reads WHERE org_id = ? AND user_id = ? AND read_at <= ?').bind(org.orgId, c.get('user').id, t),
  ]);
  return c.json({ read_before: t });
});

r.get('/kinds', async (c) => c.json({ kinds: EVENT_KINDS, severities: SEVERITIES, channel_kinds: CHANNEL_KINDS, timezones: TIMEZONES,
  telegram: { configured: !!(await botToken(c.env)), bot_username: c.env.TELEGRAM_BOT_USERNAME ?? null } }));

/* ---------------- channels ---------------- */
const Rule = {
  kinds: z.array(z.string().regex(/^[a-z_]+\.[a-z_]+$/).max(60)).max(30).optional(),
  min_severity: z.enum(SEVERITIES as [string, ...string[]]).optional(),
  mode: z.enum(['IMMEDIATE', 'DIGEST']).optional(),
  digest_hour: z.number().int().min(0).max(23).optional(),
  quiet_start: z.number().int().min(0).max(23).nullish(),
  quiet_end: z.number().int().min(0).max(23).nullish(),
  timezone: z.enum(TIMEZONES as [string, ...string[]]).optional(),
  locale: z.enum(['vi', 'en']).optional(),
};
const Recipients = z.union([z.enum(['ADMINS', 'MEMBERS']), z.array(z.string().min(1).max(64)).min(1).max(20)]);
const CreateChannel = z.object({
  kind: z.enum(CHANNEL_KINDS as [ChannelKind, ...ChannelKind[]]),
  name: z.string().trim().min(1).max(80),
  url: z.string().max(2048).optional(),
  secret: z.string().min(16).max(256).optional(),
  recipients: Recipients.optional(),
  ...Rule,
}).strict();
const PatchChannel = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  url: z.string().max(2048).optional(),
  secret: z.string().min(16).max(256).optional(),
  recipients: Recipients.optional(),
  ...Rule,
}).strict();

export function channelView(ch: ChannelRow) {
  const cfg = parseJson<ChannelConfig>(ch.config, {});
  return {
    id: ch.id, kind: ch.kind, name: ch.name, status: ch.status, host: cfg.host ?? null, recipients: cfg.recipients ?? null,
    chat_title: cfg.chat_title ?? null, chat_type: cfg.chat_type ?? null, locale: cfg.locale ?? 'vi',
    has_destination: !!ch.secret_enc, // the URL / chat id / HMAC secret themselves are write-only
    rule: { kinds: parseJson<string[]>(ch.kinds, []), min_severity: ch.min_severity, mode: ch.mode, digest_hour: ch.digest_hour,
      quiet_start: ch.quiet_start, quiet_end: ch.quiet_end, timezone: ch.timezone },
    health: { failure_count: ch.failure_count, last_error: ch.last_error, last_success_at: ch.last_success_at, disabled_reason: ch.disabled_reason },
    created_at: ch.created_at, updated_at: ch.updated_at,
  };
}

function badDestination(e: unknown): never {
  if (e instanceof UnsafeTargetError) throw new HttpError(422, 'unsafe_destination', e.message, [{ path: ['url'], message: e.code }]);
  throw new HttpError(422, 'unsafe_destination', 'Destination could not be validated', [{ path: ['url'], message: 'dns' }]);
}

async function validRecipients(c: Ctx, r: z.infer<typeof Recipients> | undefined): Promise<ChannelConfig['recipients']> {
  if (!r || !Array.isArray(r)) return r ?? 'ADMINS';
  const ok = (await c.env.DB.prepare(`SELECT user_id FROM memberships WHERE org_id = ? AND user_id IN (${r.map(() => '?').join(',')})`)
    .bind(c.get('org').orgId, ...r).all<{ user_id: string }>()).results.map((x) => x.user_id);
  if (ok.length !== new Set(r).size) throw new HttpError(422, 'validation', 'Recipients must be members of this organization', [{ path: ['recipients'], message: 'not_member' }]);
  return ok;
}

async function newTelegramCode(c: Ctx, channelId: string) {
  const { code, expires_at } = await issueLinkCode(c.env.DB, { kind: 'CHANNEL', orgId: c.get('org').orgId, channelId, createdBy: c.get('user').id });
  return { ...linkInstructions(c.env, code), expires_at };
}

r.get('/channels', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'integration.manage');
  const rs = await c.env.DB.prepare('SELECT * FROM notification_channels WHERE org_id = ? ORDER BY created_at').bind(org.orgId).all<ChannelRow>();
  return c.json({ items: rs.results.map(channelView) });
});

r.post('/channels', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'integration.manage');
  const b = parseWith(CreateChannel, await readJsonBody(c.req));
  const db = c.env.DB;
  const cnt = await db.prepare('SELECT COUNT(*) AS n FROM notification_channels WHERE org_id = ?').bind(org.orgId).first<{ n: number }>();
  if ((cnt?.n ?? 0) >= MAX_CHANNELS) throw new HttpError(422, 'quota_channels', `At most ${MAX_CHANNELS} channels`);
  const id = newId('nch');
  const cfg: ChannelConfig = { locale: b.locale ?? 'vi' };
  let secretEnc: string | null = null;
  let status = 'ACTIVE';
  if (URL_KINDS.has(b.kind)) {
    if (!b.url) throw new HttpError(422, 'validation', 'url is required', [{ path: ['url'], message: 'required' }]);
    if (b.kind === 'WEBHOOK' && !b.secret) throw new HttpError(422, 'validation', 'A signing secret (≥ 16 chars) is required', [{ path: ['secret'], message: 'required' }]);
    requireDataKey(c.env);
    const dest = await validateDestination(b.kind, b.url).catch(badDestination);
    cfg.host = dest.host;
    secretEnc = await sealSecret(c.env, id, { url: dest.url, ...(b.kind === 'WEBHOOK' ? { secret: b.secret } : {}) });
  } else if (b.kind === 'EMAIL') {
    cfg.recipients = await validRecipients(c, b.recipients);
  } else if (b.kind === 'TELEGRAM') {
    requireDataKey(c.env);
    status = 'PENDING'; // becomes ACTIVE when the chat sends /start <code> to the bot
  }
  const t = now();
  await db.batch([
    db.prepare(`INSERT INTO notification_channels (id, org_id, kind, name, status, config, secret_enc, kinds, min_severity, mode, digest_hour, quiet_start, quiet_end, timezone, created_by, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, org.orgId, b.kind, b.name, status, JSON.stringify(cfg), secretEnc, JSON.stringify(b.kinds ?? []), b.min_severity ?? 'MEDIUM', b.mode ?? 'IMMEDIATE',
        b.digest_hour ?? 8, b.quiet_start ?? null, b.quiet_end ?? null, b.timezone ?? 'Asia/Ho_Chi_Minh', c.get('user').id, t, t),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: notifyAudit('integration.channel_create'), objectType: 'notification_channel', objectId: id,
      meta: { kind: b.kind, name: b.name, host: cfg.host ?? null, mode: b.mode ?? 'IMMEDIATE', min_severity: b.min_severity ?? 'MEDIUM', kinds: b.kinds ?? [] } }),
  ]);
  const row = await db.prepare('SELECT * FROM notification_channels WHERE id = ?').bind(id).first<ChannelRow>();
  const telegram = b.kind === 'TELEGRAM' ? await newTelegramCode(c, id) : undefined;
  return c.json({ channel: channelView(row!), ...(telegram ? { telegram } : {}) }, 201);
});

async function loadChannel(c: Ctx): Promise<ChannelRow> {
  const org = c.get('org');
  requirePerm(org, 'integration.manage');
  const ch = await c.env.DB.prepare('SELECT * FROM notification_channels WHERE id = ? AND org_id = ?').bind(c.req.param('id'), org.orgId).first<ChannelRow>();
  if (!ch) throw notFound();
  return ch;
}

r.patch('/channels/:id', async (c) => {
  const ch = await loadChannel(c);
  const b = parseWith(PatchChannel, await readJsonBody(c.req));
  const db = c.env.DB;
  const org = c.get('org');
  const cfg = parseJson<ChannelConfig>(ch.config, {});
  if (b.locale) cfg.locale = b.locale;
  let secretEnc = ch.secret_enc;
  if (b.url !== undefined || b.secret !== undefined) {
    if (!URL_KINDS.has(ch.kind)) throw new HttpError(422, 'validation', 'This channel has no URL');
    requireDataKey(c.env);
    const cur = await openSecret(c.env, ch).catch(() => ({} as { url?: string; secret?: string }));
    const url = b.url ?? cur.url;
    if (!url) throw new HttpError(422, 'validation', 'url is required');
    const dest = await validateDestination(ch.kind, url).catch(badDestination);
    cfg.host = dest.host;
    secretEnc = await sealSecret(c.env, ch.id, { url: dest.url, ...(ch.kind === 'WEBHOOK' ? { secret: b.secret ?? cur.secret } : {}) });
  }
  if (b.recipients !== undefined && ch.kind === 'EMAIL') cfg.recipients = await validRecipients(c, b.recipients);
  let status = ch.status;
  if (b.enabled === false) status = 'DISABLED';
  if (b.enabled === true && ch.status === 'DISABLED') status = ch.kind === 'TELEGRAM' && !ch.secret_enc ? 'PENDING' : 'ACTIVE';
  const t = now();
  await db.batch([
    db.prepare(`UPDATE notification_channels SET name = ?, status = ?, config = ?, secret_enc = ?, kinds = ?, min_severity = ?, mode = ?, digest_hour = ?,
                       quiet_start = ?, quiet_end = ?, timezone = ?, failure_count = CASE WHEN ? THEN 0 ELSE failure_count END,
                       disabled_reason = CASE WHEN ? = 'DISABLED' THEN COALESCE(?, disabled_reason) ELSE NULL END, retry_after = NULL, updated_at = ?
                 WHERE id = ? AND org_id = ?`)
      .bind(b.name ?? ch.name, status, JSON.stringify(cfg), secretEnc, b.kinds ? JSON.stringify(b.kinds) : ch.kinds, b.min_severity ?? ch.min_severity, b.mode ?? ch.mode,
        b.digest_hour ?? ch.digest_hour, b.quiet_start !== undefined ? b.quiet_start : ch.quiet_start, b.quiet_end !== undefined ? b.quiet_end : ch.quiet_end,
        b.timezone ?? ch.timezone, status !== ch.status && status === 'ACTIVE' ? 1 : 0, status, b.enabled === false ? 'user' : null, t, ch.id, org.orgId),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: notifyAudit('integration.channel_update'), objectType: 'notification_channel', objectId: ch.id,
      meta: { kind: ch.kind, status, destination_changed: b.url !== undefined || b.secret !== undefined, fields: Object.keys(b).filter((k) => k !== 'url' && k !== 'secret') } }),
  ]);
  const row = await db.prepare('SELECT * FROM notification_channels WHERE id = ?').bind(ch.id).first<ChannelRow>();
  return c.json({ channel: channelView(row!) });
});

r.delete('/channels/:id', async (c) => {
  const ch = await loadChannel(c);
  const db = c.env.DB;
  await db.batch([
    db.prepare('DELETE FROM notification_channels WHERE id = ? AND org_id = ?').bind(ch.id, ch.org_id),
    auditStmt(db, { orgId: ch.org_id, ...who(c), action: notifyAudit('integration.channel_delete'), objectType: 'notification_channel', objectId: ch.id, meta: { kind: ch.kind, name: ch.name } }),
  ]);
  return c.body(null, 204);
});

r.post('/channels/:id/test', async (c) => {
  const ch = await loadChannel(c);
  const db = c.env.DB;
  if (ch.status !== 'ACTIVE') throw new HttpError(409, 'channel_inactive', ch.status === 'PENDING' ? 'Link the Telegram chat first' : 'Enable the channel first');
  const recent = await db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'integration.channel_test' AND object_id = ? AND at > ?`)
    .bind(ch.org_id, ch.id, new Date(Date.now() - 10 * 60_000).toISOString()).first<{ n: number }>();
  if ((recent?.n ?? 0) >= TEST_SENDS_PER_10MIN) throw new HttpError(429, 'rate_limited', 'Too many test messages; try again in a few minutes');
  const org = await db.prepare('SELECT name FROM organizations WHERE id = ?').bind(ch.org_id).first<{ name: string }>();
  let result: { ok: boolean; error?: string; code?: string };
  try {
    await sendToChannel(c.env, ch, { kind: 'test', severity: 'INFO', test: true, org_name: org?.name,
      title: 'Tin nhắn thử từ NoosPire — kênh thông báo hoạt động', title_en: 'Test message from NoosPire — the notification channel works' });
    result = { ok: true };
  } catch (e) {
    const err = e instanceof ChannelError ? e : new ChannelError('error', 'Send failed', true);
    result = { ok: false, code: err.code, error: redact(err.message, 300) ?? 'error' };
  }
  await auditStmt(db, { orgId: ch.org_id, ...who(c), action: notifyAudit('integration.channel_test'), objectType: 'notification_channel', objectId: ch.id,
    meta: { kind: ch.kind, ok: result.ok, code: result.code ?? null } }).run();
  return c.json(result, result.ok ? 200 : 502);
});

r.post('/channels/:id/telegram-code', async (c) => {
  const ch = await loadChannel(c);
  if (ch.kind !== 'TELEGRAM') throw new HttpError(422, 'validation', 'Not a Telegram channel');
  const telegram = await newTelegramCode(c, ch.id);
  await auditStmt(c.env.DB, { orgId: ch.org_id, ...who(c), action: notifyAudit('integration.telegram_code'), objectType: 'notification_channel', objectId: ch.id, meta: { expires_at: telegram.expires_at } }).run();
  return c.json({ telegram });
});

r.get('/channels/:id/deliveries', async (c) => {
  const ch = await loadChannel(c);
  const rs = await c.env.DB.prepare(
    `SELECT d.id, d.event_id, d.status, d.attempts, d.next_attempt_at, d.last_error, d.created_at, d.sent_at, e.kind, e.severity, e.title
       FROM notification_deliveries d LEFT JOIN notification_events e ON e.id = d.event_id AND e.org_id = d.org_id
      WHERE d.channel_id = ? AND d.org_id = ? ORDER BY d.created_at DESC LIMIT 50`,
  ).bind(ch.id, ch.org_id).all();
  return c.json({ items: rs.results });
});

/* ---------- Telegram bot access (0014): admin-issued secret key, entered here by the org ---------- */
//   GET  /bot-access            (any member)          state of the org's bot key (never the key)
//   POST /bot-access/activate   (integration.manage)  {key} → turns the interactive bot on for the org
r.get('/bot-access', async (c) => c.json({ access: botAccessView(await loadBotAccess(c.env.DB, c.get('org').orgId)) }));

r.post('/bot-access/activate', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'integration.manage');
  const b = parseWith(z.object({ key: z.string().trim().min(1).max(120) }).strict(), await readJsonBody(c.req, 1024));
  const access = await activateBotKey(c.env.DB, org.orgId, c.get('user').id, who(c), b.key);
  return c.json({ access });
});

export default r;
