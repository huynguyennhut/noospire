// OWNER: monitoring/notifications (S5). Mounted at /api/integrations.
//   POST   /telegram/webhook      public; Telegram Bot API updates. Authenticated by `X-Telegram-Bot-Api-Secret-Token`
//                                 (setWebhook secret_token = TELEGRAM_WEBHOOK_SECRET), constant-time compare; 401 on
//                                 mismatch, 503 when the platform secret is not configured. Valid calls always get 200
//                                 (so Telegram does not retry); the update is routed by lib/telegram/router.ts.
//   POST   /telegram/link-code    session (+CSRF): one-time code binding a private chat to the signed-in user.
//   GET    /telegram/chats        session: the signed-in user's linked chats (no chat ids returned).
//   DELETE /telegram/chats/:ref   session (+CSRF): unlink one of them.
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types';
import { HttpError, notFound, readBodyText } from '../lib/errors';
import { requireSession } from '../lib/auth';
import { auditStmt, type AuditAction } from '../lib/audit';
import { requireDataKey } from '../lib/crypto';
import { safeEqual } from '../lib/util';
import { processReportJobs } from '../lib/telegram/report-jobs';
import { handleUpdate, type TgUpdate } from '../lib/telegram/router';
import { tgSend } from '../lib/telegram/render';
import { botToken, webhookSecretFor } from '../lib/telegram/token';
import { issueLinkCode, linkInstructions, unbindChat } from '../lib/telegram/link';

const r = new Hono<AppEnv>();

r.post('/telegram/webhook', async (c) => {
  // Either secret is valid: the one derived from the bot token (webhook.ts sets it) or an explicit Worker secret.
  const token = await botToken(c.env);
  const expected = [c.env.TELEGRAM_WEBHOOK_SECRET?.trim(), token ? await webhookSecretFor(token) : null].filter((x): x is string => !!x);
  if (!expected.length) throw new HttpError(503, 'telegram_not_configured', 'Telegram webhook is not configured');
  const got = c.req.header('x-telegram-bot-api-secret-token') ?? '';
  if (!expected.some((x) => safeEqual(got, x))) throw new HttpError(401, 'unauthorized', 'Bad secret token');
  let upd: TgUpdate;
  try { upd = JSON.parse(await readBodyText(c.req, 64 * 1024)) as TgUpdate; } catch (e) { if (e instanceof HttpError && e.status === 413) throw e; return c.json({ ok: true }); }
  // 0016: Telegram retries slow deliveries — process each update_id once (retries get 200 immediately).
  if (typeof upd?.update_id === 'number' && Number.isSafeInteger(upd.update_id)) {
    let first: D1Result;
    try { first = await c.env.DB.prepare('INSERT OR IGNORE INTO tg_updates (update_id, received_at) VALUES (?, ?)').bind(upd.update_id, new Date().toISOString()).run(); }
    catch (e) {
      // The database is unavailable (e.g. the D1 daily quota is used up): say so instead of going silent.
      console.error('telegram update: database unavailable', e instanceof Error ? e.message.slice(0, 120) : 'error');
      const chat = upd.message?.chat ?? upd.callback_query?.message?.chat;
      if (chat?.type === 'private') await tgSend(c.env, String(chat.id), '⚠️ Hệ thống NoosPire đang tạm gián đoạn. Vui lòng thử lại sau.').catch(() => undefined);
      return c.json({ ok: true });
    }
    if (!first.meta.changes) {
      // 0018: a previous attempt that never finished (Worker killed mid-update → Telegram saw 5xx) is processed again
      // once it is older than the longest handler (AI call ≤ 90 s); a finished or still-running one is acknowledged.
      const retry = await c.env.DB.prepare('UPDATE tg_updates SET received_at = ?, outcome = ? WHERE update_id = ? AND ms IS NULL AND received_at < ?')
        .bind(new Date().toISOString(), 'retry', upd.update_id, new Date(Date.now() - 95_000).toISOString()).run();
      if (!retry.meta.changes) return c.json({ ok: true, duplicate: true });
    }
  }
  const t0 = Date.now();
  let info: Awaited<ReturnType<typeof handleUpdate>> | null = null;
  let ok = 1;
  try { info = await handleUpdate(c.env, upd); } catch (e) { ok = 0; console.error('telegram update', e instanceof Error ? e.message : String(e)); }
  // 0017/0018: request log for the admin plane — who (user/business/key), what (command, button action, menu) and the
  // outcome, plus duration. Never message text or arguments.
  if (typeof upd?.update_id === 'number') {
    if (info?.outcome === 'error') ok = 0;
    const kind = upd.callback_query ? 'callback' : upd.message?.text?.startsWith('/') ? `cmd:${upd.message.text.slice(1).split(/[\s@]/)[0].toLowerCase().slice(0, 24)}` : upd.message ? 'message' : 'other';
    const p = c.env.DB.prepare('UPDATE tg_updates SET kind = ?, ms = ?, ok = ?, chat_ref = ?, user_id = ?, org_id = ?, bot_key_id = ?, outcome = ? WHERE update_id = ?')
      .bind(info?.what ?? kind, Date.now() - t0, ok, info?.chatRef ?? null, info?.userId ?? null, info?.orgId ?? null, info?.botKeyId ?? null, info?.outcome ?? 'error', upd.update_id)
      .run().then(async () => { if (info?.botKeyId) await c.env.DB.prepare('UPDATE bot_keys SET last_used_at = ? WHERE id = ?').bind(new Date().toISOString(), info.botKeyId).run(); })
      .catch(() => undefined);
    try { c.executionCtx.waitUntil(p); } catch { await p; }
  }
  if (info?.chatRef) {
    const work = processReportJobs(c.env, { chatRef: info.chatRef }).catch(() => undefined);
    try { c.executionCtx.waitUntil(work); } catch { await work; }
  }
  return c.json({ ok: true });
});

