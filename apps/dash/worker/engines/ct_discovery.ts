// L0 engine: Certificate Transparency discovery (crt.sh). Passive: one HTTPS GET to crt.sh, no traffic to the target.
// `ctNames()` is reusable by the discovery flow (assets agent); the engine reports names not yet in inventory.
import type { EngineContext, EngineInput, EngineManifest, EngineResult, WorkerEngine } from './types';
import { bi } from './types';

export const manifest: EngineManifest = {
  id: 'ct_discovery',
  name: 'Certificate Transparency discovery',
  version: '1.1.0',
  category: 'DISCOVERY',
  tier: 'L0',
  execution: 'WORKER',
  capabilities: ['ct_log_search'],
  asset_types: ['DOMAIN'],
  requires: { ownership: true, scope: true, consent: false, credentials: false },
  risk: 'LOW',
  destructive: false,
  config_schema: { type: 'object', properties: {} },
  input_schema: { type: 'object', required: ['host'], properties: { host: { type: 'string' } } },
  output_schema: 'noospire.engine-result/v1',
  timeout_s: 60,
  rate_limit: { rps: 1, max_requests: 4 },
  concurrency: { per_org: 1, global: 4 },
  health: { probe: 'builtin' },
  docs: {
    vi: 'Tra cứu nhật ký Certificate Transparency (crt.sh) để tìm tên miền con từng được cấp chứng chỉ nhưng chưa có trong danh mục tài sản. Không gửi lưu lượng tới hệ thống của bạn.',
    en: 'Searches Certificate Transparency logs (crt.sh) for subdomains that have had certificates issued but are not yet in the asset inventory. Sends no traffic to your systems.',
    upstream: 'https://crt.sh/',
  },
  normalization: { fingerprint: 'rule_id + domain' },
};

const NAME_RE = /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;

interface SpotterRow { dns_names?: string[] }
/** Certificate names from crt.sh, or Cert Spotter (same public CT logs) when crt.sh does not answer; it is often overloaded. */
async function ctRows(domain: string, ctx: EngineContext): Promise<{ name_value?: string }[]> {
  try {
    const r = await ctx.fetch(`https://crt.sh/?q=${encodeURIComponent(`%.${domain}`)}&output=json`, { maxBytes: 2 * 1024 * 1024, timeoutMs: 20_000, maxRedirects: 0 });
    if (r.status !== 200) throw new Error(`crtsh_http_${r.status}`);
    try { return JSON.parse(r.body) as { name_value?: string }[]; } catch { throw new Error('crtsh_bad_json'); }
  } catch {
    const r = await ctx.fetch(`https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(domain)}&include_subdomains=true&expand=dns_names`, { maxBytes: 2 * 1024 * 1024, timeoutMs: 20_000, maxRedirects: 0 });
    if (r.status !== 200) throw new Error(`ct_unavailable_${r.status}`);
    return (JSON.parse(r.body) as SpotterRow[]).map((x) => ({ name_value: (x.dns_names ?? []).join('\n') }));
  }
}

/** Unique hostnames under `domain` seen in CT (wildcards stripped, names outside the domain ignored), capped. */
export async function ctNames(domain: string, ctx: EngineContext, cap = 500): Promise<string[]> {
  const rows = await ctRows(domain, ctx);
  const out = new Set<string>();
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const raw of String(row.name_value ?? '').split(/\s+/)) {
      const n = raw.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
      if (n !== domain && n.endsWith(`.${domain}`) && NAME_RE.test(n)) out.add(n);
      if (out.size >= cap) return [...out];
    }
  }
  return [...out].sort();
}

export async function run(input: EngineInput, ctx: EngineContext): Promise<EngineResult> {
  const started = Date.now();
  const d = input.host;
  let names: string[];
  try { names = await ctNames(d, ctx); } catch (e) {
    return { status: 'FAILED', summary: { error: e instanceof Error ? e.message.slice(0, 100) : 'ct_error', retryable: true, requests: ctx.requests() }, findings: [] };
  }
  const known = new Set((input.config.known_hosts ?? []).map((h) => h.toLowerCase()));
  const unknown = names.filter((n) => !known.has(n));
  const findings = unknown.length ? [{
    fingerprint: `ct_discovery:unlisted:${d}`, rule_id: 'ct_unlisted_hosts', category: 'DISCOVERY', severity: 'INFO' as const, confidence: 'HIGH' as const,
    location: d, refs: [{ type: 'URL' as const, value: 'https://certificate.transparency.dev/' }],
    title: `${unknown.length} tên miền con trong nhật ký chứng chỉ chưa có trong danh mục tài sản`,
    description: bi('Các tên này từng được cấp chứng chỉ công khai. Tài sản không được theo dõi thường bị bỏ quên và không được vá.',
      'These names have had public certificates issued. Untracked assets are often forgotten and left unpatched.'),
    recommendation: bi('Chạy Khám phá tài sản để thêm các tên này vào danh sách chờ duyệt, rồi chọn tên nào thuộc phạm vi đánh giá.',
      'Run asset discovery to add these names for approval, then choose which ones are in assessment scope.'),
    evidence: [{ kind: 'TEXT' as const, data: { source: 'Certificate Transparency', total_seen: names.length, unlisted: unknown.slice(0, 100) } }],
  }] : [];
  return { status: 'SUCCEEDED', summary: { requests: ctx.requests(), duration_ms: Date.now() - started, seen: names.length, unlisted: unknown.length, covered_rules: ['ct_unlisted_hosts'] }, findings };
}

export const engine: WorkerEngine = { manifest, run };
