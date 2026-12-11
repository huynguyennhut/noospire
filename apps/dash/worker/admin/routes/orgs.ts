// OWNER: admin-api agent (docs/WORKPLAN2.md). Tenant organizations (docs/ADMIN_API.md § Organizations).
// Data minimization: metadata + counts only. Never select finding evidence/recommendation/description,
// report files (r2_key), token secrets, invite tokens or password hashes.
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, notFound, parseWith, readJsonBody } from '../../lib/errors';
import { DEFAULT_LIMITS, OPEN_STATUSES, type OrgLimits, type OrgStatus } from '../../lib/types';
import { now, pageParams, parseJson } from '../../lib/util';
import { platformAuditStmt, requireStepUp, requireSuperadmin, type AdminEnv, type AdminUser, type PlatformAction } from '../lib';
import { auditStmt } from '../../lib/audit';
import { assertPublicHostname } from '../../lib/net';
import { ATTESTATION_MAX_DAYS, HOSTFUL_TYPES, assetHostname, recomputeOrgStmts, runStmts } from '../../lib/ownership';
import { addDays, id as newId, randomToken } from '../../lib/util';

const r = new Hono<AdminEnv>();
const OPEN_IN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');
const STATUSES: OrgStatus[] = ['PENDING', 'ACTIVE', 'SUSPENDED', 'REJECTED'];
const PLANS = ['FREE', 'STANDARD', 'ENTERPRISE'] as const;

/* ---------------- List ---------------- */
r.get('/', async (c) => {
  const db = c.env.DB;
  const q = (k: string) => c.req.query(k);
  const { page, size, offset } = pageParams(q);
  const where: string[] = [];
  const binds: unknown[] = [];
  const status = q('status')?.toUpperCase();
  if (status) {
    if (!STATUSES.includes(status as OrgStatus)) throw new HttpError(422, 'validation', 'Invalid status');
    where.push('o.status = ?'); binds.push(status);
  }
  const plan = q('plan')?.toUpperCase();
  if (plan) { where.push('o.plan = ?'); binds.push(plan); }
  const search = q('q')?.trim().slice(0, 100);
  if (search) { where.push('(o.name LIKE ? OR o.slug LIKE ?)'); binds.push(`%${search}%`, `%${search}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const [total, rows] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM organizations o ${w}`).bind(...binds),
    db.prepare(`SELECT o.id, o.name, o.slug, o.industry, o.status, o.plan, o.is_demo, o.created_at, o.reviewed_at,
        (SELECT COUNT(*) FROM memberships m WHERE m.org_id = o.id) AS members,
        (SELECT COUNT(*) FROM projects p WHERE p.org_id = o.id AND p.archived_at IS NULL) AS projects,
        (SELECT COUNT(*) FROM assets a WHERE a.org_id = o.id AND a.archived_at IS NULL) AS assets,
        (SELECT COUNT(*) FROM findings f WHERE f.org_id = o.id AND f.status IN (${OPEN_IN})) AS open_findings,
        (SELECT MAX(i.received_at) FROM imports i WHERE i.org_id = o.id) AS last_import_at,
        (SELECT COUNT(*) FROM sources s WHERE s.org_id = o.id AND s.archived_at IS NULL AND s.health = 'ERROR') AS sources_error
      FROM organizations o ${w} ORDER BY o.created_at DESC LIMIT ? OFFSET ?`).bind(...binds, size, offset),
  ]);
  const items = (rows.results as Record<string, unknown>[]).map((o) => ({ ...o, is_demo: !!o.is_demo }));
  return c.json({ items, page, size, total: (total.results[0] as { n: number }).n });
});

