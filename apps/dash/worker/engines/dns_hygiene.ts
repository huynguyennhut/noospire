// L0 engine: DNS hygiene — CAA, NS redundancy, DNSSEC (AD flag), dangling CNAME hint.
import type { EngineContext, EngineFinding, EngineInput, EngineManifest, EngineResult, WorkerEngine } from './types';
import { bi } from './types';

export const manifest: EngineManifest = {
  id: 'dns_hygiene',
  name: 'DNS hygiene (CAA, DNSSEC, NS, dangling CNAME)',
  version: '1.0.0',
  category: 'NETWORK',
  tier: 'L0',
  execution: 'WORKER',
  capabilities: ['caa', 'ns', 'dnssec', 'dangling_cname'],
  asset_types: ['DOMAIN', 'SUBDOMAIN', 'WEB', 'API'],
  requires: { ownership: true, scope: true, consent: false, credentials: false },
  risk: 'LOW',
  destructive: false,
  config_schema: { type: 'object', properties: {} },
  input_schema: { type: 'object', required: ['host'], properties: { host: { type: 'string' } } },
  output_schema: 'noospire.engine-result/v1',
  timeout_s: 45,
  rate_limit: { rps: 5, max_requests: 30 },
  concurrency: { per_org: 2, global: 20 },
  health: { probe: 'builtin' },
  docs: {
    vi: 'Chỉ truy vấn DNS công khai: CAA (giới hạn nơi cấp chứng chỉ), số máy chủ tên, DNSSEC và bản ghi CNAME trỏ tới dịch vụ đám mây đã bị xoá (nguy cơ chiếm tên miền con).',
    en: 'Public DNS queries only: CAA (which CAs may issue), name server count, DNSSEC and CNAMEs pointing at deleted cloud resources (subdomain takeover risk).',
    upstream: 'https://www.rfc-editor.org/rfc/rfc8659',
  },
  normalization: { fingerprint: 'rule_id + host' },
};

/** Suffixes of services where a dangling CNAME can commonly be claimed by someone else. */
export const TAKEOVER_SUFFIXES = ['.s3.amazonaws.com', '.s3-website-us-east-1.amazonaws.com', '.elasticbeanstalk.com', '.cloudfront.net', '.herokuapp.com',
  '.herokudns.com', '.azurewebsites.net', '.cloudapp.net', '.cloudapp.azure.com', '.trafficmanager.net', '.blob.core.windows.net', '.azureedge.net',
  '.github.io', '.ghost.io', '.netlify.app', '.pantheonsite.io', '.myshopify.com', '.surge.sh', '.bitbucket.io', '.wordpress.com', '.fly.dev', '.vercel.app'];

const strip = (s: string) => s.trim().toLowerCase().replace(/\.$/, '');

/** Registrable-ish zone: for SUBDOMAIN/WEB hosts the parent zone holds CAA/NS. We walk up until NS answers. */
async function zoneOf(host: string, ctx: EngineContext): Promise<{ zone: string; ns: string[] }> {
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join('.');
    const r = await ctx.dns(name, 'NS');
    if (r.answers.length) return { zone: name, ns: r.answers.map((a) => strip(a.data)) };
  }
  return { zone: host, ns: [] };
}

