// noospire.engine-result/v1 → findings + finding_evidence through the shared ingest core. OWNER: orchestrator.
// The org/asset/project always come from the job's run, never from the engine or runner payload.
import { z } from 'zod';
import type { Env, Severity } from './types';
import { SEVERITIES } from './types';
import { fingerprintOf, ingest, runChunked, type NormalizedFinding } from './ingest-core';
import { redact, redactOwnTokens, redactValue } from './redact';
import { auditStmt } from './audit';
import { encryptString } from './crypto';
import { HttpError } from './errors';
import { id as newId, now, parseJson, sha256Hex } from './util';
import type { EngineResult } from '../engines/types';
import type { JobRow, RunRow } from './orchestrator';
import { afterEngineIngest } from './techinv-hook';
import { isScannerNoise, ratingOf } from './finding-catalog';
import { changeEventStmts } from './monitors-changes'; // S5

export const MAX_ENGINE_FINDINGS = 2000;
export const MAX_EVIDENCE_BYTES = 16 * 1024;
const OPEN = ['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION'];

const sev = z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v), z.enum(SEVERITIES as [Severity, ...Severity[]]));
export const EvidenceSchema = z.object({
  kind: z.enum(['HTTP_EXCHANGE', 'DNS_RECORD', 'TLS_CERT', 'HEADER', 'TEXT']),
  data: z.record(z.unknown()),
  /** The same item with personal data readable (secrets masked); stored encrypted. */
  full: z.record(z.unknown()).optional(),
});
export const EngineFindingSchema = z.object({
  fingerprint: z.string().trim().min(1).max(256),
  rule_id: z.string().trim().min(1).max(256),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(8000).nullish(),
  category: z.string().trim().max(40).nullish(),
  severity: sev,
  confidence: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CONFIRMED']).nullish(),
  location: z.string().max(2000).nullish(),
  refs: z.array(z.object({ type: z.enum(['CWE', 'CVE', 'OWASP', 'URL']), value: z.string().trim().min(1).max(300) })).max(20).default([]),
  recommendation: z.string().max(8000).nullish(),
  cve: z.string().regex(/^CVE-\d{4}-\d{4,}$/i).nullish(),
  cvss: z.number().min(0).max(10).nullish(),
  evidence: z.array(EvidenceSchema).max(20).default([]),
});
export const EngineResultSchema = z.object({
  status: z.enum(['SUCCEEDED', 'FAILED']),
  summary: z.record(z.unknown()).default({}),
  findings: z.array(EngineFindingSchema).max(MAX_ENGINE_FINDINGS).default([]),
  /** Job-level evidence attached to a finding by fingerprint. */
  evidence: z.array(EvidenceSchema.extend({ fingerprint: z.string().max(256) })).max(MAX_ENGINE_FINDINGS).default([]),
});

/** Redacts and caps one evidence item at 16 KB (oversized data is replaced by a truncated preview). */
export function evidenceData(data: unknown, keep: 'NONE' | 'PERSONAL' | 'ALL' = 'NONE'): string {
  const red = keep === 'ALL' ? redactOwnTokens(data) : redactValue(data, 0, keep === 'PERSONAL');
  let s = JSON.stringify(red ?? {});
  if (s.length > MAX_EVIDENCE_BYTES) s = JSON.stringify({ truncated: true, preview: s.slice(0, MAX_EVIDENCE_BYTES - 200) });
  return s;
}

/** One system source per org per engine (kind ENGINE, name `engine:<id>`). */
export async function engineSource(db: D1Database, orgId: string, engineId: string): Promise<string> {
  const name = `engine:${engineId}`;
  await db.prepare(`INSERT OR IGNORE INTO sources (id, org_id, project_id, name, kind, health, created_at) VALUES (?,?,NULL,?,'ENGINE','NEVER',?)`)
    .bind(newId('src'), orgId, name, now()).run();
  const row = await db.prepare(`SELECT id FROM sources WHERE org_id = ? AND name = ? AND kind = 'ENGINE'`).bind(orgId, name).first<{ id: string }>();
  if (!row) throw new HttpError(500, 'internal', 'engine source missing');
  return row.id;
}

