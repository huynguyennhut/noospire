// Engine adapter contract v1 (docs/ENGINE_CONTRACT.md) — TypeScript side. OWNER: orchestrator.
import type { SafeFetchResult, Resolver } from '../lib/net';
import type { Severity } from '../lib/types';

export type EngineCategory = 'DISCOVERY' | 'NETWORK' | 'WEB' | 'API' | 'EMAIL' | 'CLOUD' | 'SUPPLY_CHAIN';
export type EngineTier = 'L0' | 'L1' | 'L2';
export type Confidence = 'LOW' | 'MEDIUM' | 'HIGH' | 'CONFIRMED';

export interface EngineManifest {
  id: string;
  name: string;
  version: string;
  category: EngineCategory;
  tier: EngineTier;
  execution: 'WORKER' | 'RUNNER';
  capabilities: string[];
  asset_types: string[];
  requires: { ownership: boolean; scope: boolean; consent: boolean; credentials: boolean };
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  destructive: false;
  config_schema: Record<string, unknown>;
  input_schema: Record<string, unknown>;
  output_schema: 'noospire.engine-result/v1';
  timeout_s: number;
  rate_limit: { rps: number; max_requests: number };
  concurrency: { per_org: number; global: number };
  health: { probe: string };
  docs: { vi: string; en: string; upstream?: string };
  normalization: { severity_map?: Record<string, string>; fingerprint: string; confidence_map?: Record<string, string> };
}

/** Job input built by the orchestrator. Engines never choose their target. */
export interface EngineInput {
  target_url: string | null;
  host: string;
  asset_type: string;
  allow_hosts: string[];
  resolved_policy: 'public_only';
  limits: { max_requests: number; max_minutes: number; rps: number };
  config: { dkim_selectors?: string[]; /** ct_discovery: hostnames already in the org inventory. */ known_hosts?: string[] };
}

export interface RefItem { type: 'CWE' | 'CVE' | 'OWASP' | 'URL'; value: string }
export interface EvidenceItem { kind: 'HTTP_EXCHANGE' | 'DNS_RECORD' | 'TLS_CERT' | 'HEADER' | 'TEXT'; data: Record<string, unknown> }

export interface EngineFinding {
  fingerprint: string;
  rule_id: string;
  title: string;
  description?: string;
  category: string;
  severity: Severity;
  confidence: Confidence;
  location?: string | null;
  refs: RefItem[];
  recommendation?: string;
  evidence: EvidenceItem[];
}

export interface EngineResult {
  status: 'SUCCEEDED' | 'FAILED';
  summary: Record<string, unknown> & {
    requests?: number; duration_ms?: number;
    /** Rule ids that were fully evaluated. Rescan verification only closes findings whose rule is listed. */
    covered_rules?: string[];
    /** FAILED results: false = do not retry (bad input / unsafe target). */
    retryable?: boolean;
    error?: string;
  };
  findings: EngineFinding[];
}

export interface DnsLookup { status: number; ad: boolean; answers: { name: string; type: number; TTL: number; data: string }[] }

export interface EngineContext {
  /** safeFetch restricted to the job's allow_hosts (optionally narrowed). Counts against the request budget. */
  fetch(url: string, o?: { method?: 'GET' | 'HEAD'; maxBytes?: number; timeoutMs?: number; maxRedirects?: number }): Promise<SafeFetchResult>;
  /** DoH lookup with status + AD flag (DNSSEC). Any record type name (A, TXT, CAA, DS, SOA, …). */
  dns(name: string, type: string, o?: { dnssec?: boolean }): Promise<DnsLookup>;
  resolve: Resolver;
  requests(): number;
  deadline: number;
}

export interface WorkerEngine {
  manifest: EngineManifest;
  run(input: EngineInput, ctx: EngineContext): Promise<EngineResult>;
}

/** VI primary, EN appended (stored text; UI shows it as-is). */
export const bi = (vi: string, en: string) => `${vi}\n\nEN: ${en}`;

export class BudgetExceeded extends Error {
  constructor() { super('request_budget_exceeded'); }
}
