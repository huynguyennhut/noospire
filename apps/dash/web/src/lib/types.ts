// Client-side shapes of the API contract (docs/API.md). Optional fields are tolerated
// so the UI degrades gracefully if a backend omits a convenience field.

export type Role = 'OWNER' | 'ADMIN' | 'ANALYST' | 'ENGINEER' | 'AUDITOR';
export const ROLES: Role[] = ['OWNER', 'ADMIN', 'ANALYST', 'ENGINEER', 'AUDITOR'];

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
export const SEVERITIES: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];

export type FindingStatus =
  | 'NEW' | 'CONFIRMED' | 'IN_PROGRESS' | 'PENDING_VERIFICATION' | 'RESOLVED' | 'FALSE_POSITIVE' | 'RISK_ACCEPTED';
export const STATUSES: FindingStatus[] = [
  'NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION', 'RESOLVED', 'FALSE_POSITIVE', 'RISK_ACCEPTED',
];
export const OPEN_STATUSES: FindingStatus[] = ['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION'];

export type AssetType = 'WEB' | 'API' | 'MOBILE_APP' | 'REPOSITORY' | 'CONTAINER' | 'SERVER'
  | 'DOMAIN' | 'SUBDOMAIN' | 'IP_ADDRESS' | 'CERTIFICATE'; // additive (assets, round 3)
export const ASSET_TYPES: AssetType[] = ['WEB', 'API', 'MOBILE_APP', 'REPOSITORY', 'CONTAINER', 'SERVER'];
export type Environment = 'production' | 'staging' | 'development' | 'other';
export const ENVIRONMENTS: Environment[] = ['production', 'staging', 'development', 'other'];
export type Exposure = 'INTERNET' | 'PARTNER' | 'INTERNAL' | 'UNKNOWN';
export const EXPOSURES: Exposure[] = ['INTERNET', 'PARTNER', 'INTERNAL', 'UNKNOWN'];
export const DEFAULT_CRITICALITY = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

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
  | 'intel.read' | 'posture.read' | 'task.read' | 'task.manage' | 'task.work'; // intel agent (S4)

export interface Page<T> { items: T[]; page: number; size: number; total: number }

export interface User { id: string; email: string; name: string; locale?: string;
  /** identity (round 3): false only for self-registered users who have not confirmed yet. */
  email_verified?: boolean; email_verified_at?: string | null; has_password?: boolean }
export type OrgStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';
export interface OrgSummary { id: string; name: string; slug: string; role: Role; is_demo?: boolean | number; industry?: string | null; status?: OrgStatus; status_reason?: string | null }
export interface OrgLimits { max_assets: number; max_members: number; max_projects: number; max_import_mb: number; max_reports_per_day: number }
export interface OrgUsage { assets: number; members: number; pending_invites: number; projects: number; reports_today: number }
export interface AuthMe { user: User; orgs: OrgSummary[]; /** unified sign-in: this account is also a platform admin */ platform_admin?: { role: string; url: string } | null }

export interface CriticalityLevel { key: string; label: string; weight: number }
export interface OrgSettings {
  criticality_levels?: CriticalityLevel[];
  auditor_can_export?: boolean;
  asset_groups_label?: string;
  default_due_days?: Partial<Record<Severity, number>>;
  [k: string]: unknown;
}
export interface OrgMe {
  org: {
    id: string; name: string; slug: string; industry: string | null; retention_days: number;
    data_steward: { id: string; name: string } | null; settings: OrgSettings; is_demo?: boolean | number;
    created_at?: string; reviewed_at?: string | null; profile?: Record<string, string>;
  };
  status?: OrgStatus;
  status_reason?: string | null;
  plan?: string;
  limits?: OrgLimits;
  usage?: OrgUsage;
  role: Role;
  project_ids: string[] | null;
  permissions: Action[];
}

export interface Project { id: string; name: string; key: string; description?: string | null; created_at?: string; archived_at?: string | null }
export interface AssetGroup { id: string; name: string }

export type SevCounts = Partial<Record<Severity, number>>;
export interface Asset {
  id: string; project_id: string; group_id?: string | null; name: string; type: AssetType; identifier: string;
  environment: Environment; owner?: string | null; criticality: string; exposure: Exposure; tags: string[] | string;
  created_at?: string; updated_at?: string; archived_at?: string | null; open_counts?: SevCounts;
  project_name?: string; group_name?: string | null;
}
export interface AssetDetail extends Asset {
  open_findings?: Finding[];
  imports?: ImportRow[];
  exceptions?: ExceptionRow[];
}

