// OWNER: monitoring/notifications (S5). Mounted at /api/orgs/:orgId/monitors.
//   GET  /            (scan.read)       monitors in the member's projects, with last/next run
//   POST /            (monitor.manage)  create a SCAN monitor (same ownership/scope gates as a manual scan)
//   PATCH /:id        (monitor.manage)  schedule / profile / enabled / consent
//   DELETE /:id       (monitor.manage)
//   GET  /trend       (finding.read)    open findings by severity per day + scan runs per day
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx, OrgContext } from '../lib/types';
import { HttpError, notFound, parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm, requireProject } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { CONSENT_TEXT_VERSION, hostOf, type ProfileRow } from '../lib/orchestrator';
import { nextRunAt, trend, type MonitorRow } from '../lib/monitors';
import { notifyAudit, TIMEZONES } from '../lib/notify';
import { id as newId, now, parseJson } from '../lib/util';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });

const Consent = z.object({ accepted: z.literal(true), text_version: z.string().max(40) }).strict();
const Create = z.object({
  asset_id: z.string().min(1).max(64),
  profile_id: z.string().min(1).max(32).default('QUICK'),
  cadence: z.enum(['DAILY', 'WEEKLY']).default('DAILY'),
  hour: z.number().int().min(0).max(23).default(2),
  weekday: z.number().int().min(0).max(6).nullish(),
  timezone: z.enum(TIMEZONES as [string, ...string[]]).default('Asia/Ho_Chi_Minh'),
  enabled: z.boolean().default(true),
  consent: Consent.nullish(),
}).strict();
const Patch = z.object({
  profile_id: z.string().min(1).max(32).optional(),
  cadence: z.enum(['DAILY', 'WEEKLY']).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  weekday: z.number().int().min(0).max(6).nullish(),
  timezone: z.enum(TIMEZONES as [string, ...string[]]).optional(),
  enabled: z.boolean().optional(),
  consent: Consent.nullish(),
}).strict();

interface AssetLite { id: string; project_id: string; name: string; type: string; identifier: string; archived_at: string | null; verification_status: string; scope_status: string }

/** The same eligibility gates createRun applies (ownership, scope, target, profile, consent), checked up front. */
async function checkScanEligible(c: Ctx, org: OrgContext, assetId: string, profileId: string, consent: { text_version: string } | null | undefined) {
  const db = c.env.DB;
  const asset = await db.prepare('SELECT id, project_id, name, type, identifier, archived_at, verification_status, scope_status FROM assets WHERE id = ? AND org_id = ?')
    .bind(assetId, org.orgId).first<AssetLite>();
  if (!asset || asset.archived_at) throw notFound();
  requireProject(org, asset.project_id);
  if (asset.verification_status !== 'VERIFIED' && asset.verification_status !== 'INHERITED') {
    throw new HttpError(409, 'ownership_required', 'Asset ownership must be verified before monitoring', { verification_status: asset.verification_status });
  }
  if (asset.scope_status !== 'IN_SCOPE') throw new HttpError(409, 'scope_required', 'Asset is not approved as in scope', { scope_status: asset.scope_status });
  if (!hostOf(asset)) throw new HttpError(422, 'invalid_target', 'This asset type or identifier cannot be assessed by network engines');
  const profile = await db.prepare('SELECT * FROM scan_profiles WHERE id = ?').bind(profileId).first<ProfileRow>();
  if (!profile) throw new HttpError(422, 'validation', 'Unknown scan profile', [{ path: ['profile_id'], message: 'unknown profile' }]);
  if (profile.max_tier === 'L2') throw new HttpError(422, 'tier_unavailable', 'L2 testing is not available');
  const needsConsent = profile.max_tier !== 'L0' || profile.requires_consent === 1;
  if (needsConsent) {
    requirePerm(org, 'scan.run');
    if (consent?.text_version !== CONSENT_TEXT_VERSION) {
      throw new HttpError(422, 'consent_required', 'Scheduled active testing needs a standing consent', { text_version: CONSENT_TEXT_VERSION });
    }
  }
  return { asset, needsConsent };
}

