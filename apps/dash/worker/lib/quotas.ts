// Org plan quotas + usage (additive seam module, owner: tenant agent). Codes per docs/ADMIN_API.md.
import type { OrgLimits } from './types';
import { HttpError } from './errors';
import { now } from './util';

/** Hard cap on any ingestion body, whatever the plan says. */
export const HARD_IMPORT_BYTES = 5 * 1024 * 1024;

export interface OrgUsage {
  assets: number;
  /** Members plus pending (unexpired, unaccepted) invites. */
  members: number;
  pending_invites: number;
  projects: number;
  reports_today: number;
}

export const utcDayStart = (iso = now()) => `${iso.slice(0, 10)}T00:00:00.000Z`;

export async function orgUsage(db: D1Database, orgId: string): Promise<OrgUsage> {
  const t = now();
  const row = await db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM assets WHERE org_id = ?1 AND archived_at IS NULL) AS assets,
       (SELECT COUNT(*) FROM memberships WHERE org_id = ?1) AS members,
       (SELECT COUNT(*) FROM invites WHERE org_id = ?1 AND accepted_at IS NULL AND expires_at > ?2) AS invites,
       (SELECT COUNT(*) FROM projects WHERE org_id = ?1 AND archived_at IS NULL) AS projects,
       (SELECT COUNT(*) FROM reports WHERE org_id = ?1 AND created_at >= ?3) AS reports_today`,
  ).bind(orgId, t, utcDayStart(t)).first<{ assets: number; members: number; invites: number; projects: number; reports_today: number }>();
  return {
    assets: row?.assets ?? 0,
    members: (row?.members ?? 0) + (row?.invites ?? 0),
    pending_invites: row?.invites ?? 0,
    projects: row?.projects ?? 0,
    reports_today: row?.reports_today ?? 0,
  };
}

export type QuotaCode = 'quota_assets' | 'quota_members' | 'quota_projects' | 'quota_reports';

/** 422 (429 for reports) with `{ limit, used, requested }` in details. */
export function quotaError(code: QuotaCode, limit: number, used: number, requested = 1): HttpError {
  return new HttpError(code === 'quota_reports' ? 429 : 422, code, `Plan limit reached (${used}/${limit})`, { limit, used, requested });
}

/** Throws when `used + requested` would exceed `limit`. */
export function enforceQuota(code: QuotaCode, limit: number, used: number, requested = 1): void {
  if (requested > 0 && used + requested > limit) throw quotaError(code, limit, used, requested);
}

/** Ingestion byte cap for an org: min(plan max_import_mb, 5 MB hard cap). */
export function importMaxBytes(limits: Pick<OrgLimits, 'max_import_mb'> | undefined | null): number {
  const mb = Number(limits?.max_import_mb);
  if (!Number.isFinite(mb) || mb <= 0) return HARD_IMPORT_BYTES;
  return Math.min(HARD_IMPORT_BYTES, Math.floor(mb * 1024 * 1024));
}