export interface Priority { score: number; reasons: string[] }
export interface Finding {
  id: string; project_id: string; asset_id: string; source_id?: string; title: string; rule_id?: string | null;
  location?: string | null; severity: Severity; cve?: string | null; cvss?: number | null; kev?: boolean | number;
  intel_source?: string | null; intel_updated_at?: string | null; evidence?: string | null; recommendation?: string | null;
  status: FindingStatus; assignee_user_id?: string | null; assignee_name?: string | null; due_at?: string | null;
  needs_review?: boolean | number; review_reason?: string | null; first_seen_at?: string; last_seen_at?: string;
  created_at?: string; updated_at?: string; priority?: Priority; asset_name?: string; overdue?: boolean | number;
  asset?: { id: string; name: string; type: AssetType; criticality: string; exposure: Exposure };
  assignee?: { id: string; name: string | null } | null;
}
export interface FindingEvent {
  id: string; actor: string; actor_label?: string | null; actor_name?: string | null; kind: string;
  from_value?: string | null; to_value?: string | null; note?: string | null; import_id?: string | null; at: string;
}
export interface FindingDetail extends Finding {
  source?: { id: string; name: string; kind: string };
  events?: FindingEvent[];
  exception?: ExceptionRow | null;
}

export type ScopeType = 'FINDING' | 'RULE' | 'PATH_PREFIX';
export interface ExceptionRow {
  id: string; asset_id: string; asset_name?: string; scope_type: ScopeType; scope_value: string; reason: string;
  approver_user_id: string; approver_name?: string | null; expires_at: string; status: 'ACTIVE' | 'EXPIRED' | 'REVOKED';
  created_by?: string; created_at?: string; updated_at?: string;
}

export type SourceHealth = 'NEVER' | 'OK' | 'LATE' | 'ERROR';
export interface SourceToken { id: string; prefix: string; project_ids: string[]; created_at: string; last_used_at: string | null; revoked_at: string | null; replaced_by?: string | null }
export interface Source {
  id: string; name: string; kind: 'MANUAL' | 'SARIF' | 'JSON'; project_id: string | null; expected_interval_hours: number | null;
  health: SourceHealth; last_success_at: string | null; last_error_at: string | null; last_error: string | null; tokens?: SourceToken[];
  created_at?: string; archived_at?: string | null;
}
export interface ImportCounts { new: number; updated: number; unchanged: number; skipped: number }
export interface ImportRow {
  id?: string; import_id?: string; source_id: string; source_name?: string; source?: { id: string; name: string; kind: string }; format: string; status: 'PROCESSING' | 'SUCCEEDED' | 'FAILED';
  counts?: ImportCounts; count_new?: number; count_updated?: number; count_unchanged?: number; count_skipped?: number;
  error?: string | null; bytes?: number; actor?: string; actor_label?: string | null; received_at: string; finished_at?: string | null;
}
export interface ImportResult { import_id: string; status: string; counts: ImportCounts; error?: string }

export type FreshState = 'never' | 'fresh' | 'stale' | 'error';
export interface Overview {
  assets: { total: number; by_type?: Record<string, number>; by_environment?: Record<string, number> };
  findings: { open_by_severity: SevCounts; overdue: number; needs_review: number };
  trend: { day: string; new: number; resolved: number }[];
  sources: { id: string; name: string; kind: string; health: SourceHealth; last_success_at: string | null; last_error_at: string | null; expected_interval_hours: number | null; state: FreshState }[];
  coverage: { assets_without_data: number; assets_total: number };
  generated_at: string;
}

export interface Report {
  id: string; kind: 'EXECUTIVE' | 'TECHNICAL'; format: 'PDF' | 'CSV'; bytes: number; created_at: string;
  filters?: Record<string, string | string[]> | string; created_by?: string | { id: string; name: string | null }; created_by_name?: string | null;
  can_download?: boolean; sensitive?: boolean; secrets?: boolean;
}

export interface Member { user_id: string; name: string; email: string; role: Role; project_ids: string[] | null; created_at: string }
export interface Invite { id: string; email: string; role: Role; expires_at: string; project_ids?: string[] | null; created_at?: string }

export interface AuditEntry {
  id: string; actor: string; actor_label?: string | null; action: string; object_type?: string | null; object_id?: string | null;
  meta?: Record<string, unknown> | string; at: string;
}