function view(m: MonitorRow & { asset_name?: string | null; asset_identifier?: string | null; asset_type?: string | null; run_status?: string | null; created_by_name?: string | null }) {
  const consent = parseJson<{ text_version?: string; accepted_at?: string } | null>(m.consent, null);
  return {
    id: m.id, kind: m.kind, asset_id: m.asset_id, asset_name: m.asset_name ?? null, asset_identifier: m.asset_identifier ?? null, asset_type: m.asset_type ?? null,
    project_id: m.project_id, profile_id: m.profile_id, cadence: m.cadence, hour: m.hour, weekday: m.weekday, timezone: m.timezone, enabled: m.enabled === 1,
    consent: consent ? { text_version: consent.text_version ?? null, accepted_at: consent.accepted_at ?? null, current: consent.text_version === CONSENT_TEXT_VERSION } : null,
    next_run_at: m.enabled === 1 ? m.next_run_at : null, last_run_at: m.last_run_at, last_run_id: m.last_run_id,
    last_status: m.run_status ?? m.last_status, last_error: m.last_error, consecutive_failures: m.consecutive_failures,
    created_by_name: m.created_by_name ?? null, created_at: m.created_at, updated_at: m.updated_at,
  };
}

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.read');
  const pf = projectFilter(org, 'm.project_id');
  const assetId = c.req.query('asset_id');
  const rs = await c.env.DB.prepare(
    `SELECT m.*, a.name AS asset_name, a.identifier AS asset_identifier, a.type AS asset_type, sr.status AS run_status, u.name AS created_by_name
       FROM monitors m JOIN assets a ON a.id = m.asset_id AND a.org_id = m.org_id
       LEFT JOIN scan_runs sr ON sr.id = m.last_run_id AND sr.org_id = m.org_id
       LEFT JOIN users u ON u.id = m.created_by
      WHERE m.org_id = ? AND ${pf.sql} ${assetId ? 'AND m.asset_id = ?' : ''} AND a.archived_at IS NULL
      ORDER BY m.kind, a.name LIMIT 500`,
  ).bind(org.orgId, ...pf.binds, ...(assetId ? [assetId] : [])).all<MonitorRow & { asset_name: string; asset_identifier: string; asset_type: string; run_status: string | null; created_by_name: string | null }>();
  return c.json({ items: rs.results.map(view), consent_text_version: CONSENT_TEXT_VERSION, timezones: TIMEZONES });
});

