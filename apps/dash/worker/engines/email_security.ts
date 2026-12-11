// L0 engine: email authentication posture of a domain (SPF, DMARC, MX, MTA-STS, TLS-RPT, DKIM).
// DNS only, plus one HTTPS GET of the MTA-STS policy on mta-sts.<domain> (in allow_hosts).
import type { EngineContext, EngineFinding, EngineInput, EngineManifest, EngineResult, RefItem, WorkerEngine } from './types';
import { bi } from './types';

export const manifest: EngineManifest = {
  id: 'email_security',
  name: 'Email authentication (SPF/DMARC/DKIM/MTA-STS)',
  version: '1.0.0',
  category: 'EMAIL',
  tier: 'L0',
  execution: 'WORKER',
  capabilities: ['spf', 'dmarc', 'mx', 'mta_sts', 'tls_rpt', 'dkim'],
  asset_types: ['DOMAIN'],
  requires: { ownership: true, scope: true, consent: false, credentials: false },
  risk: 'LOW',
  destructive: false,
  config_schema: { type: 'object', properties: { dkim_selectors: { type: 'array', items: { type: 'string', pattern: '^[a-z0-9._-]{1,63}$' }, maxItems: 10 } } },
  input_schema: { type: 'object', required: ['host'], properties: { host: { type: 'string' } } },
  output_schema: 'noospire.engine-result/v1',
  timeout_s: 60,
  rate_limit: { rps: 5, max_requests: 60 },
  concurrency: { per_org: 2, global: 20 },
  health: { probe: 'builtin' },
  docs: {
    vi: 'Kiểm tra bản ghi DNS chống giả mạo email: SPF, DMARC, MX, MTA-STS (gồm tệp chính sách), TLS-RPT và DKIM cho các selector doanh nghiệp khai báo (cài đặt `dkim_selectors`).',
    en: 'Checks DNS records that prevent email spoofing: SPF, DMARC, MX, MTA-STS (incl. the policy file), TLS-RPT and DKIM for org-configured selectors (setting `dkim_selectors`).',
    upstream: 'https://www.rfc-editor.org/rfc/rfc7489',
  },
  normalization: { fingerprint: 'rule_id + domain (+ selector)' },
};

const SPOOF: RefItem = { type: 'CWE', value: 'CWE-290' };
const url = (u: string): RefItem => ({ type: 'URL', value: u });

export function txt(answers: { data: string }[]): string[] {
  return answers.map((a) => (a.data.match(/"((?:[^"\\]|\\.)*)"/g) ?? [a.data]).map((q) => q.replace(/^"|"$/g, '')).join(''));
}

/** Rough count of DNS-querying SPF terms (include, a, mx, ptr, exists, redirect). Not recursive. */
export function spfLookupTerms(spf: string): number {
  return spf.split(/\s+/).filter((t) => /^[+?~-]?(include:|a\b|a:|a\/|mx\b|mx:|mx\/|ptr|exists:|redirect=)/i.test(t)).length;
}

