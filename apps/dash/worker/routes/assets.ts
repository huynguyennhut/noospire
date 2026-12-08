// OWNER: core agent (round 1), tenant agent (round 2: max_assets quota, CSV imports recorded in import history),
// assets agent (round 3: DOMAIN/SUBDOMAIN/IP_ADDRESS/CERTIFICATE kinds, ownership/scope columns, onboarding, OpenAPI). Asset inventory + CSV import (mounted at /api/orgs/:orgId/assets).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, AssetType, Ctx } from '../lib/types';
import { ASSET_TYPES, OPEN_STATUSES, SEVERITIES } from '../lib/types';
import { HttpError, conflict, notFound, parseWith, readBodyText, readJsonBody } from '../lib/errors';
import { inProject, projectFilter, requirePerm, requireProject } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { id, now, pageParams, parseJson, randomToken, sha256Hex } from '../lib/util';
import { enforceQuota, importMaxBytes } from '../lib/quotas';
import { manualSource } from './imports';
import { criticalityLevels } from '../lib/priority';
import { parseCsv } from '../lib/csv';
import { queryFindings } from './findings';
import { IdentifierError, assetHostname, normalizeIdentifier, recomputeOrg, registrableDomain, revokeStaleProofsStmt } from '../lib/ownership';
import { UnsafeTargetError, assertPublicHostname } from '../lib/net';
import openapi from './openapi';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });
const OPEN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');

const ENVIRONMENTS = ['production', 'staging', 'development', 'other'] as const;
const EXPOSURES = ['INTERNET', 'PARTNER', 'INTERNAL', 'UNKNOWN'] as const;
const CSV_MAX_BYTES = 1024 * 1024;
const CSV_MAX_ROWS = 5000;

async function activeAssets(c: Ctx): Promise<number> {
  const row = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM assets WHERE org_id = ? AND archived_at IS NULL').bind(c.get('org').orgId).first<{ n: number }>();
  return row?.n ?? 0;
}

const Tags = z.array(z.string().trim().min(1).max(40)).max(20);

interface AssetRow {
  id: string; project_id: string; group_id: string | null; name: string; type: string; identifier: string; environment: string;
  owner: string | null; criticality: string; exposure: string; tags: string; created_at: string; updated_at: string; archived_at: string | null;
  verification_status?: string; verified_via?: string | null; scope_status?: string; parent_asset_id?: string | null; discovered_by?: string | null;
  project_name?: string; project_key?: string; group_name?: string | null;
}

const ASSET_COLS = `a.id, a.project_id, a.group_id, a.name, a.type, a.identifier, a.environment, a.owner, a.criticality, a.exposure,
  a.tags, a.created_at, a.updated_at, a.archived_at, a.verification_status, a.verified_via, a.scope_status, a.scope_decided_at,
  a.parent_asset_id, a.discovered_by, a.discovered_at, p.name AS project_name, p.key AS project_key, g.name AS group_name`;
const ASSET_FROM = `FROM assets a JOIN projects p ON p.id = a.project_id AND p.org_id = a.org_id LEFT JOIN asset_groups g ON g.id = a.group_id AND g.org_id = a.org_id`;

const shapeAsset = (a: AssetRow) => ({ ...a, tags: parseJson<string[]>(a.tags, []) });

function checkCriticality(c: Ctx, key: string) {
  if (!criticalityLevels(c.get('org').settings).some((l) => l.key === key)) {
    throw new HttpError(422, 'validation', 'Unknown criticality', [{ path: ['criticality'], message: 'unknown_criticality' }]);
  }
}

async function checkGroup(c: Ctx, groupId: string | null | undefined) {
  if (!groupId) return;
  const g = await c.env.DB.prepare('SELECT 1 FROM asset_groups WHERE id = ? AND org_id = ?').bind(groupId, c.get('org').orgId).first();
  if (!g) throw new HttpError(422, 'validation', 'Unknown group', [{ path: ['group_id'], message: 'unknown_group' }]);
}

