// OWNER: AI agent (S6). Report hook: AI executive narratives (from cached scan-run summaries) that
// the executive PDF includes when present. Read-only over ai_cache; never calls the model.
// Same tenant + project scope as the report. Text is redacted again before export.
import type { OrgContext } from './types';
import { projectFilter } from './rbac';
import { redact } from './redact';
import { parseJson } from './util';

export interface AiNarrative { run_id: string; asset_name: string; text: string; model: string; created_at: string }

export async function aiNarrativesForReport(db: D1Database, org: OrgContext, f: { from: string; to: string; project_id?: string | null; asset_id?: string; run_id?: string }, max = 3): Promise<AiNarrative[]> {
  try {
    const pf = projectFilter(org, 'c.project_id');
    const conds = ['c.org_id = ?', "c.kind = 'RUN_SUMMARY'", "c.locale = 'vi'", 'c.created_at >= ?', 'c.created_at <= ?', pf.sql];
    const binds: unknown[] = [org.orgId, f.from, f.to, ...pf.binds];
    if (f.project_id) { conds.push('c.project_id = ?'); binds.push(f.project_id); }
    if (f.asset_id) { conds.push('c.asset_id = ?'); binds.push(f.asset_id); }
    if (f.run_id) { conds.push('c.object_id = ?'); binds.push(f.run_id); }
    // Latest summary per asset.
    const rs = await db.prepare(`SELECT c.object_id, c.answer, c.model, c.created_at, a.name AS asset_name FROM ai_cache c
        LEFT JOIN assets a ON a.id = c.asset_id AND a.org_id = c.org_id
       WHERE ${conds.join(' AND ')} AND c.created_at = (SELECT MAX(c2.created_at) FROM ai_cache c2 WHERE c2.org_id = c.org_id AND c2.kind = c.kind
             AND c2.locale = c.locale AND c2.asset_id = c.asset_id)
       ORDER BY c.created_at DESC LIMIT ?`).bind(...binds, max).all<{ object_id: string; answer: string; model: string; created_at: string; asset_name: string | null }>();
    return rs.results.map((x) => ({
      run_id: x.object_id, asset_name: redact(x.asset_name ?? '', 200) ?? '', model: x.model, created_at: x.created_at,
      text: redact(String(parseJson<{ executive_narrative?: string }>(x.answer, {}).executive_narrative ?? ''), 1500) ?? '',
    })).filter((x) => x.text.trim().length > 0);
  } catch {
    return []; // AI layer absent (e.g. migration not applied): the report renders without it
  }
}