r.post('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'monitor.manage');
  const b = parseWith(Create, await readJsonBody(c.req, 16 * 1024));
  const db = c.env.DB;
  const { asset, needsConsent } = await checkScanEligible(c, org, b.asset_id, b.profile_id, b.consent);
  // A monitor per asset; the number of enabled scan monitors cannot exceed the plan's daily scan quota.
  const cnt = await db.prepare(`SELECT COUNT(*) AS n FROM monitors WHERE org_id = ? AND kind = 'SCAN' AND enabled = 1`).bind(org.orgId).first<{ n: number }>();
  if (b.enabled && (cnt?.n ?? 0) >= org.limits.max_scans_per_day) {
    throw new HttpError(422, 'quota_monitors', `At most ${org.limits.max_scans_per_day} scheduled scans (daily scan quota)`, { limit: org.limits.max_scans_per_day, used: cnt?.n });
  }
  const t = now();
  const id = newId('mon');
  const weekday = b.cadence === 'WEEKLY' ? (b.weekday ?? 1) : null;
  const consent = needsConsent ? JSON.stringify({ accepted_by: c.get('user').id, accepted_at: t, text_version: CONSENT_TEXT_VERSION }) : null;
  const next = b.enabled ? nextRunAt({ id, cadence: b.cadence, hour: b.hour, weekday, timezone: b.timezone }, new Date()) : null;
  try {
    await db.batch([
      db.prepare(`INSERT INTO monitors (id, org_id, project_id, asset_id, kind, profile_id, cadence, hour, weekday, timezone, enabled, consent, next_run_at, created_by, created_at, updated_at)
                  VALUES (?,?,?,?, 'SCAN', ?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, org.orgId, asset.project_id, asset.id, b.profile_id, b.cadence, b.hour, weekday, b.timezone, b.enabled ? 1 : 0, consent, next, c.get('user').id, t, t),
      auditStmt(db, { orgId: org.orgId, ...who(c), action: notifyAudit('monitor.create'), objectType: 'monitor', objectId: id,
        meta: { asset_id: asset.id, profile_id: b.profile_id, cadence: b.cadence, hour: b.hour, weekday, timezone: b.timezone, enabled: b.enabled, consent_version: needsConsent ? CONSENT_TEXT_VERSION : null } }),
    ]);
  } catch (e) {
    if (/UNIQUE/i.test(String(e))) throw new HttpError(409, 'conflict', 'This asset already has a monitor; edit it instead');
    throw e;
  }
  const row = await db.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first<MonitorRow>();
  return c.json({ monitor: view({ ...row!, asset_name: asset.name, asset_identifier: asset.identifier, asset_type: asset.type }) }, 201);
});

async function loadMonitor(c: Ctx, id: string): Promise<MonitorRow> {
  const org = c.get('org');
  const m = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ? AND org_id = ?').bind(id, org.orgId).first<MonitorRow>();
  if (!m) throw notFound();
  requireProject(org, m.project_id);
  return m;
}

r.patch('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'monitor.manage');
  const b = parseWith(Patch, await readJsonBody(c.req, 16 * 1024));
  const m = await loadMonitor(c, c.req.param('id'));
  const db = c.env.DB;
  const next = {
    profile_id: m.kind === 'SCAN' ? (b.profile_id ?? m.profile_id) : m.profile_id,
    cadence: b.cadence ?? m.cadence, hour: b.hour ?? m.hour, timezone: b.timezone ?? m.timezone,
    enabled: b.enabled ?? m.enabled === 1,
    weekday: null as number | null,
  };
  next.weekday = next.cadence === 'WEEKLY' ? (b.weekday ?? m.weekday ?? 1) : null;
  let consent = m.consent;
  if (m.kind === 'SCAN' && next.enabled) {
    // Re-enabling or changing the profile re-checks the gates (a stale or missing consent blocks L1 again).
    const stored = parseJson<{ text_version?: string } | null>(m.consent, null);
    const offered = b.consent ?? (stored?.text_version ? { text_version: stored.text_version } : null);
    const { needsConsent } = await checkScanEligible(c, org, m.asset_id, next.profile_id, offered);
    consent = needsConsent ? (b.consent ? JSON.stringify({ accepted_by: c.get('user').id, accepted_at: now(), text_version: CONSENT_TEXT_VERSION }) : m.consent) : null;
    if (m.enabled !== 1) {
      const cnt = await db.prepare(`SELECT COUNT(*) AS n FROM monitors WHERE org_id = ? AND kind = 'SCAN' AND enabled = 1`).bind(org.orgId).first<{ n: number }>();
      if ((cnt?.n ?? 0) >= org.limits.max_scans_per_day) throw new HttpError(422, 'quota_monitors', 'Scheduled scan limit reached', { limit: org.limits.max_scans_per_day });
    }
  }
  const t = now();
  const nextRun = next.enabled ? nextRunAt({ id: m.id, cadence: next.cadence, hour: next.hour, weekday: next.weekday, timezone: next.timezone }, new Date()) : null;
  await db.batch([
    db.prepare(`UPDATE monitors SET profile_id = ?, cadence = ?, hour = ?, weekday = ?, timezone = ?, enabled = ?, consent = ?, next_run_at = ?,
                       consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures END, updated_at = ? WHERE id = ? AND org_id = ?`)
      .bind(next.profile_id, next.cadence, next.hour, next.weekday, next.timezone, next.enabled ? 1 : 0, consent, nextRun, next.enabled ? 1 : 0, t, m.id, org.orgId),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: notifyAudit('monitor.update'), objectType: 'monitor', objectId: m.id,
      meta: { kind: m.kind, ...next, consent_recorded: !!b.consent } }),
  ]);
  const row = await db.prepare('SELECT * FROM monitors WHERE id = ?').bind(m.id).first<MonitorRow>();
  return c.json({ monitor: view(row!) });
});

r.delete('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'monitor.manage');
  const m = await loadMonitor(c, c.req.param('id'));
  const db = c.env.DB;
  if (m.kind === 'CT_DISCOVERY') throw new HttpError(409, 'conflict', 'Discovery monitors are managed automatically; disable it instead');
  await db.batch([
    db.prepare('DELETE FROM monitors WHERE id = ? AND org_id = ?').bind(m.id, org.orgId),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: notifyAudit('monitor.delete'), objectType: 'monitor', objectId: m.id, meta: { asset_id: m.asset_id, kind: m.kind } }),
  ]);
  return c.body(null, 204);
});

r.get('/trend', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'finding.read');
  const tzq = c.req.query('tz') ?? 'Asia/Ho_Chi_Minh';
  const tz = TIMEZONES.includes(tzq) ? tzq : 'Asia/Ho_Chi_Minh';
  const assetId = c.req.query('asset_id') || null;
  const days = Number(c.req.query('days') || 30) || 30;
  return c.json(await trend(c.env.DB, org.orgId, { days, tz, assetId, project: projectFilter(org, 'project_id') }));
});

export default r;