/* ---------------- Detail ---------------- */
r.get('/:id', async (c) => {
  const db = c.env.DB;
  const orgId = c.req.param('id');
  const org = await db.prepare(
    `SELECT o.id, o.name, o.slug, o.industry, o.status, o.status_reason, o.plan, o.limits, o.profile, o.is_demo,
            o.retention_days, o.created_at, o.reviewed_at, o.reviewed_by, u.name AS reviewer_name
       FROM organizations o LEFT JOIN users u ON u.id = o.reviewed_by WHERE o.id = ?`,
  ).bind(orgId).first<Record<string, unknown> & { limits: string; profile: string; reviewed_by: string | null; reviewer_name: string | null }>();
  if (!org) throw notFound();
  const dayStart = `${now().slice(0, 10)}T00:00:00.000Z`;
  const d7 = new Date(Date.now() - 7 * 86_400_000).toISOString();

  const [members, projects, usage, sources, imports, auditTail, platform] = await db.batch([
    db.prepare(`SELECT m.user_id, u.name, u.email, m.role, m.created_at, u.disabled_at
                  FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY m.created_at`).bind(orgId),
    db.prepare(`SELECT p.id, p.name, p.key, (SELECT COUNT(*) FROM assets a WHERE a.project_id = p.id AND a.archived_at IS NULL) AS assets
                  FROM projects p WHERE p.org_id = ? AND p.archived_at IS NULL ORDER BY p.created_at`).bind(orgId),
    db.prepare(`SELECT
        (SELECT COUNT(*) FROM assets WHERE org_id = ?1 AND archived_at IS NULL) AS assets,
        (SELECT COUNT(*) FROM memberships WHERE org_id = ?1) AS members,
        (SELECT COUNT(*) FROM projects WHERE org_id = ?1 AND archived_at IS NULL) AS projects,
        (SELECT COUNT(*) FROM reports WHERE org_id = ?1 AND created_at >= ?2) AS reports_today,
        (SELECT COUNT(*) FROM imports WHERE org_id = ?1 AND received_at > ?3) AS imports_7d`).bind(orgId, dayStart, d7),
    db.prepare(`SELECT id, name, kind, health, last_success_at, last_error_at, expected_interval_hours
                  FROM sources WHERE org_id = ? AND archived_at IS NULL ORDER BY name`).bind(orgId),
    db.prepare(`SELECT i.id, s.name AS source, i.status, i.count_new, i.count_updated, i.received_at
                  FROM imports i JOIN sources s ON s.id = i.source_id WHERE i.org_id = ? ORDER BY i.received_at DESC LIMIT 20`).bind(orgId),
    db.prepare(`SELECT action, actor_label, at, object_type, object_id FROM audit_log WHERE org_id = ? ORDER BY at DESC LIMIT 30`).bind(orgId),
    db.prepare(`SELECT id, admin_label, action, object_type, object_id, meta, at FROM platform_audit WHERE org_id = ? ORDER BY at DESC LIMIT 50`).bind(orgId),
  ]);

  const { limits, profile, reviewed_by, reviewer_name, ...rest } = org;
  return c.json({
    ...rest,
    is_demo: !!org.is_demo,
    profile: parseJson(profile, {}),
    limits: { ...DEFAULT_LIMITS, ...parseJson<Partial<OrgLimits>>(limits, {}) },
    reviewed_by: reviewed_by ? { id: reviewed_by, name: reviewer_name } : null,
    members: (members.results as Record<string, unknown>[]).map(({ disabled_at, ...m }) => ({ ...m, disabled: !!disabled_at })),
    projects: projects.results,
    usage: usage.results[0],
    sources: sources.results,
    recent_imports: imports.results,
    audit_tail: auditTail.results,
    platform_audit: (platform.results as { meta: string }[]).map((p) => ({ ...p, meta: parseJson(p.meta, {}) })),
  });
});

/* ---------------- Lifecycle transitions ---------------- */
const NoteBody = z.object({ note: z.string().trim().max(1000).optional() }).strict();
const ReasonBody = z.object({ reason: z.string().trim().min(5).max(1000) }).strict();