export async function run(input: EngineInput, ctx: EngineContext): Promise<EngineResult> {
  const started = Date.now();
  const host = input.host;
  const findings: EngineFinding[] = [];
  const covered: string[] = [];
  const add = (f: Omit<EngineFinding, 'fingerprint' | 'category'>) => findings.push({ ...f, category: 'NETWORK', fingerprint: `dns_hygiene:${f.rule_id}:${host}` });
  const rec = (name: string, type: string, values: string[], extra: Record<string, unknown> = {}) =>
    ({ kind: 'DNS_RECORD' as const, data: { name, type, values: values.slice(0, 10), ...extra } });

  const a = await ctx.dns(host, 'A', { dnssec: true });
  if (a.status !== 0 && a.status !== 3) return { status: 'FAILED', summary: { error: 'dns_servfail', retryable: true, requests: ctx.requests() }, findings: [] };

  // Dangling CNAME (checked first: an NXDOMAIN host may be exactly the dangling case).
  covered.push('dangling_cname');
  const cn = await ctx.dns(host, 'CNAME');
  const target = cn.answers[0] ? strip(cn.answers[0].data) : null;
  if (target && TAKEOVER_SUFFIXES.some((s) => target.endsWith(s))) {
    const t = await ctx.dns(target, 'A');
    if (t.status === 3) {
      add({ rule_id: 'dangling_cname', severity: 'MEDIUM', confidence: 'MEDIUM', location: host, refs: [{ type: 'CWE', value: 'CWE-284' }, { type: 'OWASP', value: 'A02:2025' }],
        title: 'CNAME có thể đang trỏ tới dịch vụ đã bị xoá (nguy cơ chiếm tên miền con)',
        description: bi(`${host} trỏ CNAME tới ${target}, nhưng tên đích không còn tồn tại (NXDOMAIN). Với một số nhà cung cấp, người khác có thể đăng ký lại tên này và phục vụ nội dung dưới tên miền của bạn.`,
          `${host} has a CNAME to ${target}, which no longer exists (NXDOMAIN). On some providers someone else could claim that name and serve content on your domain.`),
        recommendation: bi('Xác nhận tài nguyên đích đã bị xoá; nếu đúng, gỡ bản ghi CNAME hoặc tạo lại tài nguyên dưới tài khoản của bạn.', 'Confirm the target resource was deleted; if so, remove the CNAME or recreate the resource in your own account.'),
        evidence: [rec(host, 'CNAME', [target]), rec(target, 'A', [], { status: 'NXDOMAIN' })] });
    }
  }
  if (a.status === 3 && !target) {
    return { status: 'FAILED', summary: { error: 'nxdomain', retryable: false, requests: ctx.requests(), covered_rules: covered }, findings };
  }

  const { zone, ns } = await zoneOf(host, ctx);

  covered.push('ns_single');
  if (ns.length === 1) {
    add({ rule_id: 'ns_single', severity: 'LOW', confidence: 'HIGH', location: zone, refs: [{ type: 'URL', value: 'https://www.rfc-editor.org/rfc/rfc1034#section-4.1' }],
      title: 'Vùng DNS chỉ có một máy chủ tên',
      description: bi('Nếu máy chủ tên duy nhất gặp sự cố, toàn bộ tên miền sẽ không phân giải được.', 'If the single name server fails, the whole domain stops resolving.'),
      recommendation: bi('Dùng ít nhất hai máy chủ tên ở các mạng khác nhau (nhà cung cấp DNS thường cấp sẵn).', 'Use at least two name servers on different networks (DNS providers usually assign several).'),
      evidence: [rec(zone, 'NS', ns)] });
  }

  covered.push('caa_missing');
  // CAA is inherited down the tree: check host, then each parent up to the zone.
  let caa: string[] = [];
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1 && !caa.length; i++) {
    const name = labels.slice(i).join('.');
    caa = (await ctx.dns(name, 'CAA')).answers.map((x) => x.data);
    if (name === zone) break;
  }
  if (!caa.length) {
    add({ rule_id: 'caa_missing', severity: 'INFO', confidence: 'HIGH', location: zone, refs: [{ type: 'CWE', value: 'CWE-295' }, { type: 'URL', value: 'https://www.rfc-editor.org/rfc/rfc8659' }],
      title: 'Chưa có bản ghi CAA',
      description: bi('Mọi doanh nghiệp cấp chứng chỉ đều có thể cấp chứng chỉ cho tên miền này. CAA giới hạn việc đó về các CA bạn dùng.', 'Any certificate authority may issue for this domain. CAA restricts issuance to the CAs you use.'),
      recommendation: bi('Thêm bản ghi CAA, ví dụ `0 issue "letsencrypt.org"`, cho đúng CA bạn đang dùng.', 'Add CAA records such as `0 issue "letsencrypt.org"` for the CAs you actually use.'),
      evidence: [rec(zone, 'CAA', [])] });
  }

  covered.push('dnssec_unsigned');
  const soa = await ctx.dns(zone, 'SOA', { dnssec: true });
  if (!soa.ad && !a.ad) {
    add({ rule_id: 'dnssec_unsigned', severity: 'INFO', confidence: 'MEDIUM', location: zone, refs: [{ type: 'CWE', value: 'CWE-350' }, { type: 'URL', value: 'https://www.rfc-editor.org/rfc/rfc4033' }],
      title: 'DNSSEC chưa được xác thực cho vùng này',
      description: bi('Trình phân giải không xác thực được chữ ký DNSSEC, nên câu trả lời DNS có thể bị giả mạo trên đường truyền. Nhiều tên miền chưa dùng DNSSEC; đây là khuyến nghị tăng cường.',
        'The resolver could not validate DNSSEC signatures, so DNS answers can be spoofed in transit. Many domains do not use DNSSEC; this is a hardening recommendation.'),
      recommendation: bi('Bật DNSSEC tại nhà cung cấp DNS và thêm bản ghi DS tại nhà đăng ký tên miền.', 'Enable DNSSEC at your DNS provider and add the DS record at your registrar.'),
      evidence: [rec(zone, 'SOA', [], { ad: false })] });
  }

  return { status: 'SUCCEEDED', summary: { requests: ctx.requests(), duration_ms: Date.now() - started, zone, ns_count: ns.length, covered_rules: covered }, findings };
}

export const engine: WorkerEngine = { manifest, run };