async function loadAsset(c: Ctx, assetId: string): Promise<AssetRow> {
  const org = c.get('org');
  const pf = projectFilter(org, 'a.project_id');
  const a = await c.env.DB.prepare(`SELECT ${ASSET_COLS} ${ASSET_FROM} WHERE a.id = ? AND a.org_id = ? AND ${pf.sql}`)
    .bind(assetId, org.orgId, ...pf.binds).first<AssetRow>();
  if (!a) throw notFound();
  return a;
}

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const q = (k: string) => c.req.query(k) || undefined;
  const pf = projectFilter(org, 'a.project_id');
  const where = ['a.org_id = ?', pf.sql];
  const binds: (string | number)[] = [org.orgId, ...pf.binds];
  if (q('archived') !== '1') where.push('a.archived_at IS NULL');
  for (const [param, col] of [['project_id', 'a.project_id'], ['type', 'a.type'], ['environment', 'a.environment'], ['criticality', 'a.criticality'], ['exposure', 'a.exposure'], ['group_id', 'a.group_id'],
    ['verification_status', 'a.verification_status'], ['scope_status', 'a.scope_status'], ['parent_asset_id', 'a.parent_asset_id']] as const) {
    const v = q(param);
    if (v) { where.push(`${col} = ?`); binds.push(v.slice(0, 100)); }
  }
  const tag = q('tag');
  if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(a.tags) WHERE value = ?)'); binds.push(tag.slice(0, 40)); }
  const search = q('q');
  if (search) {
    const l = `%${search.slice(0, 200).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push(`(a.name LIKE ? ESCAPE '\\' OR a.identifier LIKE ? ESCAPE '\\' OR a.owner LIKE ? ESCAPE '\\')`);
    binds.push(l, l, l);
  }
  const { page, size, offset } = pageParams(q);
  const w = where.join(' AND ');
  const [items, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${ASSET_COLS} ${ASSET_FROM} WHERE ${w} ORDER BY a.name, a.id LIMIT ? OFFSET ?`).bind(...binds, size, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM assets a WHERE ${w}`).bind(...binds),
  ]);
  const rows = items.results as unknown as AssetRow[];
  const counts = new Map<string, Record<string, number>>();
  if (rows.length) {
    const ids = rows.map((a) => a.id);
    const { results } = await c.env.DB.prepare(
      `SELECT asset_id, severity, COUNT(*) AS n FROM findings WHERE org_id = ? AND status IN (${OPEN})
         AND asset_id IN (${ids.map(() => '?').join(',')}) GROUP BY asset_id, severity`,
    ).bind(org.orgId, ...ids).all<{ asset_id: string; severity: string; n: number }>();
    for (const x of results) {
      const m = counts.get(x.asset_id) ?? {};
      m[x.severity] = x.n;
      counts.set(x.asset_id, m);
    }
  }
  return c.json({
    items: rows.map((a) => ({
      ...shapeAsset(a),
      open_counts: Object.fromEntries(SEVERITIES.map((s) => [s, counts.get(a.id)?.[s] ?? 0])),
    })),
    page, size, total: (total.results[0] as { n: number }).n,
  });
});

const CreateAsset = z.object({
  project_id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  type: z.enum(ASSET_TYPES as [AssetType, ...AssetType[]]),
  identifier: z.string().trim().min(1).max(500),
  environment: z.enum(ENVIRONMENTS).default('production'),
  owner: z.string().trim().max(100).nullable().optional(),
  criticality: z.string().trim().min(1).max(20).default('MEDIUM'),
  exposure: z.enum(EXPOSURES).default('INTERNAL'),
  tags: Tags.default([]),
  group_id: z.string().max(64).nullable().optional(),
}).strict();

r.post('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.write');
  const body = parseWith(CreateAsset, await readJsonBody(c.req));
  body.identifier = normalizeIdentifier(body.type, body.identifier);
  requireProject(org, body.project_id);
  const db = c.env.DB;
  const p = await db.prepare('SELECT 1 FROM projects WHERE id = ? AND org_id = ? AND archived_at IS NULL').bind(body.project_id, org.orgId).first();
  if (!p) throw notFound();
  checkCriticality(c, body.criticality);
  await checkGroup(c, body.group_id);
  if (await db.prepare('SELECT 1 FROM assets WHERE org_id = ? AND project_id = ? AND identifier = ?').bind(org.orgId, body.project_id, body.identifier).first()) {
    throw conflict('An asset with this identifier already exists in the project');
  }
  enforceQuota('quota_assets', org.limits.max_assets, await activeAssets(c));
  const aid = id('ast');
  const t = now();
  await db.batch([
    db.prepare(`INSERT INTO assets (id, org_id, project_id, group_id, name, type, identifier, environment, owner, criticality, exposure, tags, created_at, updated_at, discovered_by)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'manual')`)
      .bind(aid, org.orgId, body.project_id, body.group_id ?? null, body.name, body.type, body.identifier, body.environment,
        body.owner ?? null, body.criticality, body.exposure, JSON.stringify([...new Set(body.tags)]), t, t),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'asset.create', objectType: 'asset', objectId: aid, meta: { project_id: body.project_id, type: body.type } }),
  ]);
  await recomputeOrg(db, org.orgId); // a new name under a verified domain is INHERITED at once
  return c.json(shapeAsset(await loadAsset(c, aid)), 201);
});

/* ---------- Onboarding (assets agent, round 3): website URL → DOMAIN + WEB assets ---------- */
const Onboard = z.object({ url: z.string().trim().min(3).max(500), project_id: z.string().min(1).max(64).optional() }).strict();

r.post('/onboard', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.write');
  const body = parseWith(Onboard, await readJsonBody(c.req));
  let host: string;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(body.url) ? body.url : `https://${body.url}`);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new UnsafeTargetError('scheme', 'Only http(s) websites');
    if (u.username || u.password) throw new UnsafeTargetError('userinfo', 'No credentials in the URL');
    if (u.port && u.port !== '443' && u.port !== '80') throw new UnsafeTargetError('port', 'Only default ports');
    host = assertPublicHostname(u.hostname);
  } catch (e) {
    throw new HttpError(422, 'validation', 'Invalid website address', [{ path: ['url'], message: e instanceof UnsafeTargetError ? e.code : 'bad_url' }]);
  }
  const domain = registrableDomain(host);
  if (!domain) throw new HttpError(422, 'validation', 'This is a shared hosting suffix, not your domain', [{ path: ['url'], message: 'public_suffix' }]);
  const db = c.env.DB;
  const { results: projects } = await db.prepare('SELECT id FROM projects WHERE org_id = ? AND archived_at IS NULL ORDER BY created_at').bind(org.orgId).all<{ id: string }>();
  const visible = projects.filter((p) => inProject(org, p.id));
  const projectId = body.project_id ?? visible[0]?.id;
  if (!projectId) throw notFound();
  requireProject(org, projectId);
  if (!visible.some((p) => p.id === projectId)) throw notFound();
  const origin = `https://${host}`;
  const pf = projectFilter(org, 'project_id');
  const find = (type: string, idents: string[]) => db.prepare(
    `SELECT id FROM assets WHERE org_id = ? AND type = ? AND identifier IN (${idents.map(() => '?').join(',')}) AND archived_at IS NULL AND ${pf.sql} ORDER BY project_id = ? DESC LIMIT 1`,
  ).bind(org.orgId, type, ...idents, ...pf.binds, projectId).first<{ id: string }>();
  let domainId = (await find('DOMAIN', [domain]))?.id;
  let webId = (await find('WEB', [origin, `${origin}/`, `http://${host}`, `http://${host}/`, host]))?.id;
  const need = (domainId ? 0 : 1) + (webId ? 0 : 1);
  if (need) enforceQuota('quota_assets', org.limits.max_assets, await activeAssets(c), need);
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  const insert = (aid: string, name: string, type: string, identifier: string, parent: string | null) => db.prepare(
    `INSERT INTO assets (id, org_id, project_id, name, type, identifier, environment, criticality, exposure, tags, created_at, updated_at, parent_asset_id, discovered_by)
     VALUES (?,?,?,?,?,?, 'production', 'MEDIUM', 'INTERNET', '[]', ?, ?, ?, 'onboarding')`,
  ).bind(aid, org.orgId, projectId, name, type, identifier, t, t, parent);
  const created: string[] = [];
  if (!domainId) {
    domainId = id('ast');
    if (await db.prepare('SELECT 1 FROM assets WHERE org_id = ? AND project_id = ? AND identifier = ?').bind(org.orgId, projectId, domain).first()) {
      throw conflict(`${domain} already exists in this project with another type`);
    }
    stmts.push(insert(domainId, domain, 'DOMAIN', domain, null));
    created.push(domainId);
  }
  if (!webId) {
    webId = id('ast');
    stmts.push(insert(webId, host, 'WEB', origin, domainId));
    created.push(webId);
  }
  if (stmts.length) {
    stmts.push(auditStmt(db, { orgId: org.orgId, ...who(c), action: 'asset.onboard', objectType: 'asset', objectId: webId, meta: { host, domain, project_id: projectId, created: created.length } }));
    await db.batch(stmts);
    await recomputeOrg(db, org.orgId);
  }
  return c.json({ domain: shapeAsset(await loadAsset(c, domainId)), web: shapeAsset(await loadAsset(c, webId)), created: created.length, host }, created.length ? 201 : 200);
});

