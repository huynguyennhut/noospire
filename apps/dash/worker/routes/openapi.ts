// OWNER: assets agent (round 3). OpenAPI import + endpoint inventory, mounted inside the assets
// router: POST /api/orgs/:orgId/assets/:id/openapi · GET /api/orgs/:orgId/assets/:id/endpoints.
import { Hono } from 'hono';
import type { AppEnv, Ctx } from '../lib/types';
import { HttpError, notFound, readBodyText } from '../lib/errors';
import { projectFilter, requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { id, now, pageParams, parseJson } from '../lib/util';
import { OpenApiError, YamlError, extractEndpoints, parseSpec } from '../lib/openapi';
import { runStmts } from '../lib/ownership';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });
const MAX_BYTES = 2 * 1024 * 1024;
const OK_TYPES = ['application/json', 'application/yaml', 'application/x-yaml', 'text/yaml', 'text/x-yaml', 'application/vnd.oai.openapi', 'application/vnd.oai.openapi+json', 'text/plain'];

async function apiAsset(c: Ctx, assetId: string) {
  const org = c.get('org');
  const pf = projectFilter(org, 'project_id');
  const a = await c.env.DB.prepare(`SELECT id, type, archived_at FROM assets WHERE id = ? AND org_id = ? AND ${pf.sql}`)
    .bind(assetId, org.orgId, ...pf.binds).first<{ id: string; type: string; archived_at: string | null }>();
  if (!a) throw notFound();
  return a;
}

r.post('/:id/openapi', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.write');
  const a = await apiAsset(c, c.req.param('id'));
  if (a.type !== 'API') throw new HttpError(422, 'api_asset_required', 'OpenAPI documents can be attached to API assets only');
  const ct = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ct && !OK_TYPES.includes(ct)) throw new HttpError(415, 'unsupported_media_type', 'Send the OpenAPI document as JSON or YAML');
  const text = await readBodyText(c.req, MAX_BYTES);
  if (!text.trim()) throw new HttpError(422, 'openapi_invalid', 'Empty document');
  let spec;
  try {
    spec = extractEndpoints(parseSpec(text));
  } catch (e) {
    if (e instanceof YamlError) {
      if (e.unsupported) throw new HttpError(415, 'unsupported_yaml_feature', `${e.message}. Convert the document to JSON and upload again.`);
      throw new HttpError(422, 'openapi_invalid', `YAML: ${e.message}`.slice(0, 300));
    }
    if (e instanceof OpenApiError) throw new HttpError(422, e.code, e.message);
    throw e;
  }
  const db = c.env.DB;
  const { results: existingRows } = await db.prepare(
    'SELECT id, method, path, operation_id, summary, auth_schemes, deprecated FROM api_endpoints WHERE org_id = ? AND asset_id = ?',
  ).bind(org.orgId, a.id).all<{ id: string; method: string; path: string; operation_id: string | null; summary: string | null; auth_schemes: string; deprecated: number }>();
  const existing = new Map(existingRows.map((x) => [`${x.method} ${x.path}`, x]));
  const t = now();
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const seen = new Set<string>();
  const stmts: D1PreparedStatement[] = [];
  for (const ep of spec.endpoints) {
    const k = `${ep.method} ${ep.path}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const auth = JSON.stringify(ep.auth_schemes);
    const cur = existing.get(k);
    if (!cur) {
      created++;
      stmts.push(db.prepare(`INSERT INTO api_endpoints (id, org_id, asset_id, method, path, operation_id, summary, auth_schemes, deprecated, source, created_at, updated_at)
                             VALUES (?,?,?,?,?,?,?,?,?, 'OPENAPI', ?, ?)`)
        .bind(id('ep'), org.orgId, a.id, ep.method, ep.path, ep.operation_id, ep.summary, auth, ep.deprecated ? 1 : 0, t, t));
    } else if (cur.operation_id !== ep.operation_id || cur.summary !== ep.summary || cur.auth_schemes !== auth || !!cur.deprecated !== ep.deprecated) {
      updated++;
      stmts.push(db.prepare(`UPDATE api_endpoints SET operation_id = ?, summary = ?, auth_schemes = ?, deprecated = ?, updated_at = ? WHERE id = ? AND org_id = ?`)
        .bind(ep.operation_id, ep.summary, auth, ep.deprecated ? 1 : 0, t, cur.id, org.orgId));
    } else unchanged++;
  }
  const result = { created, updated, unchanged, total: seen.size, openapi: spec.version, title: spec.title, skipped_refs: spec.skipped_refs, truncated: spec.truncated };
  stmts.push(auditStmt(db, { orgId: org.orgId, ...who(c), action: 'asset.openapi_import', objectType: 'asset', objectId: a.id,
    meta: { ...result, bytes: new TextEncoder().encode(text).byteLength } }));
  await runStmts(db, stmts);
  return c.json(result);
});

r.get('/:id/endpoints', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const a = await apiAsset(c, c.req.param('id'));
  const { page, size, offset } = pageParams((k) => c.req.query(k), 100);
  const [items, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT id, method, path, operation_id, summary, auth_schemes, deprecated, source, created_at, updated_at FROM api_endpoints
                       WHERE org_id = ? AND asset_id = ? ORDER BY path, method LIMIT ? OFFSET ?`).bind(org.orgId, a.id, size, offset),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM api_endpoints WHERE org_id = ? AND asset_id = ?').bind(org.orgId, a.id),
  ]);
  return c.json({
    items: (items.results as { auth_schemes: string; deprecated: number }[]).map((x) => ({ ...x, auth_schemes: parseJson<string[]>(x.auth_schemes, []), deprecated: !!x.deprecated })),
    page, size, total: (total.results[0] as { n: number }).n,
  });
});

export default r;
