// OWNER: core agent. Shared exception-scope logic used by routes/exceptions.ts,
// ingestion (routes/imports.ts, routes/ingest.ts) and the cron (routes/jobs.ts).
//
// Scope semantics (always limited to the exception's own asset_id):
//   FINDING      scope_value = finding id
//   RULE         scope_value = findings.rule_id (exact)
//   PATH_PREFIX  scope_value = prefix of findings.location (case-sensitive)
import { auditStmt } from './audit';
import { id } from './util';

export interface ExceptionScopeInput { findingId?: string; ruleId?: string | null; location?: string | null }

/** SQL predicate: exception alias `e` covers finding alias `f` (asset match must be added by the caller). */
export function scopeMatchSql(e = 'e', f = 'f'): string {
  return `((${e}.scope_type = 'FINDING' AND ${e}.scope_value = ${f}.id)
    OR (${e}.scope_type = 'RULE' AND ${f}.rule_id IS NOT NULL AND ${e}.scope_value = ${f}.rule_id)
    OR (${e}.scope_type = 'PATH_PREFIX' AND ${f}.location IS NOT NULL AND substr(${f}.location, 1, length(${e}.scope_value)) = ${e}.scope_value))`;
}

/** Pure check (same semantics as scopeMatchSql). */
export function exceptionCovers(
  ex: { scope_type: string; scope_value: string }, f: ExceptionScopeInput,
): boolean {
  if (ex.scope_type === 'FINDING') return !!f.findingId && f.findingId === ex.scope_value;
  if (ex.scope_type === 'RULE') return !!f.ruleId && f.ruleId === ex.scope_value;
  if (ex.scope_type === 'PATH_PREFIX') return !!f.location && f.location.startsWith(ex.scope_value);
  return false;
}

/** Active (non-expired) exception on this asset whose scope covers the finding, or null. */
export async function activeExceptionFor(
  db: D1Database, orgId: string, assetId: string, f: ExceptionScopeInput, nowIso: string,
): Promise<{ id: string; expires_at: string } | null> {
  const row = await db.prepare(
    `SELECT id, expires_at FROM exceptions
      WHERE org_id = ? AND asset_id = ? AND status = 'ACTIVE' AND expires_at > ?
        AND ((scope_type = 'FINDING' AND scope_value = ?)
          OR (scope_type = 'RULE' AND scope_value = ?)
          OR (scope_type = 'PATH_PREFIX' AND ? IS NOT NULL AND substr(?, 1, length(scope_value)) = scope_value))
      ORDER BY expires_at DESC LIMIT 1`,
  ).bind(orgId, assetId, nowIso, f.findingId ?? null, f.ruleId ?? null, f.location ?? null, f.location ?? null)
    .first<{ id: string; expires_at: string }>();
  return row ?? null;
}

/**
 * Releases findings covered by exception `exId` that are RISK_ACCEPTED and not covered by any other
 * ACTIVE exception: status → CONFIRMED, needs_review=1, review_reason=reason, EXCEPTION event.
 * Returns the statements to run (caller batches them) and the affected finding count.
 */
export async function releaseCoveredFindings(
  db: D1Database, ex: { id: string; org_id: string; asset_id: string }, reason: string, actor: string, nowIso: string,
): Promise<{ stmts: D1PreparedStatement[]; count: number }> {
  const { results } = await db.prepare(
    `SELECT f.id FROM findings f JOIN exceptions e ON e.id = ?
      WHERE f.org_id = ? AND f.asset_id = ? AND f.status = 'RISK_ACCEPTED' AND ${scopeMatchSql('e', 'f')}
        AND NOT EXISTS (SELECT 1 FROM exceptions e2 WHERE e2.org_id = f.org_id AND e2.asset_id = f.asset_id
              AND e2.id <> e.id AND e2.status = 'ACTIVE' AND e2.expires_at > ? AND ${scopeMatchSql('e2', 'f')})`,
  ).bind(ex.id, ex.org_id, ex.asset_id, nowIso).all<{ id: string }>();
  const stmts: D1PreparedStatement[] = [];
  for (const r of results) {
    stmts.push(db.prepare(
      `UPDATE findings SET status = 'CONFIRMED', needs_review = 1, review_reason = ?, updated_at = ?
        WHERE id = ? AND org_id = ?`,
    ).bind(reason, nowIso, r.id, ex.org_id));
    stmts.push(db.prepare(
      `INSERT INTO finding_events (id, org_id, finding_id, actor, kind, from_value, to_value, note, at)
       VALUES (?,?,?,?, 'EXCEPTION', 'RISK_ACCEPTED', 'CONFIRMED', ?, ?)`,
    ).bind(id('fev'), ex.org_id, r.id, actor, `${reason}:${ex.id}`, nowIso));
  }
  return { stmts, count: results.length };
}

/** Marks due exceptions EXPIRED, flags covered findings needs_review=1 (back to review queue). Returns counts. */
export async function expireDueExceptions(db: D1Database, nowIso: string): Promise<{ expired: number; flagged: number }> {
  const { results } = await db.prepare(
    `SELECT id, org_id, asset_id FROM exceptions WHERE status = 'ACTIVE' AND expires_at <= ? ORDER BY expires_at LIMIT 200`,
  ).bind(nowIso).all<{ id: string; org_id: string; asset_id: string }>();
  let expired = 0;
  let flagged = 0;
  for (const ex of results) {
    // Mark expired first so this exception no longer counts as "another active exception".
    const upd = await db.prepare(
      `UPDATE exceptions SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status = 'ACTIVE'`,
    ).bind(nowIso, ex.id).run();
    if (!upd.meta.changes) continue;
    const rel = await releaseCoveredFindings(db, ex, 'exception_expired', 'system', nowIso);
    await db.batch([
      db.prepare(`INSERT INTO exception_events (id, org_id, exception_id, actor, kind, note, at) VALUES (?,?,?, 'system', 'EXPIRED', ?, ?)`)
        .bind(id('xev'), ex.org_id, ex.id, `findings_flagged:${rel.count}`, nowIso),
      ...rel.stmts,
      auditStmt(db, { orgId: ex.org_id, actor: 'system', actorLabel: 'system', action: 'exception.expire', objectType: 'exception', objectId: ex.id, meta: { findings_flagged: rel.count } }),
    ]);
    expired++;
    flagged += rel.count;
  }
  return { expired, flagged };
}
