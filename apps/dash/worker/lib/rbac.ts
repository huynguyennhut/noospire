// Permission matrix: action × role, plus project scoping. Single source of truth —
// the UI reads the same table from GET /api/orgs/:orgId/me.
import type { OrgContext, Role } from './types';
import { HttpError } from './errors';

export type Action =
  | 'org.read' | 'org.manage'
  | 'member.read' | 'member.manage'
  | 'project.read' | 'project.manage'
  | 'asset.read' | 'asset.write'
  | 'finding.read' | 'finding.write' | 'finding.work' | 'finding.verify'
  | 'exception.read' | 'exception.manage'
  | 'source.read' | 'source.manage' | 'ingest.write'
  | 'report.read' | 'report.export'
  | 'audit.read'
  // S2–S7 (platform foundation)
  | 'ownership.manage' | 'scope.approve' | 'scan.run' | 'scan.cancel' | 'scan.read'
  | 'monitor.manage' | 'ai.use' | 'integration.manage' | 'billing.read' | 'billing.manage'
  // S4 (intel agent): intel.read = advisories/matches/security news; posture.read = posture index;
  // task.read = remediation tasks; task.manage = create/assign/due/close any task (analysts);
  // task.work = act on tasks assigned to/created by you + send a check request to an analyst.
  // Re-check (rescan) itself requires scan.run.
  | 'intel.read' | 'posture.read' | 'task.read' | 'task.manage' | 'task.work';

const ALL: Action[] = [
  'org.read', 'org.manage', 'member.read', 'member.manage', 'project.read', 'project.manage',
  'asset.read', 'asset.write', 'finding.read', 'finding.write', 'finding.work', 'finding.verify',
  'exception.read', 'exception.manage', 'source.read', 'source.manage', 'ingest.write',
  'report.read', 'report.export', 'audit.read',
  'ownership.manage', 'scope.approve', 'scan.run', 'scan.cancel', 'scan.read',
  'monitor.manage', 'ai.use', 'integration.manage', 'billing.read', 'billing.manage',
  'intel.read', 'posture.read', 'task.read', 'task.manage', 'task.work',
];

const READ: Action[] = ['org.read', 'member.read', 'project.read', 'asset.read', 'finding.read', 'exception.read', 'source.read', 'report.read', 'scan.read',
  'intel.read', 'posture.read', 'task.read'];

export const MATRIX: Record<Role, Action[]> = {
  OWNER: ALL,
  ADMIN: ALL,
  // Analyst: triages and verifies, imports results, exports reports. Cannot manage members/org/tokens.
  // Security Analyst: also verifies ownership, approves scope, runs/cancels scans, uses AI.
  ANALYST: [...READ, 'asset.write', 'finding.write', 'finding.work', 'finding.verify', 'ingest.write', 'report.export',
    'ownership.manage', 'scope.approve', 'scan.run', 'scan.cancel', 'ai.use', 'task.manage', 'task.work'],
  // Engineer: works assigned/visible findings inside granted projects only.
  ENGINEER: ['org.read', 'project.read', 'asset.read', 'finding.read', 'finding.work', 'exception.read', 'report.read', 'scan.read', 'ai.use',
    'intel.read', 'posture.read', 'task.read', 'task.work'],
  // Auditor: read-only + audit log; export only when org setting auditor_can_export = true.
  AUDITOR: [...READ, 'audit.read'],
  // Billing Manager: subscription/usage only, plus basic org visibility. No security data.
  BILLING: ['org.read', 'member.read', 'billing.read', 'billing.manage'],
};

export function can(org: OrgContext, action: Action): boolean {
  if (action === 'report.export' && org.role === 'AUDITOR') return org.settings.auditor_can_export === true;
  return MATRIX[org.role].includes(action);
}

export function requirePerm(org: OrgContext, action: Action): void {
  if (!can(org, action)) throw new HttpError(403, 'forbidden', `Missing permission: ${action}`);
}

/** True when the member may touch the given project (null projectIds = all). */
export function inProject(org: OrgContext, projectId: string | null | undefined): boolean {
  if (!projectId) return org.projectIds === null;
  return org.projectIds === null || org.projectIds.includes(projectId);
}

/** 404 (not 403) for out-of-scope objects so existence never leaks. */
export function requireProject(org: OrgContext, projectId: string | null | undefined): void {
  if (!inProject(org, projectId)) throw new HttpError(404, 'not_found', 'Not found');
}

/** SQL fragment + binds restricting a `project_id` column to the member's projects. */
export function projectFilter(org: OrgContext, column = 'project_id'): { sql: string; binds: string[] } {
  if (org.projectIds === null) return { sql: '1=1', binds: [] };
  if (org.projectIds.length === 0) return { sql: '1=0', binds: [] };
  return { sql: `${column} IN (${org.projectIds.map(() => '?').join(',')})`, binds: org.projectIds };
}

export function permissionsFor(org: OrgContext): Action[] {
  return ALL.filter((a) => can(org, a));
}
