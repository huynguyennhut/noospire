// OWNER: core agent. Explainable finding priority:
//   score = severity weight × asset criticality factor × exposure factor + KEV bonus + overdue bonus
// `reasons` are stable keys the UI translates, e.g. ["sev:CRITICAL","kev","exposure:INTERNET","criticality:HIGH","overdue:3d"].
// prioritySql() mirrors computePriority() so lists can sort/paginate by priority in SQL.
import type { OrgSettings, Severity } from './types';
import { OPEN_STATUSES } from './types';

export const SEVERITY_WEIGHT: Record<Severity, number> = { CRITICAL: 10, HIGH: 7, MEDIUM: 4, LOW: 2, INFO: 0.5 };
export const EXPOSURE_FACTOR: Record<string, number> = { INTERNET: 1.5, PARTNER: 1.2, UNKNOWN: 1.2, INTERNAL: 1.0 };
export const KEV_BONUS = 10;
/** Overdue: +1 once overdue, +0.5 per full day, day count capped at 30. */
export const OVERDUE_BASE = 1;
export const OVERDUE_PER_DAY = 0.5;
export const OVERDUE_CAP_DAYS = 30;

export const DEFAULT_CRITICALITY_LEVELS = [
  { key: 'LOW', label: 'Thấp', weight: 1 },
  { key: 'MEDIUM', label: 'Trung bình', weight: 2 },
  { key: 'HIGH', label: 'Cao', weight: 3 },
  { key: 'CRITICAL', label: 'Trọng yếu', weight: 4 },
];

export function criticalityLevels(settings: OrgSettings) {
  return settings.criticality_levels?.length ? settings.criticality_levels : DEFAULT_CRITICALITY_LEVELS;
}

/** Criticality factor = weight / 2 (MEDIUM=1.0 with default levels); unknown key → 1. */
export function criticalityFactor(settings: OrgSettings, key: string | null | undefined): number {
  const lvl = criticalityLevels(settings).find((l) => l.key === key);
  return lvl ? lvl.weight / 2 : 1;
}

export interface PriorityInput {
  severity: string;
  kev: number | boolean | null;
  status: string;
  due_at: string | null;
  asset_criticality: string | null;
  asset_exposure: string | null;
}

export interface Priority { score: number; reasons: string[] }

export function overdueDays(dueAt: string | null, status: string, nowIso: string): number | null {
  if (!dueAt || !(OPEN_STATUSES as string[]).includes(status)) return null;
  const diff = new Date(nowIso).getTime() - new Date(dueAt).getTime();
  if (!(diff > 0)) return null;
  return Math.floor(diff / 86_400_000);
}

export function computePriority(f: PriorityInput, settings: OrgSettings, nowIso: string): Priority {
  const sev = (SEVERITY_WEIGHT as Record<string, number>)[f.severity] ?? 1;
  const crit = criticalityFactor(settings, f.asset_criticality);
  const exp = EXPOSURE_FACTOR[f.asset_exposure ?? 'UNKNOWN'] ?? 1;
  let score = sev * crit * exp;
  const reasons = [`sev:${f.severity}`];
  if (f.kev) { score += KEV_BONUS; reasons.push('kev'); }
  if (f.asset_exposure) reasons.push(`exposure:${f.asset_exposure}`);
  if (f.asset_criticality) reasons.push(`criticality:${f.asset_criticality}`);
  const od = overdueDays(f.due_at, f.status, nowIso);
  if (od !== null) {
    score += OVERDUE_BASE + Math.min(od, OVERDUE_CAP_DAYS) * OVERDUE_PER_DAY;
    reasons.push(`overdue:${od}d`);
  }
  return { score: Math.round(score * 10) / 10, reasons };
}

/**
 * SQL expression equal to computePriority().score (unrounded) for aliases f (findings) and a (assets).
 * Bind `binds` in order where the expression appears.
 */
export function prioritySql(settings: OrgSettings, nowIso: string, f = 'f', a = 'a'): { sql: string; binds: (string | number)[] } {
  const binds: (string | number)[] = [];
  const sevCase = `CASE ${f}.severity ${Object.entries(SEVERITY_WEIGHT).map(([k, v]) => `WHEN '${k}' THEN ${v}`).join(' ')} ELSE 1 END`;
  const levels = criticalityLevels(settings);
  const critCase = levels.length
    ? `CASE ${a}.criticality ${levels.map(() => 'WHEN ? THEN ?').join(' ')} ELSE 1 END`
    : '1';
  for (const l of levels) binds.push(l.key, l.weight / 2);
  const expCase = `CASE ${a}.exposure ${Object.entries(EXPOSURE_FACTOR).map(([k, v]) => `WHEN '${k}' THEN ${v}`).join(' ')} ELSE 1 END`;
  const open = OPEN_STATUSES.map((s) => `'${s}'`).join(',');
  const overdue = `CASE WHEN ${f}.due_at IS NOT NULL AND ${f}.status IN (${open}) AND ${f}.due_at < ?
      THEN ${OVERDUE_BASE} + MIN(${OVERDUE_CAP_DAYS}, CAST(julianday(?) - julianday(${f}.due_at) AS INTEGER)) * ${OVERDUE_PER_DAY} ELSE 0 END`;
  binds.push(nowIso, nowIso);
  return {
    sql: `((${sevCase}) * (${critCase}) * (${expCase}) + (CASE WHEN ${f}.kev THEN ${KEV_BONUS} ELSE 0 END) + (${overdue}))`,
    binds,
  };
}
