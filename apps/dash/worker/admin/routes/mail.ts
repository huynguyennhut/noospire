// OWNER: identity. Dev mail outbox for platform admins (PLATFORM_API.md § S1): SUPERADMIN only;
// one-time tokens in links are masked; nothing here can send or resend mail.
import { Hono } from 'hono';
import { pageParams } from '../../lib/util';
import { maskTokens } from '../../lib/mailer';
import { requireSuperadmin, type AdminEnv } from '../lib';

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
  return c.json({ items, page, size, total: total?.n ?? 0, provider: (c.env.MAIL_PROVIDER || 'outbox').toLowerCase() });
});

export default r;
