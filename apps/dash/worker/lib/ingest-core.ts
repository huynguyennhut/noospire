// OWNER: ingest agent. The single ingestion pipeline used by every path:
// session SARIF/JSON upload, manual create and the token API (docs/API.md "Ingestion rules").
import { ZodError } from 'zod';
import type { Ctx, OrgSettings, Severity } from './types';
import { HttpError } from './errors';
import { redact } from './redact';
import { auditStmt } from './audit';
import { addDays, id as newId, now, parseJson, sha256Hex } from './util';
import { activeExceptionFor } from './exceptions-core';
import { SarifError } from './sarif';
import { MAX_FINDINGS_PER_IMPORT } from './schema';
import { importMaxBytes } from './quotas';

export const MAX_BODY_BYTES = 5 * 1024 * 1024;
const BATCH_CHUNK = 50;
export const DEFAULT_DUE_DAYS: Record<Severity, number | null> = { CRITICAL: 7, HIGH: 30, MEDIUM: 90, LOW: 180, INFO: null };

export interface NormalizedFinding {
  /** Tool-stable id (document `id`, SARIF fingerprints). When present it is the fingerprint basis. */
  externalId?: string | null;
  ruleId?: string | null;
  title: string;
  severity: Severity;
  location?: string | null;
  cve?: string | null;
  cvss?: number | null;
  kev?: boolean | null;
  intelSource?: string | null;
  intelUpdatedAt?: string | null;
  evidence?: string | null;
  recommendation?: string | null;
}

export interface Prepared { assetId: string; projectId: string; findings: NormalizedFinding[]; skipped?: number }

export interface IngestInput {
  db: D1Database;
  orgId: string;
  sourceId: string;
  actor: string;                 // 'user:<id>' | 'token:<prefix>'
  actorLabel?: string | null;
  format: 'SARIF' | 'JSON' | 'MANUAL';
  idempotencyKey: string;
  bodySha256: string;
  bytes: number;
  settings?: OrgSettings;        // loaded from the org when omitted
  /** Parses + resolves the target. Throw IngestRejected/SarifError/ZodError/SyntaxError → recorded FAILED + 422/413. */
  prepare: () => Promise<Prepared> | Prepared;
  /** Manual create only: applied to NEW findings (never to findings seen again). */
  manual?: { assigneeUserId?: string | null; dueAt?: string | null };
}

export interface ImportView {
  import_id: string;
  status: 'PROCESSING' | 'SUCCEEDED' | 'FAILED';
  format: string;
  source_id: string;
  asset_ids: string[];
  counts: { new: number; updated: number; unchanged: number; skipped: number };
  error: string | null;
  bytes: number;
  actor: string;
  received_at: string;
  finished_at: string | null;
}

export interface IngestOutcome { replayed: boolean; import: ImportView; findingIds: string[] }

/** A rejection that is recorded as a FAILED import (source health ERROR). */
export class IngestRejected extends Error {
  constructor(public status: 413 | 422, public code: string, message: string, public details?: unknown) { super(message); }
}

export interface ImportRow {
  id: string; org_id: string; source_id: string; idempotency_key: string; format: string; status: ImportView['status'];
  asset_ids: string; count_new: number; count_updated: number; count_unchanged: number; count_skipped: number;
  error: string | null; bytes: number; actor: string; received_at: string; finished_at: string | null; body_sha256: string | null;
}

export function importView(r: ImportRow): ImportView {
  return {
    import_id: r.id, status: r.status, format: r.format, source_id: r.source_id,
    asset_ids: parseJson<string[]>(r.asset_ids, []),
    counts: { new: r.count_new, updated: r.count_updated, unchanged: r.count_unchanged, skipped: r.count_skipped },
    error: r.error, bytes: r.bytes, actor: r.actor, received_at: r.received_at, finished_at: r.finished_at,
  };
}

/* ---------- request helpers ---------- */