/* ---------- CSV import (registered before /:id routes) ---------- */
const CSV_COLUMNS = ['project_key', 'name', 'type', 'identifier', 'environment', 'owner', 'criticality', 'exposure', 'tags'] as const;
const CSV_REQUIRED = ['project_key', 'name', 'type', 'identifier'];

const CsvRow = z.object({
  project_key: z.string().min(1).max(32),
  name: z.string().min(1).max(200),
  type: z.enum(ASSET_TYPES as [AssetType, ...AssetType[]]),
  identifier: z.string().min(1).max(500),
  environment: z.enum(ENVIRONMENTS).optional(),
  owner: z.string().max(100).optional(),
  criticality: z.string().max(20).optional(),
  exposure: z.enum(EXPOSURES).optional(),
  tags: Tags.optional(),
});

r.post('/import', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.write');
  const ct = (c.req.header('content-type') || '').toLowerCase();
  if (ct && !ct.startsWith('text/csv') && !ct.startsWith('text/plain') && !ct.startsWith('application/csv')) {
    throw new HttpError(415, 'unsupported_media_type', 'Expected text/csv');
  }
  const text = await readBodyText(c.req, Math.min(CSV_MAX_BYTES, importMaxBytes(org.limits)));
  const rows = parseCsv(text);
  if (!rows.length) throw new HttpError(422, 'validation', 'Empty CSV', [{ path: ['header'], message: 'empty' }]);
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const missing = CSV_REQUIRED.filter((k) => !header.includes(k));
  if (missing.length) throw new HttpError(422, 'validation', 'Missing CSV columns', missing.map((k) => ({ path: ['header', k], message: 'missing_column' })));
  if (rows.length - 1 > CSV_MAX_ROWS) throw new HttpError(422, 'validation', `At most ${CSV_MAX_ROWS} rows`, [{ path: ['rows'], message: 'too_many_rows' }]);

  const db = c.env.DB;
  const { results: projects } = await db.prepare('SELECT id, key FROM projects WHERE org_id = ? AND archived_at IS NULL').bind(org.orgId).all<{ id: string; key: string }>();
  const projectByKey = new Map(projects.filter((p) => inProject(org, p.id)).map((p) => [p.key, p.id]));
  const pf = projectFilter(org, 'project_id');
  const { results: existingRows } = await db.prepare(
    `SELECT id, project_id, identifier, name, type, environment, owner, criticality, exposure, tags FROM assets WHERE org_id = ? AND ${pf.sql}`,
  ).bind(org.orgId, ...pf.binds).all<AssetRow>();
  const existing = new Map(existingRows.map((a) => [`${a.project_id}\u0000${a.identifier}`, a]));
  const levels = new Set(criticalityLevels(org.settings).map((l) => l.key));

  const errors: { row: number; message: string }[] = [];
  const stmts: D1PreparedStatement[] = [];
  const touched = new Set<string>();
  let created = 0;
  let updated = 0;
  const t = now();
  for (let i = 1; i < rows.length; i++) {
    const rowNo = i + 1; // spreadsheet row number (header = 1)
    const raw: Record<string, string> = {};
    header.forEach((h, j) => { if ((CSV_COLUMNS as readonly string[]).includes(h)) raw[h] = (rows[i][j] ?? '').trim(); });
    const input = {
      project_key: raw.project_key?.toLowerCase(),
      name: raw.name,
      type: raw.type?.toUpperCase(),
      identifier: raw.identifier,
      environment: raw.environment ? raw.environment.toLowerCase() : undefined,
      owner: raw.owner || undefined,
      criticality: raw.criticality ? raw.criticality.toUpperCase() : undefined,
      exposure: raw.exposure ? raw.exposure.toUpperCase() : undefined,
      tags: raw.tags ? raw.tags.split(';').map((s) => s.trim()).filter(Boolean) : undefined,
    };
    const parsed = CsvRow.safeParse(input);
    if (!parsed.success) {
      errors.push({ row: rowNo, message: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ').slice(0, 300) });
      continue;
    }
    const v = parsed.data;
    try { v.identifier = normalizeIdentifier(v.type, v.identifier); } catch (e) {
      errors.push({ row: rowNo, message: `identifier: ${e instanceof IdentifierError ? (e.details as { message: string }[])[0].message : 'invalid'}` });
      continue;
    }
    const projectId = projectByKey.get(v.project_key);
    if (!projectId) { errors.push({ row: rowNo, message: 'project_key: unknown project' }); continue; }
    if (v.criticality && !levels.has(v.criticality)) { errors.push({ row: rowNo, message: 'criticality: unknown level' }); continue; }
    const k = `${projectId}\u0000${v.identifier}`;
    const cur = existing.get(k);
    const tags = v.tags ? JSON.stringify([...new Set(v.tags)]) : undefined;
    if (cur) {
      const next = {
        name: v.name, type: v.type, environment: v.environment ?? cur.environment, owner: v.owner ?? cur.owner,
        criticality: v.criticality ?? cur.criticality, exposure: v.exposure ?? cur.exposure, tags: tags ?? cur.tags,
      };
      stmts.push(db.prepare(`UPDATE assets SET name = ?, type = ?, environment = ?, owner = ?, criticality = ?, exposure = ?, tags = ?, updated_at = ?
                              WHERE id = ? AND org_id = ?`)
        .bind(next.name, next.type, next.environment, next.owner, next.criticality, next.exposure, next.tags, t, cur.id, org.orgId));
      if (next.type !== cur.type) stmts.push(revokeStaleProofsStmt(db, org.orgId, cur.id, assetHostname(next.type, cur.identifier)));
      existing.set(k, { ...cur, ...next });
      touched.add(cur.id);
      updated++;
    } else {
      const aid = id('ast');
      const row = {
        id: aid, project_id: projectId, identifier: v.identifier, name: v.name, type: v.type, environment: v.environment ?? 'production',
        owner: v.owner ?? null, criticality: v.criticality ?? 'MEDIUM', exposure: v.exposure ?? 'INTERNAL', tags: tags ?? '[]',
      };
      stmts.push(db.prepare(`INSERT INTO assets (id, org_id, project_id, name, type, identifier, environment, owner, criticality, exposure, tags, created_at, updated_at, discovered_by)
                              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'csv')`)
        .bind(aid, org.orgId, projectId, row.name, row.type, row.identifier, row.environment, row.owner, row.criticality, row.exposure, row.tags, t, t));
      existing.set(k, row as AssetRow);
      touched.add(aid);
      created++;
    }
  }
  // Quota is all-or-nothing for the file: nothing is written when the new rows would exceed max_assets.
  if (created > 0) enforceQuota('quota_assets', org.limits.max_assets, await activeAssets(c), created);
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  if (stmts.length) await recomputeOrg(db, org.orgId);

  // Record the CSV in import history under the org's MANUAL source (no body stored — only its digest).
  const src = await manualSource(c);
  const importId = id('imp');
  const done = now();
  const bytes = new TextEncoder().encode(text).byteLength;
  const failed = created + updated === 0 && errors.length > 0;
  const errSummary = errors.length ? `${errors.length} row(s) rejected; first: row ${errors[0].row}: ${errors[0].message}`.slice(0, 500) : null;
  const importStmts: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO imports (id, org_id, source_id, idempotency_key, format, status, asset_ids, count_new, count_updated, count_unchanged, count_skipped,
                  error, bytes, actor, received_at, finished_at, body_sha256) VALUES (?,?,?,?, 'CSV_ASSETS', ?,?,?,?,0,?,?,?,?,?,?,?)`)
      .bind(importId, org.orgId, src.id, `csv:${randomToken(24)}`, failed ? 'FAILED' : 'SUCCEEDED', JSON.stringify([...touched]),
        created, updated, errors.length, errSummary, bytes, who(c).actor, t, done, await sha256Hex(text)),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'asset.import_csv', objectType: 'import', objectId: importId, meta: { created, updated, errors: errors.length, bytes } }),
  ];
  if (!failed) {
    importStmts.push(db.prepare(`UPDATE sources SET last_success_at = ?, health = 'OK' WHERE id = ? AND org_id = ?`).bind(done, src.id, org.orgId));
  }
  await db.batch(importStmts);
  return c.json({ created, updated, errors, import_id: importId });
});

r.get('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const a = await loadAsset(c, c.req.param('id'));
  const db = c.env.DB;
  const open = await queryFindings(c, { where: [`f.asset_id = ?`, `f.status IN (${OPEN})`], binds: [a.id], sort: 'priority', limit: 50, offset: 0 });
  const [imports, exceptions] = await db.batch([
    db.prepare(
      `SELECT i.id, i.source_id, s.name AS source_name, i.format, i.status, i.count_new, i.count_updated, i.count_unchanged,
              i.count_skipped, i.error, i.received_at, i.finished_at
         FROM imports i LEFT JOIN sources s ON s.id = i.source_id AND s.org_id = i.org_id
        WHERE i.org_id = ? AND EXISTS (SELECT 1 FROM json_each(i.asset_ids) WHERE value = ?)
        ORDER BY i.received_at DESC LIMIT 20`,
    ).bind(org.orgId, a.id),
    db.prepare(
      `SELECT e.id, e.scope_type, e.scope_value, e.reason, e.expires_at, e.status, e.approver_user_id, u.name AS approver_name, e.created_at
         FROM exceptions e LEFT JOIN users u ON u.id = e.approver_user_id
        WHERE e.org_id = ? AND e.asset_id = ? AND e.status = 'ACTIVE' ORDER BY e.expires_at`,
    ).bind(org.orgId, a.id),
  ]);
  // Ownership context (assets agent, round 3): the proof this asset relies on, its parent, discovered children.
  const [via, parent, kids] = await db.batch([
    db.prepare(`SELECT v.id, v.asset_id, v.hostname, v.method, v.status, v.verified_at, v.last_checked_at, v.recheck_due_at, x.name AS asset_name, x.type AS asset_type
                  FROM ownership_verifications v LEFT JOIN assets x ON x.id = v.asset_id AND x.org_id = v.org_id WHERE v.id = ? AND v.org_id = ?`).bind(a.verified_via ?? '', org.orgId),
    db.prepare('SELECT id, name, type, identifier, verification_status FROM assets WHERE id = ? AND org_id = ?').bind(a.parent_asset_id ?? '', org.orgId),
    db.prepare(`SELECT scope_status, COUNT(*) AS n FROM assets WHERE org_id = ? AND parent_asset_id = ? AND archived_at IS NULL GROUP BY scope_status`).bind(org.orgId, a.id),
  ]);
  const children = Object.fromEntries((kids.results as { scope_status: string; n: number }[]).map((x) => [x.scope_status, x.n]));
  return c.json({ ...shapeAsset(a), open_findings: open.items, open_findings_total: open.total, imports: imports.results, exceptions: exceptions.results,
    hostname: assetHostname(a.type, a.identifier), ownership_via: via.results[0] ?? null, parent: parent.results[0] ?? null, children });
});

const PatchAsset = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  type: z.enum(ASSET_TYPES as [AssetType, ...AssetType[]]).optional(),
  identifier: z.string().trim().min(1).max(500).optional(),
  environment: z.enum(ENVIRONMENTS).optional(),
  owner: z.string().trim().max(100).nullable().optional(),
  criticality: z.string().trim().min(1).max(20).optional(),
  exposure: z.enum(EXPOSURES).optional(),
  tags: Tags.optional(),
  group_id: z.string().max(64).nullable().optional(),
}).strict();

r.patch('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.write');
  const a = await loadAsset(c, c.req.param('id'));
  const body = parseWith(PatchAsset, await readJsonBody(c.req));
  if (body.type || body.identifier) body.identifier = normalizeIdentifier(body.type ?? a.type, body.identifier ?? a.identifier);
  if (body.criticality) checkCriticality(c, body.criticality);
  await checkGroup(c, body.group_id);
  const db = c.env.DB;
  if (body.identifier && body.identifier !== a.identifier) {
    if (await db.prepare('SELECT 1 FROM assets WHERE org_id = ? AND project_id = ? AND identifier = ? AND id <> ?').bind(org.orgId, a.project_id, body.identifier, a.id).first()) {
      throw conflict('An asset with this identifier already exists in the project');
    }
  }
  const next = {
    name: body.name ?? a.name, type: body.type ?? a.type, identifier: body.identifier ?? a.identifier,
    environment: body.environment ?? a.environment, owner: body.owner !== undefined ? body.owner : a.owner,
    criticality: body.criticality ?? a.criticality, exposure: body.exposure ?? a.exposure,
    tags: body.tags ? JSON.stringify([...new Set(body.tags)]) : a.tags,
    group_id: body.group_id !== undefined ? body.group_id : a.group_id,
  };
  await db.batch([
    db.prepare(`UPDATE assets SET name = ?, type = ?, identifier = ?, environment = ?, owner = ?, criticality = ?, exposure = ?, tags = ?, group_id = ?, updated_at = ?
                WHERE id = ? AND org_id = ?`)
      .bind(next.name, next.type, next.identifier, next.environment, next.owner, next.criticality, next.exposure, next.tags, next.group_id, now(), a.id, org.orgId),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'asset.update', objectType: 'asset', objectId: a.id, meta: { fields: Object.keys(body) } }),
    // A proof belongs to the host it proved: changing the identifier/type revokes proofs for the old host.
    revokeStaleProofsStmt(db, org.orgId, a.id, assetHostname(next.type, next.identifier)),
  ]);
  await recomputeOrg(db, org.orgId);
  return c.json(shapeAsset(await loadAsset(c, a.id)));
});

r.post('/:id/archive', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.write');
  const a = await loadAsset(c, c.req.param('id'));
  const db = c.env.DB;
  if (!a.archived_at) {
    const t = now();
    await db.batch([
      db.prepare('UPDATE assets SET archived_at = ?, updated_at = ? WHERE id = ? AND org_id = ?').bind(t, t, a.id, org.orgId),
      auditStmt(db, { orgId: org.orgId, ...who(c), action: 'asset.archive', objectType: 'asset', objectId: a.id }),
    ]);
    await recomputeOrg(db, org.orgId); // proofs of an archived asset stop counting for others
  }
  return c.json(shapeAsset(await loadAsset(c, a.id)));
});

// OpenAPI import + endpoint inventory (routes/openapi.ts, assets agent).
r.route('/', openapi);

export default r;
