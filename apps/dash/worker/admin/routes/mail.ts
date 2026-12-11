// OWNER: identity. Dev mail outbox for platform admins (PLATFORM_API.md § S1): SUPERADMIN only;
// one-time tokens in links are masked.
// 0017: POST /:id/resend (SUPERADMIN) re-attempts a QUEUED/FAILED row with the current provider; GET /stats.
import { Hono } from 'hono';
import { pageParams } from '../../lib/util';
import { maskTokens, redeliverMail } from '../../lib/mailer';
import { notFound } from '../../lib/errors';
import { effectiveEnv } from '../../lib/platform-settings';
import { platformAudit, requireSuperadmin, type AdminEnv } from '../lib';

const r = new Hono<AdminEnv>();
const STATUSES = new Set(['QUEUED', 'SENT', 'FAILED', 'SUPPRESSED']);

r.get('/', async (c) => {
  requireSuperadmin(c);
  const { page, size, offset } = pageParams((k) => c.req.query(k));
  const where: string[] = [];
  const b: unknown[] = [];
  const status = c.req.query('status');
  if (status && STATUSES.has(status)) { where.push('status = ?'); b.push(status); }
  const template = c.req.query('template');
  if (template && /^[a-z_]{1,40}$/.test(template)) { where.push('template = ?'); b.push(template); }
  const q = c.req.query('q')?.trim();
  if (q) { where.push('(to_email LIKE ? OR subject LIKE ?)'); b.push(`%${q.slice(0, 100)}%`, `%${q.slice(0, 100)}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM mail_outbox ${w}`).bind(...b).first<{ n: number }>();
  const { results } = await c.env.DB.prepare(
    `SELECT id, to_email, template, subject, body_text, status, provider_message_id, error, created_at, sent_at FROM mail_outbox ${w}
      ORDER BY created_at DESC LIMIT ? OFFSET ?`,
  ).bind(...b, size, offset).all<Record<string, string | null>>();
  const items = results.map((m) => ({ ...m, subject: maskTokens(m.subject ?? ''), body_text: maskTokens(m.body_text ?? ''), error: m.error ? maskTokens(m.error) : null }));
  return c.json({ items, page, size, total: total?.n ?? 0, provider: ((await effectiveEnv(c.env)).MAIL_PROVIDER || 'outbox').toLowerCase() });
});

r.get('/stats', async (c) => {
  requireSuperadmin(c);
  const { results } = await c.env.DB.prepare(`SELECT status, COUNT(*) AS n FROM mail_outbox WHERE created_at > datetime('now','-30 days') GROUP BY status`).all<{ status: string; n: number }>();
  const by = await c.env.DB.prepare(`SELECT template, COUNT(*) AS n FROM mail_outbox WHERE created_at > datetime('now','-30 days') GROUP BY template ORDER BY n DESC`).all();
  return c.json({ by_status: Object.fromEntries(results.map((x) => [x.status, x.n])), by_template: by.results });
});

r.post('/:id/resend', async (c) => {
  requireSuperadmin(c);
  const id = c.req.param('id');
  const st = await redeliverMail(c.env, id);
  if (!st) throw notFound();
  await platformAudit(c.env.DB, { admin: c.get('admin'), action: 'platform.mail_resend', objectType: 'mail', objectId: id, meta: { status: st } });
  const row = await c.env.DB.prepare('SELECT status, error FROM mail_outbox WHERE id = ?').bind(id).first<{ status: string; error: string | null }>();
  return c.json({ id, status: row?.status ?? st, error: row?.error ? maskTokens(row.error) : null });
});

export default r;
