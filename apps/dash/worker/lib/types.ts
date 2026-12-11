// Shared types for the Worker. Owned by the scaffold; extend, don't rename.
import type { Context } from 'hono';

export interface Env {
  DB: D1Database;
  /** Private R2 bucket; optional — without it reports are stored in D1 (lib/report-store.ts). */
  REPORTS?: R2Bucket;
  ASSETS: Fetcher;
  APP_ENV: 'demo' | 'staging' | 'production';
  ALLOW_DEMO_SEED: string;
  COOKIE_SECURE: string;
  /** dash only: 'true' lets anyone register an org (it starts PENDING). */
  ALLOW_SIGNUP?: string;
  /** Secret (wrangler secret put DATA_KEY): base64 32-byte AES-GCM key for encrypted columns. */
  DATA_KEY?: string;
  /** Secret, same value on the tenant and admin Workers: encrypts values both must read (lib/crypto.ts encryptShared). */
  DATA_KEY_SHARED?: string;
  /** Public base URLs used in emails/OAuth callbacks. */
  DASH_URL?: string;
  ADMIN_URL?: string;
  /** Mail: 'outbox' (default, nothing leaves) | 'resend' | 'cloudflare'. */
  MAIL_PROVIDER?: string;
  MAIL_FROM?: string;
  RESEND_API_KEY?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Additive (identity): 'true' relaxes admin MFA/step-up, honoured ONLY when APP_ENV === 'demo'. */
  ADMIN_MFA_OPTIONAL?: string;
  /** AI (S6): platform Claude key (secret); orgs may bring their own. */
  ANTHROPIC_API_KEY?: string;
  /** AI (S6): optional https base URL of an Anthropic-compatible gateway for the PLATFORM key (secret/var). */
  ANTHROPIC_BASE_URL?: string;
  /** Model name for the PLATFORM key (platform setting; gateways use their own names). */
  AI_MODEL?: string;
  /** Additive (orchestrator): 'true' routes Worker engines' DNS + HTTP to a local mock. Honoured ONLY when APP_ENV=demo. */
  ENGINE_TEST_MOCK?: string;
  /** Base URL of the local engine mock (default http://127.0.0.1:8899). Demo only. */
  ENGINE_TEST_MOCK_URL?: string;
  /** Additive (intel, S4): NVD API 2.0 key (secret, optional). Without it NVD enrichment is skipped. */
  NVD_API_KEY?: string;
  /** Additive (intel, S4): 'true' enables feed sync on cron in demo; 'off' disables it everywhere (default: on outside demo). */
  INTEL_FEEDS?: string;
  /** Additive (S5 notifications): Telegram bot token (secret), webhook secret-token (secret), bot @username (var). */
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_BOT_USERNAME?: string;
}

/** Display: Owner, Administrator, Security Analyst, Remediation Engineer (project-scoped), Viewer, Billing Manager. */
export type Role = 'OWNER' | 'ADMIN' | 'ANALYST' | 'ENGINEER' | 'AUDITOR' | 'BILLING';
export const ROLES: Role[] = ['OWNER', 'ADMIN', 'ANALYST', 'ENGINEER', 'AUDITOR', 'BILLING'];

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
export const SEVERITIES: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];

export type FindingStatus =
  | 'NEW' | 'CONFIRMED' | 'IN_PROGRESS' | 'PENDING_VERIFICATION' | 'RESOLVED' | 'FALSE_POSITIVE' | 'RISK_ACCEPTED';
export const OPEN_STATUSES: FindingStatus[] = ['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION'];

// Additive (assets, round 3): DOMAIN/SUBDOMAIN/IP_ADDRESS/CERTIFICATE (migration 0005 CHECK).
export type AssetType = 'WEB' | 'API' | 'MOBILE_APP' | 'REPOSITORY' | 'CONTAINER' | 'SERVER'
  | 'DOMAIN' | 'SUBDOMAIN' | 'IP_ADDRESS' | 'CERTIFICATE';
export const ASSET_TYPES: AssetType[] = ['WEB', 'API', 'MOBILE_APP', 'REPOSITORY', 'CONTAINER', 'SERVER',
  'DOMAIN', 'SUBDOMAIN', 'IP_ADDRESS', 'CERTIFICATE'];

export interface SessionUser { id: string; email: string; name: string; locale: string }

/** Tenant context resolved from the authenticated session + membership (never from the client). */
export interface OrgContext {
  orgId: string;
  role: Role;
  /** null = every project in the org; otherwise the only project ids this member may touch. */
  projectIds: string[] | null;
  settings: OrgSettings;
  status: OrgStatus;
  plan: string;
  limits: OrgLimits;
}

export type OrgStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';
export interface OrgLimits { max_assets: number; max_members: number; max_projects: number; max_import_mb: number; max_reports_per_day: number;
  /** Additive (orchestrator): scan runs per UTC day. */
  max_scans_per_day: number;
  /** Additive (AI, S6): Claude tokens (input + output + cache) per UTC calendar month. */
  ai_tokens_per_month: number;
  /** Set by the platform administrator: evidence may be kept and reported unmasked (passwords, tokens, cookies). */
  evidence_unmasked?: boolean }
/** Defaults for orgs whose `limits` JSON omits a key (STANDARD plan). Admin can override per org. */
export const DEFAULT_LIMITS: OrgLimits = { max_assets: 500, max_members: 50, max_projects: 50, max_import_mb: 5, max_reports_per_day: 50, max_scans_per_day: 20, ai_tokens_per_month: 200_000 };

export interface OrgSettings {
  criticality_levels?: { key: string; label: string; weight: number }[];
  auditor_can_export?: boolean;
  asset_groups_label?: string;
  default_due_days?: Partial<Record<Severity, number>>;
}

/** Actor for ingestion via a source token (no user session). */
export interface TokenActor { tokenId: string; prefix: string; orgId: string; sourceId: string; projectIds: string[];
  /** Additive (tenant agent): ingestion byte cap from the org plan (min with the 5 MB hard cap). */
  maxImportBytes?: number }

export type Vars = {
  user: SessionUser;
  sessionId: string;
  org: OrgContext;
  tokenActor: TokenActor;
};

export type AppEnv = { Bindings: Env; Variables: Vars };
export type Ctx = Context<AppEnv>;