/** Default ingestion cap for this request: the org plan's max_import_mb (session or token), never above MAX_BODY_BYTES. */
export function requestImportCap(c: Ctx): number {
  const ta = c.get('tokenActor');
  if (ta?.maxImportBytes) return Math.min(MAX_BODY_BYTES, ta.maxImportBytes);
  const org = c.get('org');
  return org ? importMaxBytes(org.limits) : MAX_BODY_BYTES;
}

/** Reads the body with a hard byte cap (Content-Length and actual length). */
export async function readLimitedBody(c: Ctx, max = requestImportCap(c)): Promise<{ text: string; bytes: number; sha256: string }> {
  const cl = c.req.header('content-length');
  if (cl && Number(cl) > max) throw new HttpError(413, 'too_large', `Body exceeds ${max} bytes`);
  const body = c.req.raw.body;
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (body) {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'too_large', `Body exceeds ${max} bytes`);
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { buf.set(ch, off); off += ch.byteLength; }
  return { text: new TextDecoder().decode(buf), bytes: total, sha256: await sha256Hex(buf.buffer) };
}

export function idempotencyKeyOf(c: Ctx, required = true): string | null {
  const k = (c.req.header('idempotency-key') || '').trim();
  if (!k) {
    if (required) throw new HttpError(400, 'idempotency_key_required', 'Idempotency-Key header is required');
    return null;
  }
  if (k.length > 200 || !/^[\x21-\x7e]+$/.test(k)) throw new HttpError(400, 'bad_request', 'Idempotency-Key must be 1–200 printable ASCII characters');
  return k;
}

/** JSON.parse that maps syntax errors to a recorded 422. */
export function parseJsonBody(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new IngestRejected(422, 'invalid_json', 'Body is not valid JSON'); }
}

/* ---------- normalization ---------- */