export async function run(input: EngineInput, ctx: EngineContext): Promise<EngineResult> {
  const started = Date.now();
  const d = input.host;
  const findings: EngineFinding[] = [];
  const covered: string[] = [];
  const add = (f: Omit<EngineFinding, 'fingerprint' | 'category' | 'confidence'> & { key?: string; confidence?: EngineFinding['confidence'] }) =>
    findings.push({ confidence: 'HIGH', ...f, category: 'EMAIL', fingerprint: `email_security:${f.rule_id}:${d}${f.key ? `:${f.key}` : ''}` });
  const rec = (name: string, type: string, values: string[]) => ({ kind: 'DNS_RECORD' as const, data: { name, type, values: values.slice(0, 10).map((v) => v.slice(0, 500)) } });

  const [txtRoot, mx, dmarcR] = await Promise.all([ctx.dns(d, 'TXT'), ctx.dns(d, 'MX'), ctx.dns(`_dmarc.${d}`, 'TXT')]);
  if (txtRoot.status === 3) {
    return { status: 'FAILED', summary: { error: 'nxdomain', retryable: false, requests: ctx.requests(), duration_ms: Date.now() - started }, findings: [] };
  }
  if ([txtRoot.status, mx.status, dmarcR.status].some((s) => s !== 0 && s !== 3)) {
    return { status: 'FAILED', summary: { error: 'dns_servfail', retryable: true, requests: ctx.requests(), duration_ms: Date.now() - started }, findings: [] };
  }
  const hasMx = mx.answers.length > 0 && !mx.answers.every((a) => /^0\s+\.$/.test(a.data.trim()));

  // ---- SPF ----
  covered.push('spf_missing', 'spf_multiple', 'spf_pass_all', 'spf_neutral_all', 'spf_too_many_lookups');
  const spfs = txt(txtRoot.answers).filter((v) => /^v=spf1(\s|$)/i.test(v));
  if (spfs.length === 0) {
    add({ rule_id: 'spf_missing', severity: 'MEDIUM', location: d, refs: [SPOOF, url('https://www.rfc-editor.org/rfc/rfc7208')],
      title: 'Tên miền chưa có bản ghi SPF',
      description: bi('Không có SPF, máy chủ nhận thư không biết máy chủ nào được phép gửi thư thay mặt tên miền, nên dễ bị giả mạo người gửi.',
        'Without SPF, receivers cannot tell which servers may send mail for this domain, which makes sender spoofing easier.'),
      recommendation: hasMx
        ? bi('Thêm bản ghi TXT `v=spf1 include:<nhà cung cấp email> -all` liệt kê đúng các dịch vụ gửi thư của bạn.', 'Publish `v=spf1 include:<your mail provider> -all` listing exactly the services that send your mail.')
        : bi('Tên miền không nhận thư: thêm `v=spf1 -all` để tuyên bố không gửi thư.', 'The domain receives no mail: publish `v=spf1 -all` to state it never sends mail.'),
      evidence: [rec(d, 'TXT', txt(txtRoot.answers))] });
  } else if (spfs.length > 1) {
    add({ rule_id: 'spf_multiple', severity: 'MEDIUM', location: d, refs: [SPOOF, url('https://www.rfc-editor.org/rfc/rfc7208#section-4.5')],
      title: 'Có nhiều bản ghi SPF (SPF không hợp lệ)',
      description: bi('Theo RFC 7208, nhiều bản ghi v=spf1 khiến kết quả là lỗi (permerror) và nhiều máy nhận bỏ qua SPF.', 'Per RFC 7208 multiple v=spf1 records cause a permerror, and many receivers then ignore SPF.'),
      recommendation: bi('Gộp tất cả vào một bản ghi SPF duy nhất.', 'Merge them into a single SPF record.'), evidence: [rec(d, 'TXT', spfs)] });
  } else {
    const spf = spfs[0];
    const all = /(^|\s)([+?~-]?)all(\s|$)/i.exec(spf);
    const q = all ? all[2] || '+' : null;
    if (q === '+') add({ rule_id: 'spf_pass_all', severity: 'HIGH', location: d, refs: [SPOOF, url('https://www.rfc-editor.org/rfc/rfc7208')],
      title: 'SPF cho phép mọi máy chủ gửi thư (+all)',
      description: bi('`+all` nghĩa là bất kỳ ai trên Internet cũng vượt qua SPF khi gửi thư dưới tên miền này.', '`+all` lets anyone on the Internet pass SPF when sending as this domain.'),
      recommendation: bi('Đổi `+all` thành `-all` (hoặc `~all` trong giai đoạn chuyển tiếp).', 'Change `+all` to `-all` (or `~all` during a transition).'), evidence: [rec(d, 'TXT', [spf])] });
    else if (q === '?') add({ rule_id: 'spf_neutral_all', severity: 'LOW', location: d, refs: [SPOOF],
      title: 'SPF kết thúc bằng ?all (trung lập)',
      description: bi('`?all` không yêu cầu máy nhận xử lý thư giả mạo khác đi.', '`?all` does not ask receivers to treat spoofed mail any differently.'),
      recommendation: bi('Dùng `-all` hoặc `~all` khi đã liệt kê đủ nguồn gửi thư.', 'Use `-all` or `~all` once all senders are listed.'), evidence: [rec(d, 'TXT', [spf])] });
    const n = spfLookupTerms(spf);
    if (n > 10) add({ rule_id: 'spf_too_many_lookups', severity: 'MEDIUM', confidence: 'MEDIUM', location: d, refs: [SPOOF, url('https://www.rfc-editor.org/rfc/rfc7208#section-4.6.4')],
      title: 'SPF có thể vượt giới hạn 10 lần tra cứu DNS',
      description: bi(`Ước tính ${n} cơ chế cần tra cứu DNS ở cấp đầu (chưa tính include lồng nhau); quá 10 sẽ làm SPF lỗi.`, `About ${n} DNS-querying terms at the top level (nested includes not counted); more than 10 makes SPF fail.`),
      recommendation: bi('Gỡ các include không dùng hoặc gộp dải IP trực tiếp (ip4:/ip6:).', 'Remove unused includes or list IP ranges directly (ip4:/ip6:).'), evidence: [rec(d, 'TXT', [spf])] });
  }

  // ---- DMARC ----
  covered.push('dmarc_missing', 'dmarc_p_none', 'dmarc_no_rua');
  const dmarcs = txt(dmarcR.answers).filter((v) => /^v=DMARC1/i.test(v));
  if (!dmarcs.length) {
    add({ rule_id: 'dmarc_missing', severity: 'MEDIUM', location: `_dmarc.${d}`, refs: [SPOOF, url('https://www.rfc-editor.org/rfc/rfc7489')],
      title: 'Chưa có chính sách DMARC',
      description: bi('Không có DMARC, máy nhận không có hướng dẫn xử lý thư giả mạo tên miền và bạn không nhận được báo cáo.', 'Without DMARC receivers have no policy for mail spoofing this domain and you get no reports.'),
      recommendation: bi('Thêm TXT tại `_dmarc` với `v=DMARC1; p=none; rua=mailto:<hộp thư báo cáo>`, theo dõi báo cáo rồi nâng dần lên `p=quarantine` và `p=reject`.',
        'Publish `v=DMARC1; p=none; rua=mailto:<report mailbox>` at `_dmarc`, review reports, then move to `p=quarantine` and `p=reject`.'),
      evidence: [rec(`_dmarc.${d}`, 'TXT', txt(dmarcR.answers))] });
  } else {
    const v = dmarcs[0];
    const p = /(?:^|;)\s*p\s*=\s*(\w+)/i.exec(v)?.[1]?.toLowerCase();
    if (p === 'none' || !p) add({ rule_id: 'dmarc_p_none', severity: 'LOW', location: `_dmarc.${d}`, refs: [SPOOF],
      title: 'DMARC chỉ ở chế độ theo dõi (p=none)',
      description: bi('Chính sách p=none chỉ thu báo cáo, không yêu cầu chặn hay cách ly thư giả mạo.', 'p=none only collects reports and does not ask receivers to block or quarantine spoofed mail.'),
      recommendation: bi('Khi báo cáo cho thấy thư hợp lệ đều đạt SPF/DKIM, chuyển sang `p=quarantine` rồi `p=reject`.', 'Once reports show legitimate mail passes SPF/DKIM, move to `p=quarantine`, then `p=reject`.'),
      evidence: [rec(`_dmarc.${d}`, 'TXT', [v])] });
    if (!/(?:^|;)\s*rua\s*=/i.test(v)) add({ rule_id: 'dmarc_no_rua', severity: 'INFO', location: `_dmarc.${d}`, refs: [url('https://www.rfc-editor.org/rfc/rfc7489#section-7.2')],
      title: 'DMARC không nhận báo cáo tổng hợp (rua)',
      description: bi('Không có rua, bạn không biết ai đang gửi thư dưới tên miền của mình.', 'Without rua you cannot see who is sending mail as your domain.'),
      recommendation: bi('Thêm `rua=mailto:<hộp thư báo cáo>` vào bản ghi DMARC.', 'Add `rua=mailto:<report mailbox>` to the DMARC record.'), evidence: [rec(`_dmarc.${d}`, 'TXT', [v])] });
  }

  // ---- MTA-STS + TLS-RPT (only meaningful when the domain receives mail) ----
  covered.push('mta_sts_missing', 'mta_sts_policy_unreachable', 'mta_sts_testing', 'tlsrpt_missing');
  if (hasMx) {
    const [sts, rpt] = await Promise.all([ctx.dns(`_mta-sts.${d}`, 'TXT'), ctx.dns(`_smtp._tls.${d}`, 'TXT')]);
    const stsRec = txt(sts.answers).filter((v) => /^v=STSv1/i.test(v));
    if (!stsRec.length) {
      add({ rule_id: 'mta_sts_missing', severity: 'INFO', location: `_mta-sts.${d}`, refs: [{ type: 'CWE', value: 'CWE-319' }, url('https://www.rfc-editor.org/rfc/rfc8461')],
        title: 'Chưa bật MTA-STS',
        description: bi('Thư gửi đến tên miền có thể bị hạ cấp xuống không mã hoá giữa các máy chủ thư.', 'Mail to this domain can be downgraded to unencrypted transport between mail servers.'),
        recommendation: bi('Công bố TXT `_mta-sts` và tệp chính sách tại https://mta-sts.<tên miền>/.well-known/mta-sts.txt, bắt đầu với `mode: testing`.',
          'Publish the `_mta-sts` TXT record and a policy at https://mta-sts.<domain>/.well-known/mta-sts.txt, starting with `mode: testing`.'),
        evidence: [rec(`_mta-sts.${d}`, 'TXT', txt(sts.answers))] });
    } else {
      let body: string | null = null;
      try {
        const r = await ctx.fetch(`https://mta-sts.${d}/.well-known/mta-sts.txt`, { maxBytes: 16 * 1024, maxRedirects: 0 });
        body = r.status === 200 && !r.stoppedAt ? r.body : null;
      } catch { body = null; }
      if (!body || !/version:\s*STSv1/i.test(body)) {
        add({ rule_id: 'mta_sts_policy_unreachable', severity: 'LOW', location: `https://mta-sts.${d}/.well-known/mta-sts.txt`, refs: [url('https://www.rfc-editor.org/rfc/rfc8461#section-3.2')],
          title: 'Có bản ghi MTA-STS nhưng không tải được tệp chính sách',
          description: bi('Máy gửi thư sẽ bỏ qua MTA-STS khi không lấy được tệp chính sách hợp lệ qua HTTPS.', 'Senders ignore MTA-STS when the policy file cannot be fetched over HTTPS.'),
          recommendation: bi('Đảm bảo https://mta-sts.<tên miền>/.well-known/mta-sts.txt trả về 200 với chứng chỉ hợp lệ và nội dung `version: STSv1`.', 'Make https://mta-sts.<domain>/.well-known/mta-sts.txt return 200 with a valid certificate and `version: STSv1`.'),
          evidence: [rec(`_mta-sts.${d}`, 'TXT', stsRec)] });
      } else if (/mode:\s*testing/i.test(body)) {
        add({ rule_id: 'mta_sts_testing', severity: 'INFO', location: `https://mta-sts.${d}/.well-known/mta-sts.txt`, refs: [url('https://www.rfc-editor.org/rfc/rfc8461')],
          title: 'MTA-STS đang ở chế độ testing',
          description: bi('Chế độ testing chỉ báo cáo, chưa bắt buộc mã hoá.', 'Testing mode only reports and does not enforce encryption.'),
          recommendation: bi('Khi báo cáo TLS-RPT ổn định, đổi sang `mode: enforce`.', 'Switch to `mode: enforce` once TLS-RPT reports are clean.'),
          evidence: [{ kind: 'TEXT', data: { policy: body.slice(0, 1000) } }] });
      }
    }
    if (!txt(rpt.answers).some((v) => /^v=TLSRPTv1/i.test(v))) {
      add({ rule_id: 'tlsrpt_missing', severity: 'INFO', location: `_smtp._tls.${d}`, refs: [url('https://www.rfc-editor.org/rfc/rfc8460')],
        title: 'Chưa nhận báo cáo TLS-RPT',
        description: bi('Bạn sẽ không biết khi máy gửi thư gặp lỗi mã hoá với máy chủ thư của bạn.', 'You will not learn when senders hit TLS failures with your mail servers.'),
        recommendation: bi('Thêm TXT `_smtp._tls` với `v=TLSRPTv1; rua=mailto:<hộp thư báo cáo>`.', 'Publish `v=TLSRPTv1; rua=mailto:<report mailbox>` at `_smtp._tls`.'),
        evidence: [rec(`_smtp._tls.${d}`, 'TXT', txt(rpt.answers))] });
    }
  }

  // ---- DKIM (only selectors the org configured; selectors cannot be enumerated) ----
  const selectors = (input.config.dkim_selectors ?? []).filter((s) => /^[a-z0-9._-]{1,63}$/i.test(s)).slice(0, 10);
  if (selectors.length) covered.push('dkim_missing', 'dkim_weak_key');
  for (const sel of selectors) {
    const name = `${sel}._domainkey.${d}`;
    const r = await ctx.dns(name, 'TXT');
    const val = txt(r.answers).find((v) => /(^|;)\s*p=/i.test(v));
    if (!val) {
      add({ key: sel, rule_id: 'dkim_missing', severity: 'LOW', location: name, refs: [SPOOF, url('https://www.rfc-editor.org/rfc/rfc6376')],
        title: `Không tìm thấy khoá DKIM cho selector "${sel}"`,
        description: bi('Selector này được khai báo nhưng không có khoá công khai, thư ký bằng selector này sẽ không đạt DKIM.', 'The selector is configured but has no public key, so mail signed with it fails DKIM.'),
        recommendation: bi('Công bố khoá DKIM do nhà cung cấp email cấp, hoặc gỡ selector khỏi cài đặt nếu không dùng.', 'Publish the DKIM key from your mail provider, or remove the selector from settings if unused.'),
        evidence: [rec(name, 'TXT', txt(r.answers))] });
      continue;
    }
    const p = /(?:^|;)\s*p=([A-Za-z0-9+/=\s]*)/.exec(val)?.[1]?.replace(/\s/g, '') ?? '';
    const bytes = Math.floor((p.length * 3) / 4);
    if (p && /k=rsa|^(?!.*k=)/i.test(val) && bytes < 200) {
      add({ key: sel, rule_id: 'dkim_weak_key', severity: 'LOW', confidence: 'MEDIUM', location: name, refs: [{ type: 'CWE', value: 'CWE-326' }],
        title: `Khoá DKIM "${sel}" có thể ngắn hơn 2048 bit`,
        description: bi('Khoá RSA 1024 bit trở xuống được coi là yếu theo khuyến nghị hiện nay.', 'RSA keys of 1024 bits or less are considered weak by current guidance.'),
        recommendation: bi('Tạo khoá DKIM RSA 2048 bit (hoặc Ed25519 kèm RSA) và xoay khoá.', 'Rotate to a 2048-bit RSA DKIM key (or Ed25519 alongside RSA).'),
        evidence: [{ kind: 'DNS_RECORD', data: { name, type: 'TXT', key_bytes_estimate: bytes } }] });
    }
  }

  return { status: 'SUCCEEDED', summary: { requests: ctx.requests(), duration_ms: Date.now() - started, has_mx: hasMx, covered_rules: covered }, findings };
}

export const engine: WorkerEngine = { manifest, run };
