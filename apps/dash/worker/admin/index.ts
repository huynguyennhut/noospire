// Noospire Admin Worker entry (platform control plane). Routing seam.
import platform from './routes/platform';
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { HttpError } from '../lib/errors';
import { requireAdmin, type AdminEnv } from './lib';
import auth from './routes/auth';
import overview from './routes/overview';
import orgs from './routes/orgs';
import users from './routes/users';
import audit from './routes/audit';
import system from './routes/system';
import mail from './routes/mail';
// Additive (orchestrator, round 3): engine registry, runners, scan jobs.
import engines from './routes/engines';
import runners from './routes/runners';
import jobs from './routes/jobs';
import intel from './routes/intel'; // intel agent (S4): feed status + manual sync
import ai from './routes/ai'; // AI (S6): read-only usage per org
import notifications from './routes/notifications'; // S5: dispatcher health + Telegram binding
import bot from './routes/bot'; // 0014 bot access keys

const app = new Hono<AdminEnv>();

app.use('*', secureHeaders({
  crossOriginResourcePolicy: 'same-origin',
  xFrameOptions: 'DENY',
  referrerPolicy: 'no-referrer',
}));
app.use('/api/*', async (c, next) => { await next(); c.header('Cache-Control', 'no-store'); });

app.get('/api/health', (c) => c.json({ ok: true, plane: 'admin', env: c.env.APP_ENV }));
app.route('/api/auth', auth);                 // login is public; auth.ts guards logout/me itself

app.use('/api/admin/*', requireAdmin);
app.route('/api/admin/overview', overview);
app.route('/api/admin/orgs', orgs);
app.route('/api/admin/users', users);
app.route('/api/admin/audit', audit);
app.route('/api/admin/system', system);
app.route('/api/admin/mail-outbox', mail);
app.route('/api/admin/engines', engines);
app.route('/api/admin/runners', runners);
app.route('/api/admin/ai', ai); // AI (S6)
app.route('/api/admin/notifications', notifications); // S5
app.route('/api/admin/bot', bot); // 0014
app.route('/api/admin/platform', platform); // 0017
app.route('/api/admin/jobs', jobs);
app.route('/api/admin/intel', intel);   // identity: dev mail outbox (SUPERADMIN)

app.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'Not found' } }, 404));

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as 400);
  console.error('admin unhandled', err instanceof Error ? err.message : String(err));
  return c.json({ error: { code: 'internal', message: 'Internal error' } }, 500);
});

export default { fetch: app.fetch } satisfies ExportedHandler<import('../lib/types').Env>;
export { app };