type Transition = { from: OrgStatus[]; to: OrgStatus; action: PlatformAction; needsReason: boolean };
const TRANSITIONS: Record<string, Transition> = {
  approve: { from: ['PENDING', 'REJECTED'], to: 'ACTIVE', action: 'org.approve', needsReason: false },
  reject: { from: ['PENDING'], to: 'REJECTED', action: 'org.reject', needsReason: true },
  suspend: { from: ['ACTIVE'], to: 'SUSPENDED', action: 'org.suspend', needsReason: true },
  reactivate: { from: ['SUSPENDED'], to: 'ACTIVE', action: 'org.reactivate', needsReason: false },
};

for (const [name, tr] of Object.entries(TRANSITIONS)) {
  r.post(`/:id/${name}`, async (c) => {
    requireSuperadmin(c); requireStepUp(c); // identity: step-up seam
    const admin = c.get('admin');
    const raw = await readJsonBody(c.req, 8 * 1024);
    const text = tr.needsReason ? parseWith(ReasonBody, raw).reason : (parseWith(NoteBody, raw).note || null);
    const orgId = c.req.param('id');
    const db = c.env.DB;
    const cur = await db.prepare('SELECT status FROM organizations WHERE id = ?').bind(orgId).first<{ status: OrgStatus }>();
    if (!cur) throw notFound();
    if (!tr.from.includes(cur.status)) {
      throw new HttpError(409, 'invalid_transition', `Cannot ${name} an organization in status ${cur.status}`, { from: cur.status, allowed_from: tr.from });
    }
    const t = now();
    const inList = tr.from.map(() => '?').join(',');
    const [upd] = await db.batch([
      db.prepare(`UPDATE organizations SET status = ?, status_reason = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status IN (${inList})`)
        .bind(tr.to, text, admin.id, t, orgId, ...tr.from),
      platformAuditStmt(db, { admin, action: tr.action, orgId, objectType: 'org', objectId: orgId,
        meta: { from: cur.status, to: tr.to, reason: text } }, true),
    ]);
    if (!upd.meta.changes) throw new HttpError(409, 'invalid_transition', 'Organization status changed concurrently');
    return c.json({ id: orgId, status: tr.to, status_reason: text, reviewed_by: { id: admin.id, name: admin.name }, reviewed_at: t });
  });
}

/* ---------------- Plan + limits ---------------- */
const posInt = (max: number) => z.number().int().positive().max(max);
const LimitsSchema = z.object({
  max_assets: posInt(100_000),
  max_members: posInt(10_000),
  max_projects: posInt(10_000),
  max_import_mb: posInt(50),
  max_reports_per_day: posInt(10_000),
  max_scans_per_day: posInt(1_000),
  ai_tokens_per_month: posInt(100_000_000), // AI (S6)
}).partial().strict();
const PlanBody = z.object({
  plan: z.enum(PLANS),
  limits: LimitsSchema.optional(),
  reason: z.string().trim().max(1000).optional(),
}).strict();

r.patch('/:id/plan', async (c) => {
  requireSuperadmin(c); requireStepUp(c); // identity: step-up seam
  const admin = c.get('admin');
  const body = parseWith(PlanBody, await readJsonBody(c.req, 8 * 1024));
  const orgId = c.req.param('id');
  const db = c.env.DB;
  const cur = await db.prepare('SELECT plan, limits FROM organizations WHERE id = ?').bind(orgId).first<{ plan: string; limits: string }>();
  if (!cur) throw notFound();
  const stored = parseJson<Partial<OrgLimits>>(cur.limits, {});
  const nextStored = { ...stored, ...(body.limits ?? {}) };
  const reason = body.reason || null;
  const stmts = [
    db.prepare('UPDATE organizations SET plan = ?, limits = ? WHERE id = ?').bind(body.plan, JSON.stringify(nextStored), orgId),
    platformAuditStmt(db, { admin, action: 'org.plan_set', orgId, objectType: 'org', objectId: orgId,
      meta: { from: cur.plan, to: body.plan, reason } }),
  ];
  if (body.limits && Object.keys(body.limits).length) {
    stmts.push(platformAuditStmt(db, { admin, action: 'org.limits_set', orgId, objectType: 'org', objectId: orgId,
      meta: { before: stored, after: nextStored, reason } }));
  }
  await db.batch(stmts);
  return c.json({ id: orgId, plan: body.plan, limits: { ...DEFAULT_LIMITS, ...nextStored } });
});

