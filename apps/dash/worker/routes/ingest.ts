// OWNER: ingest agent. Token-authenticated ingestion API for CI/CD (mounted at /api/ingest/v1).
// requireSourceToken runs before every route except /schema (see worker/index.ts).
import { Hono } from 'hono';
import type { AppEnv, Ctx } from '../lib/types';
import { HttpError } from '../lib/errors';
import { fromDocItem, idempotencyKeyOf, ingest, parseJsonBody, readLimitedBody, resolveAsset } from '../lib/ingest-core';
import { parseSarif } from '../lib/sarif';
import { FINDINGS_JSON_SCHEMA, FindingsDocSchema } from '../lib/schema';
import { outcomeBody, tooMany } from './imports';

const r = new Hono<AppEnv>();

r.get('/schema', (c) => {
  c.header('Content-Type', 'application/schema+json; charset=utf-8');
  return c.body(JSON.stringify(FINDINGS_JSON_SCHEMA, null, 2));
});

async function tokenSource(c: Ctx) {
  const ta = c.get('tokenActor');
  // The token's org and projects bound everything; the source must still be live.
  const s = await c.env.DB.prepare('SELECT id, project_id, archived_at FROM sources WHERE id = ? AND org_id = ?')
    .bind(ta.sourceId, ta.orgId).first<{ id: string; project_id: string | null; archived_at: string | null }>();
  if (!s || s.archived_at) throw new HttpError(401, 'unauthenticated', 'Invalid or revoked token');
  const allowed = s.project_id ? ta.projectIds.filter((p) => p === s.project_id) : ta.projectIds;
  return { ta, allowed };
}

r.post('/sarif', async (c) => {
  const { ta, allowed } = await tokenSource(c);
  const assetRef = c.req.query('asset');
  if (!assetRef) throw new HttpError(422, 'validation', 'asset query parameter is required');
  const key = idempotencyKeyOf(c)!;
  const target = await resolveAsset(c.env.DB, ta.orgId, assetRef, allowed, c.req.query('project') || null);
  const body = await readLimitedBody(c);
  const out = await ingest({
    db: c.env.DB, orgId: ta.orgId, sourceId: ta.sourceId, actor: `token:${ta.prefix}`, actorLabel: `token ${ta.prefix}`, format: 'SARIF',
    idempotencyKey: key, bodySha256: body.sha256, bytes: body.bytes,
    prepare: () => {
      const parsed = parseSarif(parseJsonBody(body.text));
      return { ...target, findings: parsed.findings, skipped: parsed.skipped };
    },
  });
  return c.json(outcomeBody(out), out.replayed ? 200 : 202);
});

r.post('/findings', async (c) => {
  const { ta, allowed } = await tokenSource(c);
  const key = idempotencyKeyOf(c)!;
  const body = await readLimitedBody(c);
  const out = await ingest({
    db: c.env.DB, orgId: ta.orgId, sourceId: ta.sourceId, actor: `token:${ta.prefix}`, actorLabel: `token ${ta.prefix}`, format: 'JSON',
    idempotencyKey: key, bodySha256: body.sha256, bytes: body.bytes,
    prepare: async () => {
      const raw = parseJsonBody(body.text);
      tooMany(raw);
      const doc = FindingsDocSchema.parse(raw);
      const target = await resolveAsset(c.env.DB, ta.orgId, doc.asset, allowed, doc.project);
      return { ...target, findings: doc.findings.map(fromDocItem) };
    },
  });
  return c.json(outcomeBody(out), out.replayed ? 200 : 202);
});

export default r;
