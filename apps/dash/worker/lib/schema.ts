// OWNER: ingest agent. The "noospire.findings/v1" ingestion document: zod validator + JSON Schema.
// Keep FindingsDocSchema and FINDINGS_JSON_SCHEMA in sync.
import { z } from 'zod';
import { SEVERITIES, type Severity } from './types';

export const FINDINGS_SCHEMA_ID = 'noospire.findings/v1';
export const MAX_FINDINGS_PER_IMPORT = 5000;

const sev = z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
  z.enum(SEVERITIES as [Severity, ...Severity[]]));
const optStr = (max: number) => z.string().trim().max(max).nullish();
const isoDate = z.string().datetime({ offset: true });

export const FindingItemSchema = z.object({
  id: z.string().trim().min(1).max(256).nullish(),
  rule_id: optStr(256),
  title: z.string().trim().min(1).max(500),
  severity: sev,
  location: optStr(2000),
  cve: z.string().trim().regex(/^CVE-\d{4}-\d{4,}$/i, 'Expected CVE-YYYY-NNNN').nullish(),
  cvss: z.number().min(0).max(10).nullish(),
  kev: z.boolean().nullish(),
  intel_source: optStr(100),
  intel_updated_at: isoDate.nullish(),
  evidence: z.string().max(20000).nullish(),
  recommendation: z.string().max(8000).nullish(),
});

export const FindingsDocSchema = z.object({
  schema: z.literal(FINDINGS_SCHEMA_ID),
  asset: z.string().trim().min(1).max(500),
  project: z.string().trim().min(1).max(100).nullish(),
  generated_at: isoDate.nullish(),
  tool: z.object({ name: z.string().trim().min(1).max(100), version: z.string().trim().max(50).nullish() }).nullish(),
  findings: z.array(FindingItemSchema),
});

export type FindingItem = z.infer<typeof FindingItemSchema>;
export type FindingsDoc = z.infer<typeof FindingsDocSchema>;

const nullable = (t: Record<string, unknown>) => ({ ...t, type: [t.type as string, 'null'] });

/** JSON Schema (draft 2020-12) served at GET /api/ingest/v1/schema. */
export const FINDINGS_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://dash.noospire.workers.dev/api/ingest/v1/schema',
  title: 'Noospire findings document v1',
  description: 'POST /api/ingest/v1/findings with Authorization: Bearer nst_… and an Idempotency-Key header. Max 5 MB, max 5000 findings.',
  type: 'object',
  required: ['schema', 'asset', 'findings'],
  properties: {
    schema: { const: FINDINGS_SCHEMA_ID },
    asset: { type: 'string', minLength: 1, maxLength: 500, description: 'Asset id (ast_…) or asset identifier inside the token\'s projects' },
    project: nullable({ type: 'string', maxLength: 100, description: 'Project id (prj_…) or key; disambiguates asset identifiers' }),
    generated_at: nullable({ type: 'string', format: 'date-time' }),
    tool: {
      type: ['object', 'null'],
      required: ['name'],
      properties: { name: { type: 'string', minLength: 1, maxLength: 100 }, version: nullable({ type: 'string', maxLength: 50 }) },
    },
    findings: {
      type: 'array',
      maxItems: MAX_FINDINGS_PER_IMPORT,
      items: {
        type: 'object',
        required: ['title', 'severity'],
        properties: {
          id: nullable({ type: 'string', minLength: 1, maxLength: 256, description: 'Tool-stable id; used as fingerprint when present' }),
          rule_id: nullable({ type: 'string', maxLength: 256 }),
          title: { type: 'string', minLength: 1, maxLength: 500 },
          severity: { type: 'string', enum: SEVERITIES },
          location: nullable({ type: 'string', maxLength: 2000 }),
          cve: nullable({ type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$' }),
          cvss: nullable({ type: 'number', minimum: 0, maximum: 10 }),
          kev: nullable({ type: 'boolean' }),
          intel_source: nullable({ type: 'string', maxLength: 100 }),
          intel_updated_at: nullable({ type: 'string', format: 'date-time' }),
          evidence: nullable({ type: 'string', maxLength: 20000, description: 'Redacted server-side before storage' }),
          recommendation: nullable({ type: 'string', maxLength: 8000 }),
        },
      },
    },
  },
} as const;
