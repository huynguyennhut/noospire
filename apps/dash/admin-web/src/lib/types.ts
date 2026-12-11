// Shapes of the admin API (docs/ADMIN_API.md). Optional where the contract is loose.
export type AdminRole = 'SUPERADMIN' | 'SUPPORT';
export interface AdminUser { id: string; email: string; name: string; role: AdminRole }

export type OrgStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';
export const ORG_STATUSES: OrgStatus[] = ['PENDING', 'ACTIVE', 'SUSPENDED', 'REJECTED'];
export type Plan = 'FREE' | 'STANDARD' | 'ENTERPRISE';
export const PLANS: Plan[] = ['FREE', 'STANDARD', 'ENTERPRISE'];

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
export const SEVERITIES: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
export type SevCounts = Partial<Record<Severity, number>>;

export interface OrgLimits { max_assets: number; max_members: number; max_projects: number; max_import_mb: number; max_reports_per_day: number; max_scans_per_day: number; ai_tokens_per_month: number }
export const LIMIT_KEYS: (keyof OrgLimits)[] = ['max_assets', 'max_members', 'max_projects', 'max_import_mb', 'max_reports_per_day', 'max_scans_per_day', 'ai_tokens_per_month'];
/** Server caps (worker/admin/routes/orgs.ts LimitsSchema). */
export const LIMIT_CAPS: Record<keyof OrgLimits, number> = { max_assets: 100_000, max_members: 10_000, max_projects: 10_000, max_import_mb: 50, max_reports_per_day: 10_000, max_scans_per_day: 1_000, ai_tokens_per_month: 100_000_000 };

export interface OrgProfile { contact_name?: string; contact_phone?: string; website?: string; company_size?: string; use_case?: string }

export interface OkFailed { succeeded: number; failed: number }
export interface JobsHealth { last_run_at: string | null; ok: boolean | number | null; summary: unknown }

export interface OpsStrip {
  scans_24h: Record<string, number>;
  automation: { orgs: number; news: number | null; next_scan_at: string | null } | null;
  bot: { n: number; errors: number | null; avg_ms: number | null; max_ms: number | null; p50_ms: number | null; p95_ms: number | null; active: number | null; chats: number | null };
  mail_7d: Record<string, number>;
  ai_month: { calls: number; tokens: number; failed: number | null } | null;
  ownership_requests_pending: number;
}
export interface Overview {
  ops?: OpsStrip;
  orgs: { total: number; by_status: Partial<Record<OrgStatus, number>> };
  users: { total: number; disabled: number };
  assets_total: number;
  findings_open_by_severity: SevCounts;
  imports: { last_24h: OkFailed; last_7d: OkFailed };
  sources: { never: number; error: number; stale: number; fresh: number };
  reports_last_7d: number;
  pending_queue: { id: string; name: string; created_at: string; profile?: OrgProfile | string | null }[];
  jobs: JobsHealth | null;
  generated_at: string;
}

export interface OrgRow {
  id: string; name: string; slug: string; industry?: string | null; status: OrgStatus; plan: Plan; is_demo?: boolean | number;
  created_at: string; reviewed_at?: string | null; members: number; projects: number; assets: number; open_findings: number;
  last_import_at?: string | null; sources_error?: number;
}

export interface AuditEntry {
  id: string; admin_user_id?: string | null; admin_label?: string | null; action: string; org_id?: string | null;
  org_name?: string | null; object_type?: string | null; object_id?: string | null; meta?: unknown; at: string;
}

/** Raw `GET /api/admin/orgs/:id`; tolerated either flat or as `{ org, ...sections }`. */
export interface OrgDetailRaw extends Partial<Omit<OrgRow, 'members' | 'projects'>> {
  org?: Partial<OrgDetailRaw>;
  profile?: OrgProfile | string | null;
  limits?: Partial<OrgLimits> | string | null;
  status_reason?: string | null;
  reviewed_by?: { id?: string; name: string } | string | null;
  members?: OrgMember[] | number;
  projects?: { id: string; name: string; key?: string; assets?: number }[] | number;
  usage?: Partial<OrgUsage>;
  sources?: OrgSource[];
  recent_imports?: RecentImport[];
  audit_tail?: TenantAuditRow[];
  platform_audit?: AuditEntry[] | { items: AuditEntry[] };
}
export interface OrgUsage { assets: number; members: number; projects: number; reports_today: number; imports_7d: number }
export interface RecentImport { id: string; source?: string | { id: string; name: string } | null; status: string; count_new?: number; count_updated?: number; received_at: string }
export interface TenantAuditRow { id?: string; action: string; actor_label?: string | null; at: string; object?: string | null; object_type?: string | null; object_id?: string | null }
export interface OrgMember { user_id: string; name: string; email: string; role: string; created_at: string; disabled?: boolean | number | string | null }
export interface OrgSource { id: string; name: string; kind: string; health?: string | null; state?: string | null; last_success_at?: string | null; last_error_at?: string | null }

export interface UserRow {
  id: string; name: string; email: string; created_at: string; disabled_at?: string | null;
  orgs?: { id: string; name: string; role: string }[]; is_platform_admin?: boolean | null; platform_role?: AdminRole | null; last_seen_at?: string | null; email_unverified?: number | boolean;
}
export interface PlatformAdminRow { user_id: string; email: string; name: string; role: AdminRole; created_at?: string; disabled_at?: string | null }

export interface JobRun { id: string; job: string; started_at: string; finished_at?: string | null; ok: boolean | number; summary?: unknown }
export interface SystemInfo {
  env?: string;
  jobs: JobRun[];
  d1: Record<string, number> | { table: string; rows: number }[];
  failing_imports: { id?: string; org?: string | { id: string; name: string }; org_id?: string; org_name?: string; source?: string | { id: string; name: string }; error?: string | null; at: string }[];
  late_sources: { org?: string | { id: string; name: string }; org_id?: string; org_name?: string; source?: string | { id: string; name: string }; last_success_at?: string | null; expected_interval_hours?: number | null }[];
  notifications?: DispatcherHealth | null; // S5
}

/** S5 notification dispatcher health (read-only). */
export interface DispatcherHealth {
  events_pending: number; oldest_pending_at: string | null; deliveries: Record<string, number>;
  channels: { id: string; org: { id: string; name: string }; kind: string; status: string; failure_count: number; last_error: string | null; disabled_reason: string | null; updated_at: string }[];
}

export const PLATFORM_ACTIONS = [
  'admin.login', 'admin.login_failed', 'admin.logout',
  'org.approve', 'org.reject', 'org.suspend', 'org.reactivate', 'org.plan_set', 'org.limits_set',
  'user.disable', 'user.enable', 'user.sessions_revoke', 'admin.grant', 'admin.revoke',
] as const;

/** `{id,name}` or a bare string → display name. */
export function nameOf(x: string | { id?: string; name: string } | null | undefined): string {
  if (!x) return '—';
  return typeof x === 'string' ? x : x.name;
}
export function idOf(x: string | { id?: string; name: string } | null | undefined): string | undefined {
  return x && typeof x !== 'string' ? x.id : undefined;
}
export function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true' || (typeof v === 'string' && v.length > 0 && v !== '0' && v !== 'false');
}
export function parseJson<T>(v: T | string | null | undefined): T | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v) as T; } catch { return null; }
}
