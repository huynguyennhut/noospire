// OWNER: monitoring/notifications (S5). Admin plane, mounted at /api/admin/notifications.
//   GET  /health                         (any admin) dispatcher health: queued / failed / dead counts, disabled channels
//   POST /orgs/:orgId/telegram           (SUPERADMIN + step-up) bind an already-verified Telegram chat to an org
//        {chat_id, user_id?, name?, reason (≥ 10 chars), min_severity?, send_test?}. Without user_id: an org-level
//        notification channel. With user_id (must be a member): the chat is bound to that user (bot commands with
//        the user's RBAC, active org = this org) and gets a personal notification channel for the org. For chats that have started the bot
//        (the bot can only message chats that did). Platform-audited and org-audited; the chat id is encrypted
//        with DATA_KEY and never returned. No chat id or token lives in code.
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { requireDataKey } from '../../lib/crypto';
import { auditStmt } from '../../lib/audit';
import { redact } from '../../lib/redact';
import { ChannelError, sendToChannel, type ChannelRow } from '../../lib/channels';
import { bindUserChat, createBoundOrgChannel, ensurePersonalChannel } from '../../lib/telegram/link';
import { notifyAudit } from '../../lib/notify';
import { platformAuditStmt, requireStepUp, requireSuperadmin, type AdminEnv, type PlatformAction } from '../lib';

const r = new Hono<AdminEnv>();

export async function dispatcherHealth(db: D1Database) {
  const [del, ev, ch] = await db.batch([
    db.prepare(`SELECT status, COUNT(*) AS n FROM notification_deliveries WHERE created_at > datetime('now','-7 days') OR status IN ('QUEUED','SENDING','DIGEST') GROUP BY status`),
    db.prepare(`SELECT COUNT(*) AS pending, MIN(created_at) AS oldest FROM notification_events WHERE dispatched_at IS NULL`),
    db.prepare(`SELECT c.id, c.org_id, o.name AS org_name, c.kind, c.status, c.failure_count, c.last_error, c.disabled_reason, c.updated_at
                  FROM notification_channels c JOIN organizations o ON o.id = c.org_id
                 WHERE c.status = 'DISABLED' OR c.failure_count > 0 ORDER BY c.failure_count DESC, c.updated_at DESC LIMIT 20`),
  ]);
  const counts: Record<string, number> = { QUEUED: 0, SENDING: 0, DIGEST: 0, SENT: 0, DEAD: 0, SUPPRESSED: 0 };
  for (const x of del.results as { status: string; n: number }[]) counts[x.status] = x.n;
  const e = ev.results[0] as { pending: number; oldest: string | null } | undefined;
  type Ch = { id: string; org_id: string; org_name: string; kind: string; status: string; failure_count: number; last_error: string | null; disabled_reason: string | null; updated_at: string };
  return {
    events_pending: e?.pending ?? 0, oldest_pending_at: e?.oldest ?? null, deliveries: counts,
    channels: (ch.results as Ch[]).map((x) => ({ ...x, org: { id: x.org_id, name: x.org_name }, last_error: redact(x.last_error, 200) })),
  };
}

r.get('/health', async (c) => c.json(await dispatcherHealth(c.env.DB)));

const Link = z.object({
  chat_id: z.string().regex(/^-?\d{1,20}$/),
  user_id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80).default('Telegram'),
  reason: z.string().trim().min(10).max(500),
  min_severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO']).default('MEDIUM'),
  send_test: z.boolean().default(false),
}).strict();

r.post('/orgs/:orgId/telegram', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  requireDataKey(c.env);
  const b = parseWith(Link, await readJsonBody(c.req));
  const db = c.env.DB;
  const orgId = c.req.param('orgId');
  const org = await db.prepare('SELECT id, name FROM organizations WHERE id = ?').bind(orgId).first<{ id: string; name: string }>();
  if (!org) throw notFound();
  const admin = c.get('admin');
  let channelId: string;
  if (b.user_id) {
    const mem = await db.prepare('SELECT u.locale FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.user_id = ? AND u.disabled_at IS NULL')
      .bind(orgId, b.user_id).first<{ locale: string }>();
    if (!mem) throw new HttpError(422, 'validation', 'user_id must be an active member of this organization', [{ path: ['user_id'], message: 'not_member' }]);
    const chatRef = await bindUserChat(c.env, { chatId: b.chat_id, chatType: 'private', userId: b.user_id, orgId, via: 'platform_admin' });
    channelId = (await ensurePersonalChannel(c.env, { orgId, chatRef, chatId: b.chat_id, userId: b.user_id, locale: mem.locale, minSeverity: b.min_severity })).id;
  } else {
    channelId = await createBoundOrgChannel(c.env, orgId, b.name, b.chat_id, { min_severity: b.min_severity });
  }
  // chat id is not written to audit meta (only its last 3 digits, to tell bindings apart).
  const hint = `…${b.chat_id.slice(-3)}`;
  await db.batch([
    platformAuditStmt(db, { admin, action: 'org.telegram_link' as PlatformAction, orgId, objectType: 'notification_channel', objectId: channelId,
      meta: { reason: b.reason, chat_hint: hint, user_id: b.user_id ?? null } }),
    auditStmt(db, { orgId, actor: `admin:${admin.id}`, actorLabel: `Platform admin ${admin.name}`, action: notifyAudit('integration.telegram_linked'),
      objectType: 'notification_channel', objectId: channelId, meta: { via: 'platform_admin', chat_hint: hint, user_binding: !!b.user_id } }),
  ]);
  let test: { ok: boolean; code?: string } | undefined;
  if (b.send_test) {
    const ch = await db.prepare('SELECT * FROM notification_channels WHERE id = ?').bind(channelId).first<ChannelRow>();
    try {
      await sendToChannel(c.env, ch!, { kind: 'test', severity: 'INFO', test: true, org_name: org.name,
        title: 'Kênh Telegram đã được liên kết với NoosPire', title_en: 'This Telegram chat is now linked to NoosPire' });
      test = { ok: true };
    } catch (e) { test = { ok: false, code: e instanceof ChannelError ? e.code : 'error' }; }
  }
  return c.json({ channel: { id: channelId, kind: 'TELEGRAM', status: 'ACTIVE', name: b.name, chat_hint: hint, user_binding: !!b.user_id }, test }, 201);
});

export default r;