/* ---------------- Unmasked evidence ----------------
   Lets the organization's owners and administrators export reports with passwords, tokens and cookies readable, and lets
   scans keep them (encrypted). Off by default; turning it off also blocks downloads of reports made this way. */
const UnmaskBody = z.object({ enabled: z.boolean(), reason: z.string().trim().max(1000).optional() }).strict();
r.patch('/:id/evidence-unmasked', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const admin = c.get('admin');
  const body = parseWith(UnmaskBody, await readJsonBody(c.req, 4 * 1024));
  const orgId = c.req.param('id');
  const db = c.env.DB;
  const upd = await db.prepare(`UPDATE organizations SET limits = json_set(COALESCE(NULLIF(limits, ''), '{}'), '$.evidence_unmasked', json(?)) WHERE id = ?`)
    .bind(body.enabled ? 'true' : 'false', orgId).run();
  if (!upd.meta.changes) throw notFound();
  const meta = { evidence_unmasked: body.enabled, reason: body.reason || null };
  await db.batch([
    platformAuditStmt(db, { admin, action: 'org.limits_set', orgId, objectType: 'org', objectId: orgId, meta }),
    auditStmt(db, { orgId, actor: `platform:${admin.id}`, actorLabel: 'NoosPire platform admin', action: 'org.update', objectType: 'org', objectId: orgId, meta }),
  ]);
  return c.json({ id: orgId, evidence_unmasked: body.enabled });
});

/* ---------------- Ownership attestation (written authorization) ----------------
   For an org whose owner authorized assessment in writing/meeting but cannot publish a DNS/HTTP proof.
   SUPERADMIN + step-up; reference + reason required; audited in the platform AND the tenant audit log;
   expires (≤ 365 d). A DOMAIN attestation covers the domain and its subdomains, like a DNS TXT proof.
   Discovered hosts still need tenant scope approval; this never widens scope by itself. */
const Attest = z.object({
  asset_id: z.string().min(1).max(64),
  reference: z.string().trim().min(3).max(300),
  reason: z.string().trim().min(5).max(1000),
  valid_days: z.number().int().min(1).max(ATTESTATION_MAX_DAYS).default(180),
}).strict();