export function normalizeLocation(loc: string | null | undefined): string {
  if (!loc) return '';
  let s = loc.trim().replace(/\\/g, '/');
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(s);
  if (m) {
    s = `${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[3].replace(/\/{2,}/g, '/')}`;
  } else {
    s = s.replace(/^file:/i, '').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
  }
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

export async function fingerprintOf(f: NormalizedFinding): Promise<string> {
  if (f.externalId) return sha256Hex(`id:${f.externalId}`);
  const title = f.title.trim().replace(/\s+/g, ' ');
  return sha256Hex(`${f.ruleId ?? ''}|${normalizeLocation(f.location)}|${title}`);
}

export function dueFor(sev: Severity, settings: OrgSettings | undefined, fromIso: string): string | null {
  const configured = settings?.default_due_days?.[sev];
  const days = configured === undefined ? DEFAULT_DUE_DAYS[sev] : configured;
  return typeof days === 'number' && days > 0 ? addDays(fromIso, days) : null;
}

/* ---------- D1 helpers ---------- */

export async function runChunked(db: D1Database, stmts: D1PreparedStatement[], size = BATCH_CHUNK): Promise<void> {
  for (let i = 0; i < stmts.length; i += size) await db.batch(stmts.slice(i, i + size));
}

async function loadImport(db: D1Database, orgId: string, sourceId: string, key: string): Promise<ImportRow | null> {
  return db.prepare('SELECT * FROM imports WHERE org_id = ? AND source_id = ? AND idempotency_key = ?')
    .bind(orgId, sourceId, key).first<ImportRow>();
}

export async function findingIdsForImport(db: D1Database, orgId: string, importId: string): Promise<string[]> {
  const rs = await db.prepare(
    `SELECT finding_id FROM finding_events WHERE org_id = ? AND import_id = ? AND kind IN ('CREATED','SEEN_AGAIN')
      GROUP BY finding_id ORDER BY MIN(at), MIN(rowid)`,
  ).bind(orgId, importId).all<{ finding_id: string }>();
  return rs.results.map((r) => r.finding_id);
}

/** Same key + same hash → original import (replay). Same key + different hash → 409. FAILED replays its 422. */
async function replayOrConflict(db: D1Database, existing: ImportRow, bodySha256: string): Promise<IngestOutcome> {
  if (existing.body_sha256 !== bodySha256) {
    throw new HttpError(409, 'idempotency_conflict', 'Idempotency-Key was already used with a different body', { import_id: existing.id });
  }
  if (existing.status === 'FAILED') {
    throw new HttpError(422, 'import_failed', existing.error || 'Import failed', { import_id: existing.id, replayed: true });
  }
  return { replayed: true, import: importView(existing), findingIds: await findingIdsForImport(db, existing.org_id, existing.id) };
}

function rejectionOf(err: unknown): IngestRejected | null {
  if (err instanceof IngestRejected) return err;
  if (err instanceof SarifError) return new IngestRejected(422, 'invalid_sarif', err.message, err.details);
  if (err instanceof ZodError) {
    return new IngestRejected(422, 'validation', 'Document does not match noospire.findings/v1',
      err.issues.slice(0, 50).map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  if (err instanceof SyntaxError) return new IngestRejected(422, 'invalid_json', 'Body is not valid JSON');
  return null;
}

function errorText(rej: IngestRejected): string {
  let detail = '';
  if (Array.isArray(rej.details)) {
    detail = rej.details.slice(0, 10).map((d) => (typeof d === 'string' ? d : `${(d as { path?: string }).path ?? ''}: ${(d as { message?: string }).message ?? ''}`)).join('; ');
  }
  return redact(`${rej.code}: ${rej.message}${detail ? ` — ${detail}` : ''}`, 1000) ?? rej.code;
}

function failureStmts(inp: IngestInput, importId: string, errText: string, at: string, code: string, insert: boolean): D1PreparedStatement[] {
  const { db } = inp;
  const imp = insert
    ? db.prepare(`INSERT OR IGNORE INTO imports (id, org_id, source_id, idempotency_key, format, status, error, bytes, actor, received_at, finished_at, body_sha256)
                  VALUES (?,?,?,?,?,'FAILED',?,?,?,?,?,?)`)
      .bind(importId, inp.orgId, inp.sourceId, inp.idempotencyKey, inp.format, errText, inp.bytes, inp.actor, at, at, inp.bodySha256)
    : db.prepare(`UPDATE imports SET status = 'FAILED', error = ?, finished_at = ? WHERE id = ? AND org_id = ?`).bind(errText, at, importId, inp.orgId);
  return [
    imp,
    db.prepare(`UPDATE sources SET health = 'ERROR', last_error_at = ?, last_error = ? WHERE id = ? AND org_id = ?`).bind(at, errText, inp.sourceId, inp.orgId),
    auditStmt(db, { orgId: inp.orgId, actor: inp.actor, actorLabel: inp.actorLabel, action: 'import.failed', objectType: 'import', objectId: importId,
      meta: { source_id: inp.sourceId, format: inp.format, code, bytes: inp.bytes } }),
  ];
}

interface ExistingFinding {
  id: string; fingerprint: string; title: string; rule_id: string | null; location: string | null; severity: Severity;
  cve: string | null; cvss: number | null; kev: number; intel_source: string | null; intel_updated_at: string | null;
  evidence: string | null; recommendation: string | null; status: string;
}

/* ---------- the pipeline ---------- */

export async function ingest(inp: IngestInput): Promise<IngestOutcome> {
  const { db, orgId, sourceId } = inp;
  const prior = await loadImport(db, orgId, sourceId, inp.idempotencyKey);
  if (prior) return replayOrConflict(db, prior, inp.bodySha256);

  const importId = newId('imp');
  const received = now();

  // 1. Parse / validate / resolve target. Validation failures are recorded; 404s are not.
  let prep: Prepared;
  try {
    prep = await inp.prepare();
    if (prep.findings.length > MAX_FINDINGS_PER_IMPORT) {
      throw new IngestRejected(413, 'too_many_findings', `At most ${MAX_FINDINGS_PER_IMPORT} findings per import (got ${prep.findings.length})`);
    }
  } catch (err) {
    const rej = rejectionOf(err);
    if (!rej) throw err;
    const text = errorText(rej);
    const [ins, ...rest] = failureStmts(inp, importId, text, received, rej.code, true);
    const res = await db.batch([ins]);
    if (!res[0].meta.changes) {
      const raced = await loadImport(db, orgId, sourceId, inp.idempotencyKey);
      if (raced) return replayOrConflict(db, raced, inp.bodySha256);
    }
    await db.batch(rest);
    throw new HttpError(rej.status, rej.code, rej.message, { import_id: importId, issues: rej.details });
  }

  // 2. Claim the idempotency key (UNIQUE org+source+key); a concurrent twin replays.
  const claim = await db.prepare(
    `INSERT OR IGNORE INTO imports (id, org_id, source_id, idempotency_key, format, status, asset_ids, bytes, actor, received_at, body_sha256)
     VALUES (?,?,?,?,?,'PROCESSING',?,?,?,?,?)`,
  ).bind(importId, orgId, sourceId, inp.idempotencyKey, inp.format, JSON.stringify([prep.assetId]), inp.bytes, inp.actor, received, inp.bodySha256).run();
  if (!claim.meta.changes) {
    const raced = await loadImport(db, orgId, sourceId, inp.idempotencyKey);
    if (raced) return replayOrConflict(db, raced, inp.bodySha256);
    throw new HttpError(409, 'conflict', 'Import could not be created');
  }

  try {
    return await processImport(inp, prep, importId, received);
  } catch (err) {
    console.error('ingest failed', err instanceof Error ? err.message : String(err));
    await db.batch(failureStmts(inp, importId, 'internal: processing error', now(), 'internal', false)).catch(() => undefined);
    throw err;
  }
}

async function processImport(inp: IngestInput, prep: Prepared, importId: string, received: string): Promise<IngestOutcome> {
  const { db, orgId, sourceId, actor } = inp;
  const t = now();
  const settings = inp.settings ?? parseJson<OrgSettings>(
    (await db.prepare('SELECT settings FROM organizations WHERE id = ?').bind(orgId).first<{ settings: string }>())?.settings, {});

  const existingRows = await db.prepare(
    `SELECT id, fingerprint, title, rule_id, location, severity, cve, cvss, kev, intel_source, intel_updated_at, evidence, recommendation, status
       FROM findings WHERE org_id = ? AND source_id = ? AND asset_id = ?`,
  ).bind(orgId, sourceId, prep.assetId).all<ExistingFinding>();
  const existing = new Map(existingRows.results.map((r) => [r.fingerprint, r]));

  const hasActiveException = !!(await db.prepare(
    `SELECT 1 AS x FROM exceptions WHERE org_id = ? AND asset_id = ? AND status = 'ACTIVE' AND expires_at > ? LIMIT 1`,
  ).bind(orgId, prep.assetId, t).first());

  const counts = { new: 0, updated: 0, unchanged: 0, skipped: prep.skipped ?? 0 };
  const stmts: D1PreparedStatement[] = [];
  const seen = new Map<string, string>(); // fingerprint → finding id
  const findingIds: string[] = [];

  const event = (findingId: string, kind: string, from: string | null, to: string | null, note: string | null) =>
    db.prepare(
      `INSERT INTO finding_events (id, org_id, finding_id, actor, kind, from_value, to_value, note, import_id, at)
       SELECT ?, ?, id, ?, ?, ?, ?, ?, ?, ? FROM findings WHERE id = ? AND org_id = ?`,
    ).bind(newId('fev'), orgId, actor, kind, from, to, note, importId, t, findingId, orgId);

  for (const f of prep.findings) {
    const fp = await fingerprintOf(f);
    const dup = seen.get(fp);
    if (dup) { counts.skipped++; findingIds.push(dup); continue; }

    const title = redact(f.title.trim(), 500) ?? '';
    const location = f.location ? redact(f.location.trim(), 2000) : null;
    const evidence = f.evidence ? redact(f.evidence, 8000) : null;
    const recommendation = f.recommendation ? redact(f.recommendation, 8000) : null;
    const ruleId = f.ruleId ? f.ruleId.slice(0, 256) : null;
    const cve = f.cve ? f.cve.toUpperCase() : null;

    const ex = existing.get(fp);
    if (!ex) {
      const fid = newId('fnd');
      seen.set(fp, fid);
      findingIds.push(fid);
      let status = 'NEW';
      let exceptionId: string | null = null;
      if (hasActiveException) {
        const exc = await activeExceptionFor(db, orgId, prep.assetId, { ruleId, location }, t);
        if (exc) { status = 'RISK_ACCEPTED'; exceptionId = exc.id; }
      }
      const due = inp.manual?.dueAt !== undefined && inp.manual.dueAt !== null ? inp.manual.dueAt : dueFor(f.severity, settings, t);
      const assignee = inp.manual?.assigneeUserId ?? null;
      stmts.push(db.prepare(
        `INSERT INTO findings (id, org_id, project_id, asset_id, source_id, fingerprint, title, rule_id, location, severity, cve, cvss, kev,
           intel_source, intel_updated_at, evidence, recommendation, status, assignee_user_id, due_at, first_seen_at, last_seen_at, last_import_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (org_id, source_id, asset_id, fingerprint) DO NOTHING`,
      ).bind(fid, orgId, prep.projectId, prep.assetId, sourceId, fp, title, ruleId, location, f.severity, cve, f.cvss ?? null, f.kev ? 1 : 0,
        f.intelSource ?? null, f.intelUpdatedAt ?? null, evidence, recommendation, status, assignee, due, t, t, importId, t, t));
      stmts.push(event(fid, 'CREATED', null, 'NEW', inp.format));
      if (exceptionId) stmts.push(event(fid, 'EXCEPTION', 'NEW', 'RISK_ACCEPTED', `exception:${exceptionId}`));
      if (assignee) stmts.push(event(fid, 'ASSIGN', null, assignee, null));
      if (inp.format === 'MANUAL') {
        stmts.push(auditStmt(db, { orgId, actor, actorLabel: inp.actorLabel, action: 'finding.create', objectType: 'finding', objectId: fid,
          meta: { asset_id: prep.assetId, severity: f.severity, import_id: importId } }));
      }
      counts.new++;
      continue;
    }

    // Seen again: never touches status, assignee, due_at or history.
    seen.set(fp, ex.id);
    findingIds.push(ex.id);
    const next = {
      title, rule_id: ruleId ?? ex.rule_id, location: location ?? ex.location, severity: f.severity,
      cve: cve ?? ex.cve, cvss: f.cvss ?? ex.cvss, kev: f.kev === undefined || f.kev === null ? ex.kev : f.kev ? 1 : 0,
      intel_source: f.intelSource ?? ex.intel_source, intel_updated_at: f.intelUpdatedAt ?? ex.intel_updated_at,
      evidence: evidence ?? ex.evidence, recommendation: recommendation ?? ex.recommendation,
    };
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== (ex as unknown as Record<string, unknown>)[k]);
    const reappeared = ex.status === 'RESOLVED';
    stmts.push(db.prepare(
      `UPDATE findings SET last_seen_at = ?, last_import_id = ?, title = ?, rule_id = ?, location = ?, severity = ?, cve = ?, cvss = ?, kev = ?,
         intel_source = ?, intel_updated_at = ?, evidence = ?, recommendation = ?,
         updated_at = CASE WHEN ? THEN ? ELSE updated_at END,
         needs_review = CASE WHEN ? THEN 1 ELSE needs_review END,
         review_reason = CASE WHEN ? THEN 'reappeared' ELSE review_reason END
       WHERE id = ? AND org_id = ?`,
    ).bind(t, importId, next.title, next.rule_id, next.location, next.severity, next.cve, next.cvss, next.kev, next.intel_source,
      next.intel_updated_at, next.evidence, next.recommendation, changed.length > 0 || reappeared ? 1 : 0, t,
      reappeared ? 1 : 0, reappeared ? 1 : 0, ex.id, orgId));
    const notes = [changed.length ? `changed:${changed.join(',')}` : null, reappeared ? 'reappeared' : null].filter(Boolean).join(' ');
    const sevChanged = changed.includes('severity');
    stmts.push(event(ex.id, 'SEEN_AGAIN', sevChanged ? ex.severity : null, sevChanged ? next.severity : null, notes || null));
    if (changed.length || reappeared) counts.updated++; else counts.unchanged++;
  }

  await runChunked(db, stmts);

  const finished = now();
  await db.batch([
    db.prepare(
      `UPDATE imports SET status = 'SUCCEEDED', count_new = ?, count_updated = ?, count_unchanged = ?, count_skipped = ?, finished_at = ?
        WHERE id = ? AND org_id = ?`,
    ).bind(counts.new, counts.updated, counts.unchanged, counts.skipped, finished, importId, orgId),
    db.prepare(`UPDATE sources SET health = 'OK', last_success_at = ? WHERE id = ? AND org_id = ?`).bind(finished, sourceId, orgId),
    auditStmt(db, { orgId, actor, actorLabel: inp.actorLabel, action: 'import.create', objectType: 'import', objectId: importId,
      meta: { source_id: sourceId, format: inp.format, asset_id: prep.assetId, counts, bytes: inp.bytes } }),
  ]);

  return {
    replayed: false,
    findingIds,
    import: {
      import_id: importId, status: 'SUCCEEDED', format: inp.format, source_id: sourceId, asset_ids: [prep.assetId], counts,
      error: null, bytes: inp.bytes, actor, received_at: received, finished_at: finished,
    },
  };
}

/* ---------- asset resolution shared by session + token paths ---------- */

/**
 * Finds a non-archived asset by id or identifier within the allowed projects (null = all projects of the org).
 * Optional `project` (id or key) narrows the search. Not found / out of scope → 404; ambiguous identifier → 422.
 */
export async function resolveAsset(
  db: D1Database, orgId: string, ref: string, allowedProjects: string[] | null, project?: string | null,
): Promise<{ assetId: string; projectId: string }> {
  if (allowedProjects && allowedProjects.length === 0) throw new HttpError(404, 'not_found', 'Asset not found');
  const binds: unknown[] = [orgId, ref, ref];
  let sql = `SELECT a.id, a.project_id FROM assets a JOIN projects p ON p.id = a.project_id AND p.org_id = a.org_id
              WHERE a.org_id = ? AND a.archived_at IS NULL AND (a.id = ? OR a.identifier = ?)`;
  if (allowedProjects) { sql += ` AND a.project_id IN (${allowedProjects.map(() => '?').join(',')})`; binds.push(...allowedProjects); }
  if (project) { sql += ' AND (p.id = ? OR p.key = ?)'; binds.push(project, project); }
  const rs = await db.prepare(sql + ' LIMIT 3').bind(...binds).all<{ id: string; project_id: string }>();
  const byId = rs.results.find((r) => r.id === ref);
  if (byId) return { assetId: byId.id, projectId: byId.project_id };
  if (rs.results.length === 0) throw new HttpError(404, 'not_found', 'Asset not found');
  if (rs.results.length > 1) throw new HttpError(422, 'ambiguous_asset', 'Asset identifier matches several projects; specify project');
  return { assetId: rs.results[0].id, projectId: rs.results[0].project_id };
}

/** noospire.findings/v1 item → NormalizedFinding. */
export function fromDocItem(f: import('./schema').FindingItem): NormalizedFinding {
  return {
    externalId: f.id ?? null, ruleId: f.rule_id ?? null, title: f.title, severity: f.severity, location: f.location ?? null,
    cve: f.cve ?? null, cvss: f.cvss ?? null, kev: f.kev ?? null, intelSource: f.intel_source ?? null,
    intelUpdatedAt: f.intel_updated_at ?? null, evidence: f.evidence ?? null, recommendation: f.recommendation ?? null,
  };
}