function toNormalized(f: z.infer<typeof EngineFindingSchema>): NormalizedFinding {
  const ev = f.evidence[0] ? JSON.stringify(redactValue(f.evidence.map((e) => ({ kind: e.kind, ...e.data })).slice(0, 3))) : null;
  const text = [f.description?.trim(), ev].filter(Boolean).join('\n\n');
  return {
    externalId: f.fingerprint, ruleId: f.rule_id, title: f.title, severity: f.severity, location: f.location ?? null,
    cve: f.cve ? f.cve.toUpperCase() : null, cvss: f.cvss ?? null, evidence: text ? text.slice(0, 8000) : null,
    recommendation: f.recommendation ?? null,
  };
}

export async function ingestEngineResult(env: Env, a: { job: JobRow; run: RunRow; result: EngineResult; actor: string }):
  Promise<{ counts: Record<string, number>; verified_fixed: number; still_present: number }> {
  const db = env.DB;
  const { job, run } = a;
  const parsed = EngineResultSchema.safeParse(a.result);
  if (!parsed.success) throw new HttpError(422, 'validation', 'Engine result does not match noospire.engine-result/v1', parsed.error.issues.slice(0, 20));
  const result = parsed.data;
  const engineId = job.engine_id;
  const sourceId = await engineSource(db, run.org_id, engineId);

  // Prior engine findings on this asset (rescan verification works on these only).
  const prior = (await db.prepare(
    `SELECT id, fingerprint, rule_id, status, last_scan_run_id FROM findings WHERE org_id = ? AND asset_id = ? AND source_id = ? AND engine_id = ?`,
  ).bind(run.org_id, run.asset_id, sourceId, engineId).all<{ id: string; fingerprint: string; rule_id: string | null; status: string; last_scan_run_id: string | null }>()).results;
  const priorIds = new Set(prior.map((p) => p.id));

  // Known weaknesses get NoosPire's own CVSS rating, so every engine and every screen agrees; remarks a scanner
  // makes about itself ("ZAP is out of date") are not findings about the customer.
  const findings = result.findings.filter((f) => !isScannerNoise(f.rule_id)).map((f) => {
    const r = ratingOf(f.rule_id);
    return r ? { ...f, severity: r.severity, cvss: r.cvss } : f;
  });
  const body = JSON.stringify(findings);
  const out = await ingest({
    db, orgId: run.org_id, sourceId, actor: a.actor, actorLabel: `Engine ${engineId}`, format: 'JSON',
    idempotencyKey: `scanjob:${job.id}:${job.attempts}`, bodySha256: await sha256Hex(body), bytes: body.length,
    prepare: () => ({ assetId: run.asset_id, projectId: run.project_id, findings: findings.map(toNormalized) }),
  });
  const orgRow = await db.prepare('SELECT limits FROM organizations WHERE id = ?').bind(run.org_id).first<{ limits: string }>();
  const unmasked = parseJson<{ evidence_unmasked?: boolean }>(orgRow?.limits ?? null, {}).evidence_unmasked === true;
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  const present = new Set<string>();
  const extraEv = new Map<string, z.infer<typeof EvidenceSchema>[]>();
  for (const e of result.evidence) (extraEv.get(e.fingerprint) ?? extraEv.set(e.fingerprint, []).get(e.fingerprint)!).push({ kind: e.kind, data: e.data, full: e.full });
  let still = 0;
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i];
    const fid = out.findingIds[i];
    if (!fid || present.has(fid)) continue;
    present.add(fid);
    const wasSeen = priorIds.has(fid);
    if (wasSeen) still++;
    stmts.push(db.prepare(
      `UPDATE findings SET engine_id = ?, category = ?, confidence = ?, refs = ?, last_scan_run_id = ?,
              verification_status = CASE WHEN ? THEN 'STILL_PRESENT' ELSE verification_status END
        WHERE id = ? AND org_id = ? AND source_id = ?`,
    ).bind(engineId, f.category ?? null, f.confidence ?? null, JSON.stringify(f.refs.map((r) => ({ type: r.type, value: redact(r.value, 300) }))),
      run.id, wasSeen ? 1 : 0, fid, run.org_id, sourceId));
    for (const ev of [...f.evidence, ...(extraEv.get(f.fingerprint) ?? [])].slice(0, 20)) {
      const masked = evidenceData(ev.data);
      const full = evidenceData(ev.full ?? ev.data, unmasked ? 'ALL' : 'PERSONAL');
      const sealed = full !== masked && env.DATA_KEY ? await encryptString(env, full, `evidence:${run.org_id}`) : null;
      stmts.push(db.prepare(
        'INSERT INTO finding_evidence (id, org_id, finding_id, scan_run_id, engine_id, kind, data, data_full, observed_at) VALUES (?,?,?,?,?,?,?,?,?)',
      ).bind(newId('fev'), run.org_id, fid, run.id, engineId, ev.kind, masked, sealed, t));
    }
    // Keep the 20 most recent evidence rows per finding.
    stmts.push(db.prepare(
      `DELETE FROM finding_evidence WHERE org_id = ? AND finding_id = ? AND id NOT IN
         (SELECT id FROM finding_evidence WHERE org_id = ? AND finding_id = ? ORDER BY observed_at DESC LIMIT 20)`,
    ).bind(run.org_id, fid, run.org_id, fid));
  }

  // Rescan verification: open engine findings that this run did not detect, for rules it fully evaluated.
  const covered = Array.isArray(result.summary.covered_rules) ? new Set((result.summary.covered_rules as unknown[]).map(String)) : null;
  const incomplete = result.summary.incomplete === true;
  const presentFp = new Set(await Promise.all(findings.map((f) => fingerprintOf({ externalId: f.fingerprint, title: f.title, severity: f.severity }))));
  // Only rules the engine explicitly reports as fully evaluated (summary.covered_rules) can be
  // verified fixed. Without that list (e.g. time-boxed crawlers like ZAP) absence proves nothing,
  // so nothing is auto-resolved.
  const fixed = incomplete || !covered ? [] : prior.filter((p) => OPEN.includes(p.status) && !presentFp.has(p.fingerprint) && !!p.rule_id && covered.has(p.rule_id));
  for (const p of fixed) {
    stmts.push(db.prepare(
      `UPDATE findings SET status = 'RESOLVED', verification_status = 'VERIFIED_FIXED', last_scan_run_id = ?, updated_at = ?
        WHERE id = ? AND org_id = ? AND source_id = ? AND engine_id = ?`,
    ).bind(run.id, t, p.id, run.org_id, sourceId, engineId));
    stmts.push(db.prepare(
      `INSERT INTO finding_events (id, org_id, finding_id, actor, kind, from_value, to_value, note, import_id, at) VALUES (?,?,?,?, 'STATUS', ?, 'RESOLVED', ?, ?, ?)`,
    ).bind(newId('fev'), run.org_id, p.id, a.actor, p.status, `verified_fixed: not detected by ${engineId} in run ${run.id}`, out.import.import_id, t));
  }
  // S5 change detection hook (lib/monitors-changes.ts): finding.new / resolved / regressed / header.regressed events.
  stmts.push(...(await changeEventStmts(db, { run, engineId, prior, findings, findingIds: out.findingIds, fixed, importId: out.import.import_id })));
  if (fixed.length) {
    stmts.push(auditStmt(db, { orgId: run.org_id, actor: a.actor, actorLabel: `Engine ${engineId}`, action: 'finding.status', objectType: 'scan_run', objectId: run.id,
      meta: { verified_fixed: fixed.length, engine_id: engineId, asset_id: run.asset_id } }));
  }
  await runChunked(db, stmts);
  // Post-ingest hook (S4 intel, lib/techinv-hook.ts): records technologies the engine observed
  // (asset_technologies) and re-matches advisories for this asset. Never fails the ingest.
  await afterEngineIngest(env, { orgId: run.org_id, projectId: run.project_id, assetId: run.asset_id, runId: run.id, engineId, result })
    .catch((e) => console.error('techinv hook failed', e instanceof Error ? e.message : String(e)));
  return { counts: out.import.counts, verified_fixed: fixed.length, still_present: still };
}
