// OWNER: assets agent (round 3). Subdomain discovery (mounted at /api/orgs/:orgId/discovery).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx } from '../lib/types';
import { HttpError, conflict, notFound, parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { addHours, id, now } from '../lib/util';
import { MAX_NEW_NAMES, ctNames, resolveMany, type DnsInfo } from '../lib/discovery';
import { recomputeOrg, runStmts } from '../lib/ownership';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });
const RUN_COOLDOWN_MIN = 10;

const Run = z.object({ asset_id: z.string().min(1).max(64) }).strict();

function exposureOf(d: DnsInfo | undefined): string {
  if (!d || !d.addresses.length) return 'UNKNOWN';
  return d.public ? 'INTERNET' : 'INTERNAL';
}

r.post('/run', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'scan.run');
  const body = parseWith(Run, await readJsonBody(c.req));
  const db = c.env.DB;
  const pf = projectFilter(org, 'project_id');
  const d = await db.prepare(`SELECT id, project_id, type, identifier, verification_status, archived_at FROM assets WHERE id = ? AND org_id = ? AND ${pf.sql}`)
    .bind(body.asset_id, org.orgId, ...pf.binds).first<{ id: string; project_id: string; type: string; identifier: string; verification_status: string; archived_at: string | null }>();
  if (!d) throw notFound();
  if (d.type !== 'DOMAIN') throw new HttpError(422, 'domain_required', 'Discovery runs on a DOMAIN asset');
  if (d.archived_at) throw conflict('Asset is archived');
  if (d.verification_status !== 'VERIFIED') throw new HttpError(409, 'ownership_required', 'Verify ownership of the domain (DNS TXT) first');

  const recent = await db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'discovery.run' AND object_id = ? AND at > ?`)
    .bind(org.orgId, d.id, addHours(now(), -RUN_COOLDOWN_MIN / 60)).first<{ n: number }>();
  if ((recent?.n ?? 0) > 0) throw new HttpError(429, 'rate_limited', `Discovery can run once every ${RUN_COOLDOWN_MIN} minutes per domain`);

  const domain = d.identifier;
  let ct;
  try { ct = await ctNames(domain); } catch (e) {
    await auditStmt(db, { orgId: org.orgId, ...who(c), action: 'discovery.run', objectType: 'asset', objectId: d.id, meta: { domain, ok: false } }).run();
    throw new HttpError(502, 'discovery_unavailable', 'Certificate Transparency source is unavailable; try again later');
  }

  const { results: existingRows } = await db.prepare(`SELECT id, identifier, scope_status FROM assets WHERE org_id = ? AND type = 'SUBDOMAIN'`)
    .bind(org.orgId).all<{ id: string; identifier: string; scope_status: string }>();
  const existing = new Map(existingRows.map((x) => [x.identifier.toLowerCase(), x]));
  const fresh = ct.names.filter((n) => !existing.has(n));
  const capped = fresh.length > MAX_NEW_NAMES;
  let toCreate = fresh.slice(0, MAX_NEW_NAMES);
  const active = await db.prepare('SELECT COUNT(*) AS n FROM assets WHERE org_id = ? AND archived_at IS NULL').bind(org.orgId).first<{ n: number }>();
  const room = Math.max(0, org.limits.max_assets - (active?.n ?? 0));
  const skippedQuota = Math.max(0, toCreate.length - room);
  toCreate = toCreate.slice(0, room);

  const dns = await resolveMany(toCreate);
  const t = now();
  const created: { id: string; hostname: string; dns: DnsInfo | null; exposure: string }[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const name of toCreate) {
    const aid = id('ast');
    const info = dns.get(name);
    const exposure = exposureOf(info);
    stmts.push(db.prepare(`INSERT OR IGNORE INTO assets (id, org_id, project_id, name, type, identifier, environment, criticality, exposure, tags, created_at, updated_at,
                             scope_status, parent_asset_id, discovered_by, discovered_at)
                           VALUES (?,?,?,?, 'SUBDOMAIN', ?, 'production', 'MEDIUM', ?, '["discovered"]', ?, ?, 'PENDING_APPROVAL', ?, 'ct_discovery', ?)`)
      .bind(aid, org.orgId, d.project_id, name, name, exposure, t, t, d.id, t));
    created.push({ id: aid, hostname: name, dns: info ?? null, exposure });
  }
  const summary = {
    domain, ct_names: ct.names.length, ct_entries: ct.raw_entries, outside_ignored: ct.outside, invalid_ignored: ct.invalid,
    truncated: ct.truncated, existing: ct.names.length - fresh.length, created: created.length, capped, skipped_quota: skippedQuota,
    dns_resolved: dns.size,
  };
  stmts.push(auditStmt(db, { orgId: org.orgId, ...who(c), action: 'discovery.run', objectType: 'asset', objectId: d.id, meta: { ...summary, ok: true } }));
  await runStmts(db, stmts);
  await recomputeOrg(db, org.orgId);
  return c.json({
    run: summary,
    items: [
      ...created.map((x) => ({ id: x.id, hostname: x.hostname, status: 'NEW', scope_status: 'PENDING_APPROVAL', exposure: x.exposure,
        addresses: x.dns?.addresses ?? [], cname: x.dns?.cname ?? null, resolved: x.dns ? x.dns.resolved : null })),
      ...ct.names.filter((n) => existing.has(n)).slice(0, 500).map((n) => ({ id: existing.get(n)!.id, hostname: n, status: 'EXISTING', scope_status: existing.get(n)!.scope_status })),
    ],
  });
});

export default r;