r.use('/telegram/link-code', requireSession);
r.use('/telegram/chats', requireSession);
r.use('/telegram/chats/*', requireSession);

r.post('/telegram/link-code', async (c) => {
  requireDataKey(c.env);
  const user = c.get('user');
  const recent = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM telegram_link_codes WHERE kind = 'USER' AND user_id = ? AND created_at > ?`)
    .bind(user.id, new Date(Date.now() - 3600_000).toISOString()).first<{ n: number }>();
  if ((recent?.n ?? 0) >= 10) throw new HttpError(429, 'rate_limited', 'Too many link codes; try again later');
  const { code, expires_at } = await issueLinkCode(c.env.DB, { kind: 'USER', userId: user.id, createdBy: user.id });
  return c.json({ telegram: { ...linkInstructions(c.env, code), expires_at, configured: !!(await botToken(c.env)) } }, 201);
});

r.get('/telegram/chats', async (c) => {
  const rs = await c.env.DB.prepare(
    `SELECT t.chat_ref, t.chat_type, t.active_org_id, o.name AS active_org_name, t.locale, t.linked_via, t.created_at, t.last_seen_at
       FROM telegram_chats t LEFT JOIN organizations o ON o.id = t.active_org_id WHERE t.user_id = ? ORDER BY t.created_at`,
  ).bind(c.get('user').id).all<{ chat_ref: string }>();
  return c.json({ items: rs.results.map((x) => ({ ...x, chat_ref: x.chat_ref.slice(0, 16) })) });
});

r.delete('/telegram/chats/:ref', async (c) => {
  const user = c.get('user');
  const ref = c.req.param('ref');
  if (!/^[0-9a-f]{16}$/.test(ref)) throw notFound();
  const row = await c.env.DB.prepare('SELECT chat_ref FROM telegram_chats WHERE user_id = ? AND substr(chat_ref, 1, 16) = ?').bind(user.id, ref).first<{ chat_ref: string }>();
  if (!row) throw notFound();
  const { orgs } = await unbindChat(c.env.DB, row.chat_ref);
  const all = new Set([...orgs, ...(await c.env.DB.prepare('SELECT org_id FROM memberships WHERE user_id = ?').bind(user.id).all<{ org_id: string }>()).results.map((x) => x.org_id)]);
  if (all.size) {
    await c.env.DB.batch([...all].map((o) => auditStmt(c.env.DB, { orgId: o, actor: `user:${user.id}`, actorLabel: user.name, action: 'integration.telegram_unlinked' as AuditAction,
      objectType: 'telegram_chat', objectId: ref, meta: {} })));
  }
  return c.body(null, 204);
});

export default r;
