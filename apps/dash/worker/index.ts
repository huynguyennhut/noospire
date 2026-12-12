// Noospire Dash Worker entry. Routing seam — each routes/*.ts file is owned by one agent.
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv, Env } from './lib/types';
import { HttpError } from './lib/errors';
import { requireOrg, requireSession, requireSourceToken } from './lib/auth';
import auth from './routes/auth';
import orgs from './routes/orgs';
import members from './routes/members';
import projects from './routes/projects';
import assets from './routes/assets';
import findings from './routes/findings';
import exceptions from './routes/exceptions';
import audit from './routes/audit';
import sources from './routes/sources';
import imports from './routes/imports';
import ingest from './routes/ingest';
import overview from './routes/overview';
import reports from './routes/reports';
import { runScheduled } from './routes/jobs';
// Additive (assets, round 3): ownership proofs, discovery, scope queue.
import ownership from './routes/ownership';
import discovery from './routes/discovery';
import scope from './routes/scope';
// Additive (orchestrator, round 3): scans/profiles/engines + runner API.
import scans from './routes/scans';
import runnerApi from './routes/runner-api';
// Additive (intel, S4): security intelligence, remediation tasks, posture index.
import intel from './routes/intel';
import tasks from './routes/tasks';
import posture from './routes/posture';
// Additive (monitoring/notifications, S5): monitors, notification center + channels, Telegram webhook.
import monitors from './routes/monitors';
import { automationRoutes, batchRoutes } from './routes/automation'; // 0015
import notifications from './routes/notifications';
import integrations from './routes/integrations';
import ai from './routes/ai'; // AI (S6)
import pentest from './routes/pentest'; // pentest checklist (0027)

const app = new Hono<AppEnv>();

app.use('/api/*', secureHeaders({ crossOriginResourcePolicy: 'same-origin' }));
app.use('/api/*', async (c, next) => { await next(); c.header('Cache-Control', 'no-store'); });

app.get('/api/health', (c) => c.json({ ok: true, env: c.env.APP_ENV }));

// Public auth endpoints (login/logout/me/invite accept) — routes/auth.ts applies requireSession where needed.
app.route('/api/auth', auth);

// Ingestion API for CI/CD and customer tools: source token, no cookie, no CSRF.
app.use('/api/ingest/v1/*', async (c, next) => (c.req.path.endsWith('/schema') ? next() : requireSourceToken(c, next)));
app.route('/api/ingest/v1', ingest);

// Self-hosted runners: runner token (nrn_…), no cookie, no CSRF (routes/runner-api.ts authenticates).
app.route('/api/runner/v1', runnerApi as unknown as Hono<AppEnv>);

// S5: public integration webhooks (Telegram secret-token header; routes/integrations.ts authenticates).
app.route('/api/integrations', integrations);

// Org list/create (session only).
app.use('/api/orgs', requireSession);
app.route('/api/orgs', orgs);

// Everything tenant-scoped: session + membership-resolved org context.
app.use('/api/orgs/:orgId/*', requireSession, requireOrg);
app.route('/api/orgs/:orgId/members', members);
app.route('/api/orgs/:orgId/projects', projects);
app.route('/api/orgs/:orgId/assets', assets);
app.route('/api/orgs/:orgId/findings', findings);
app.route('/api/orgs/:orgId/exceptions', exceptions);
app.route('/api/orgs/:orgId/audit', audit);
app.route('/api/orgs/:orgId/sources', sources);
app.route('/api/orgs/:orgId/imports', imports);
app.route('/api/orgs/:orgId/overview', overview);
app.route('/api/orgs/:orgId/reports', reports);
app.route('/api/orgs/:orgId/ownership', ownership);
app.route('/api/orgs/:orgId/discovery', discovery);
app.route('/api/orgs/:orgId/scope', scope);
app.route('/api/orgs/:orgId/monitors', monitors); // S5
app.route('/api/orgs/:orgId/automation', automationRoutes); // 0015
app.route('/api/orgs/:orgId/scan-batches', batchRoutes); // 0015
app.route('/api/orgs/:orgId/notifications', notifications); // S5
app.route('/api/orgs/:orgId/ai', ai); // AI (S6)
app.route('/api/orgs/:orgId/intel', intel);
app.route('/api/orgs/:orgId/tasks', tasks);
app.route('/api/orgs/:orgId/posture', posture);
app.route('/api/orgs/:orgId/pentest', pentest); // 0027
app.route('/api/orgs/:orgId', scans); // /scan-profiles, /engines, /scans/*, /finding-evidence/:id

app.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'Not found' } }, 404));

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as 400);
  }
  console.error('unhandled', err instanceof Error ? err.message : String(err));
  return c.json({ error: { code: 'internal', message: 'Internal error' } }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(env, new Date(event.scheduledTime), event.cron).then((r) => console.log('cron', JSON.stringify(r))));
  },
} satisfies ExportedHandler<Env>;

export { app };
