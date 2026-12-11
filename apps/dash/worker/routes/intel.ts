// OWNER: intel agent (S4). Mounted at /api/orgs/:orgId/intel.
//   GET /technologies[?asset_id]   observed technology inventory (asset.read, project-scoped)
//   GET /matches[?asset_id]        this org's advisory matches (intel.read, project-scoped)
//   GET /news[?days]               "Tin bảo mật mới / Security news": relevant KEV + general KEV (marked not matched)
//   GET /advisories/:id            one global advisory + this org's matches for it
// intel_advisories are global; everything per-org is filtered by org_id + the member's projects.
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types';
import { notFound } from '../lib/errors';
import { projectFilter, requirePerm } from '../lib/rbac';
import { advisoryView, securityNews, type AdvisoryRow } from '../lib/intel-match';
import { catalogByKey } from '../lib/techinv';

const r = new Hono<AppEnv>();
const perm = (a: string) => a as Parameters<typeof requirePerm>[1];

r.get('/technologies', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const pf = projectFilter(org, 't.project_id');
  const assetId = c.req.query('asset_id');
  const rows = (await c.env.DB.prepare(
    `SELECT t.id, t.asset_id, a.name AS asset_name, t.product, t.name, t.version, t.ecosystem, t.package, t.source_engine, t.source_kind, t.evidence,
            t.evidence_ref, t.first_seen_at, t.last_seen_at
       FROM asset_technologies t JOIN assets a ON a.id = t.asset_id AND a.org_id = t.org_id
      WHERE t.org_id = ? AND ${pf.sql} ${assetId ? 'AND t.asset_id = ?' : ''} AND a.archived_at IS NULL
      ORDER BY a.name, t.product, t.source_kind LIMIT 1000`,
  ).bind(org.orgId, ...pf.binds, ...(assetId ? [assetId] : [])).all<Record<string, unknown>>()).results;
  return c.json({ items: rows.map((x) => ({ ...x, known_product: !!catalogByKey(String(x.product)) })) });
});

r.get('/matches', async (c) => {
  const org = c.get('org');
  requirePerm(org, perm('intel.read'));
  const pf = projectFilter(org, 'm.project_id');
  const assetId = c.req.query('asset_id');
  const rows = (await c.env.DB.prepare(
    `SELECT m.id AS match_id, m.asset_id, x.name AS asset_name, m.product, m.observed_version, m.match_type, m.confidence, m.finding_id, m.first_seen_at, m.last_seen_at,
            f.status AS finding_status, a.*
       FROM intel_matches m JOIN intel_advisories a ON a.id = m.advisory_id JOIN assets x ON x.id = m.asset_id AND x.org_id = m.org_id
       LEFT JOIN findings f ON f.id = m.finding_id AND f.org_id = m.org_id
      WHERE m.org_id = ? AND ${pf.sql} ${assetId ? 'AND m.asset_id = ?' : ''}
      ORDER BY CASE m.match_type WHEN 'VERSION' THEN 0 ELSE 1 END, a.kev DESC, COALESCE(a.cvss, 0) DESC, a.id LIMIT 500`,
  ).bind(org.orgId, ...pf.binds, ...(assetId ? [assetId] : [])).all<AdvisoryRow & Record<string, unknown>>()).results;
  return c.json({
    items: rows.map((m) => ({
      match_id: m.match_id, asset_id: m.asset_id, asset_name: m.asset_name, product: m.product, observed_version: m.observed_version,
      match_type: m.match_type, confidence: m.confidence, needs_verification: m.match_type === 'PRODUCT', finding_id: m.finding_id,
      finding_status: m.finding_status, first_seen_at: m.first_seen_at, last_seen_at: m.last_seen_at, advisory: advisoryView(m),
    })),
  });
});

r.get('/news', async (c) => {
  const org = c.get('org');
  requirePerm(org, perm('intel.read'));
  const days = Number(c.req.query('days') ?? 30);
  return c.json(await securityNews(c.env.DB, org, { days: Number.isFinite(days) ? days : 30 }));
});

r.get('/advisories/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, perm('intel.read'));
  const id = c.req.param('id').slice(0, 80);
  const a =await c.env.DB.prepare('SELECT * FROM intel_advisories WHERE id = ? OR id = ?').bind(id, id.toUpperCase()).first<AdvisoryRow>();
  if (!a) throw notFound();
  const pf = projectFilter(org, 'm.project_id');
  const matches = (await c.env.DB.prepare(
    `SELECT m.asset_id, x.name AS asset_name, m.product, m.observed_version, m.match_type, m.confidence, m.finding_id
       FROM intel_matches m JOIN assets x ON x.id = m.asset_id AND x.org_id = m.org_id WHERE m.org_id = ? AND m.advisory_id = ? AND ${pf.sql}`,
  ).bind(org.orgId, a.id, ...pf.binds).all()).results;
  return c.json({ ...advisoryView(a), matches });
});

export default r;
