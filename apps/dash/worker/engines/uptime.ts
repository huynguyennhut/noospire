// L0 engine: availability + latency. Produces a monitor sample in the job summary; a finding only when down.
import type { EngineInput, EngineContext, EngineManifest, EngineResult, WorkerEngine } from './types';
import { bi } from './types';

export const manifest: EngineManifest = {
  id: 'uptime',
  name: 'Availability and latency',
  version: '1.0.0',
  category: 'WEB',
  tier: 'L0',
  execution: 'WORKER',
  capabilities: ['http_status', 'latency'],
  asset_types: ['WEB', 'API', 'DOMAIN', 'SUBDOMAIN'],
  requires: { ownership: true, scope: true, consent: false, credentials: false },
  risk: 'LOW',
  destructive: false,
  config_schema: { type: 'object', properties: {} },
  input_schema: { type: 'object', required: ['host'], properties: { target_url: { type: ['string', 'null'] }, host: { type: 'string' } } },
  output_schema: 'noospire.engine-result/v1',
  timeout_s: 30,
  rate_limit: { rps: 1, max_requests: 3 },
  concurrency: { per_org: 4, global: 50 },
  health: { probe: 'builtin' },
  docs: {
    vi: 'Gửi một yêu cầu GET tới địa chỉ của tài sản, ghi lại mã trạng thái và độ trễ. Chỉ tạo phát hiện khi trang không phản hồi hoặc lỗi máy chủ (5xx).',
    en: 'Sends one GET to the asset address and records status and latency. Creates a finding only when the site is unreachable or returns a server error (5xx).',
  },
  normalization: { fingerprint: 'rule_id + host' },
};

export async function run(input: EngineInput, ctx: EngineContext): Promise<EngineResult> {
  const url = (() => { try { const u = new URL(input.target_url ?? ''); return u.hostname === input.host ? u.toString() : `https://${input.host}/`; } catch { return `https://${input.host}/`; } })();
  const t0 = Date.now();
  let status = 0; let error: string | null = null;
  try {
    const r = await ctx.fetch(url, { maxBytes: 4096, timeoutMs: 15_000 });
    status = r.stoppedAt ? (r.hops.at(-1)?.status ?? 0) : r.status;
  } catch (e) { error = e instanceof Error ? e.message.slice(0, 100) : 'error'; }
  const latency = Date.now() - t0;
  const down = status === 0 || status >= 500;
  const sample = { url, status, latency_ms: latency, up: !down, error };
  return {
    status: 'SUCCEEDED',
    summary: { requests: ctx.requests(), duration_ms: latency, monitor_sample: sample, covered_rules: ['site_down'] },
    findings: down ? [{
      fingerprint: `uptime:site_down:${input.host}`, rule_id: 'site_down', category: 'WEB', severity: 'MEDIUM', confidence: 'MEDIUM', location: url,
      refs: [{ type: 'CWE', value: 'CWE-400' }],
      title: status ? `Trang trả về lỗi máy chủ (HTTP ${status})` : 'Không kết nối được tới trang',
      description: bi('Tại thời điểm kiểm tra, trang không phục vụ được người dùng. Có thể là sự cố tạm thời.', 'At check time the site was not serving users. It may be a temporary outage.'),
      recommendation: bi('Kiểm tra máy chủ, nhật ký ứng dụng và cấu hình DNS/CDN; phát hiện sẽ được xác minh lại ở lần chạy sau.', 'Check the server, application logs and DNS/CDN configuration; the next run re-verifies this.'),
      evidence: [{ kind: 'HTTP_EXCHANGE', data: sample }],
    }] : [],
  };
}

export const engine: WorkerEngine = { manifest, run };