r.get('/:id/ownership', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT v.id, v.asset_id, v.hostname, v.method, v.status, v.verified_at, v.expires_at, v.attestation_ref, v.attested_by, v.created_at,
            a.type AS asset_type, a.identifier AS asset_identifier
       FROM ownership_verifications v JOIN assets a ON a.id = v.asset_id AND a.org_id = v.org_id
      WHERE v.org_id = ? ORDER BY v.created_at DESC LIMIT 200`).bind(c.req.param('id')).all();
  return c.json({ items: results });
});

/** Records an ADMIN_ATTESTATION for one asset (shared by the direct endpoint and manual-request approval, 0017). */
export async function attestAsset(db: D1Database, admin: AdminUser, orgId: string, body: { asset_id: string; reference: string; reason: string; valid_days: number }) {  const org = await db.prepare('SELECT id, status FROM organizations WHERE id = ?').bind(orgId).first<{ id: string; status: string }>();
  if (!org) throw notFound();
  if (org.status !== 'ACTIVE') throw new HttpError(409, 'org_not_active', 'Only ACTIVE organizations can receive an attestation');
  const a = await db.prepare('SELECT id, type, identifier, archived_at FROM assets WHERE id = ? AND org_id = ?').bind(body.asset_id, orgId)
    .first<{ id: string; type: string; identifier: string; archived_at: string | null }>();
  if (!a || a.archived_at) throw notFound();
  if (!HOSTFUL_TYPES.has(a.type)) throw new HttpError(422, 'unsupported_asset_type', 'Attest a DOMAIN, SUBDOMAIN, WEB or API asset');
  let host: string;
  try { host = assertPublicHostname(assetHostname(a.type, a.identifier) ?? ''); }
  catch { throw new HttpError(422, 'unverifiable_host', 'The asset identifier is not a public hostname'); }
  const t = now();
  const vid = newId('own');
  const expires = addDays(t, body.valid_days);
  await db.batch([
    db.prepare(`UPDATE ownership_verifications SET status = 'REVOKED', last_error = 'superseded_by_attestation'
                 WHERE org_id = ? AND asset_id = ? AND method = 'ADMIN_ATTESTATION' AND status = 'VERIFIED'`).bind(orgId, a.id),
    db.prepare(`INSERT INTO ownership_verifications (id, org_id, asset_id, hostname, method, token, status, attempts, verified_at, created_at,
                  attestation_ref, attestation_reason, attested_by, expires_at)
                VALUES (?,?,?,?, 'ADMIN_ATTESTATION', ?, 'VERIFIED', 0, ?, ?, ?, ?, ?, ?)`)
      .bind(vid, orgId, a.id, host, randomToken(16), t, t, body.reference, body.reason, admin.id, expires),
    platformAuditStmt(db, { admin, action: 'org.ownership_attest', objectType: 'org', objectId: orgId,
      meta: { ownership_id: vid, asset_id: a.id, hostname: host, reference: body.reference, reason: body.reason, expires_at: expires } }),
    auditStmt(db, { orgId, actor: `platform:${admin.id}`, actorLabel: 'NoosPire platform admin', action: 'ownership.verified', objectType: 'asset', objectId: a.id,
      meta: { ownership_id: vid, hostname: host, method: 'ADMIN_ATTESTATION', reference: body.reference, expires_at: expires } }),
  ]);
  const { stmts, changed } = await recomputeOrgStmts(db, orgId);
  await runStmts(db, stmts);
  return { id: vid, hostname: host, method: 'ADMIN_ATTESTATION' as const, status: 'VERIFIED' as const, expires_at: expires,
    covers: a.type === 'DOMAIN' ? 'DOMAIN_AND_SUBDOMAINS' : 'EXACT_HOST', assets_changed: changed.length };
}

r.post('/:id/ownership-attestations', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const body = parseWith(Attest, await readJsonBody(c.req));
  return c.json(await attestAsset(c.env.DB, c.get('admin'), c.req.param('id'), body), 201);
});

r.post('/:id/ownership-attestations/:vid/revoke', async (c) => {
  requireSuperadmin(c); requireStepUp(c);
  const admin = c.get('admin');
  const db = c.env.DB;
  const orgId = c.req.param('id');
  const v = await db.prepare(`SELECT id, asset_id, hostname, status FROM ownership_verifications WHERE id = ? AND org_id = ? AND method = 'ADMIN_ATTESTATION'`)
    .bind(c.req.param('vid'), orgId).first<{ id: string; asset_id: string; hostname: string; status: string }>();
  if (!v) throw notFound();
  if (v.status !== 'VERIFIED') throw new HttpError(409, 'not_active', 'Attestation is not active');
  await db.batch([
    db.prepare(`UPDATE ownership_verifications SET status = 'REVOKED', last_error = 'revoked_by_admin' WHERE id = ? AND org_id = ?`).bind(v.id, orgId),
    platformAuditStmt(db, { admin, action: 'org.ownership_attest_revoke', objectType: 'org', objectId: orgId, meta: { ownership_id: v.id, hostname: v.hostname } }),
    auditStmt(db, { orgId, actor: `platform:${admin.id}`, actorLabel: 'NoosPire platform admin', action: 'ownership.revoke', objectType: 'ownership', objectId: v.id,
      meta: { hostname: v.hostname, method: 'ADMIN_ATTESTATION' } }),
  ]);
  const { stmts } = await recomputeOrgStmts(db, orgId);
  await runStmts(db, stmts);
  return c.json({ id: v.id, status: 'REVOKED' });
});

export default r;
