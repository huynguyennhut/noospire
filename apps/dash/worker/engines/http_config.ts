// L0 engine: HTTP security configuration (headers, cookies, HTTPS redirect, banner disclosure).
// Passive: 2–4 GET requests to the asset's own origin. Never stores bodies or cookie values.
import type { EngineContext, EngineFinding, EngineInput, EngineManifest, EngineResult, RefItem, WorkerEngine } from './types';
import { bi } from './types';
import { UnsafeTargetError } from '../lib/net';

export const manifest: EngineManifest = {
  id: 'http_config',
  name: 'HTTP security configuration',
  version: '1.0.0',
  category: 'WEB',
  tier: 'L0',
  execution: 'WORKER',
  capabilities: ['http_headers', 'cookies', 'https_redirect', 'banner'],
  asset_types: ['WEB', 'API', 'DOMAIN', 'SUBDOMAIN'],
  requires: { ownership: true, scope: true, consent: false, credentials: false },
  risk: 'LOW',
  destructive: false,
  config_schema: { type: 'object', properties: {} },
  input_schema: { type: 'object', required: ['host', 'allow_hosts'], properties: { target_url: { type: ['string', 'null'] }, host: { type: 'string' }, allow_hosts: { type: 'array' } } },
  output_schema: 'noospire.engine-result/v1',
  timeout_s: 60,
  rate_limit: { rps: 2, max_requests: 20 },
  concurrency: { per_org: 2, global: 20 },
  health: { probe: 'builtin' },
  docs: {
    vi: 'Đọc tiêu đề phản hồi của trang chủ qua HTTPS và HTTP: HSTS, CSP, chống clickjacking, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, thuộc tính cookie, chuyển hướng HTTP→HTTPS và lộ thông tin phiên bản máy chủ.',
    en: 'Reads response headers of the home page over HTTPS and HTTP: HSTS, CSP, clickjacking protection, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, cookie attributes, HTTP→HTTPS redirect and server version disclosure.',
    upstream: 'https://owasp.org/www-project-secure-headers/',
  },
  normalization: { fingerprint: 'rule_id + origin (+ cookie name)' },
};

export const RULES = ['hsts_missing', 'hsts_short', 'csp_missing', 'csp_unsafe_inline', 'clickjacking', 'xcto_missing', 'referrer_policy_missing',
  'permissions_policy_missing', 'cookie_insecure', 'cookie_no_httponly', 'cookie_no_samesite', 'http_no_redirect', 'banner_disclosure'] as const;

const A05: RefItem = { type: 'OWASP', value: 'A02:2025' };
const cwe = (n: number): RefItem => ({ type: 'CWE', value: `CWE-${n}` });

interface ParsedCookie { name: string; secure: boolean; httpOnly: boolean; sameSite: string | null }
export function parseSetCookie(raw: string): ParsedCookie {
  const parts = raw.split(';').map((p) => p.trim());
  const name = (parts[0] ?? '').split('=')[0].trim().slice(0, 100);
  const attrs = parts.slice(1).map((p) => p.toLowerCase());
  const ss = attrs.find((a) => a.startsWith('samesite='));
  return { name, secure: attrs.includes('secure'), httpOnly: attrs.includes('httponly'), sameSite: ss ? ss.split('=')[1] : null };
}

function setCookies(h: Headers): string[] {
  const anyH = h as Headers & { getSetCookie?: () => string[] };
  if (typeof anyH.getSetCookie === 'function') return anyH.getSetCookie();
  const v = h.get('set-cookie');
  return v ? [v] : [];
}

export async function run(input: EngineInput, ctx: EngineContext): Promise<EngineResult> {
  const started = Date.now();
  const host = input.host;
  const origin = `https://${host}`;
  const findings: EngineFinding[] = [];
  const add = (f: Omit<EngineFinding, 'fingerprint' | 'category'> & { key?: string }) =>
    findings.push({ ...f, category: 'WEB', fingerprint: `http_config:${f.rule_id}:${host}${f.key ? `:${f.key}` : ''}` });

  const targetPath = (() => {
    try { const u = new URL(input.target_url ?? origin); return u.hostname === host ? u.pathname + u.search : '/'; } catch { return '/'; }
  })();

  let https;
  try {
    https = await ctx.fetch(`${origin}${targetPath}`, { maxBytes: 64 * 1024 });
  } catch (e) {
    const unsafe = e instanceof UnsafeTargetError;
    return { status: 'FAILED', summary: { error: unsafe ? `unsafe_target:${e.code}` : 'https_unreachable', retryable: !unsafe, requests: ctx.requests(), duration_ms: Date.now() - started }, findings: [] };
  }
  const covered: string[] = [];
  if (https.stoppedAt || https.status === 0) {
    // Redirected off-scope (e.g. apex → third-party CDN host). Header checks are not attributable to this asset.
    return { status: 'SUCCEEDED', summary: { note: 'https_redirect_out_of_scope', stopped_at: https.stoppedAt?.url ?? null, covered_rules: [], requests: ctx.requests(), duration_ms: Date.now() - started }, findings: [] };
  }
  const h = https.headers;
  const loc = https.url;
  const ev = (header: string, observed: string | null) => ({ kind: 'HEADER' as const, data: { url: loc, status: https.status, header, observed } });

  // HSTS
  covered.push('hsts_missing', 'hsts_short');
  const hsts = h.get('strict-transport-security');
  if (!hsts) {
    add({ rule_id: 'hsts_missing', severity: 'LOW', confidence: 'HIGH', location: loc, refs: [cwe(319), A05],
      title: 'Thiếu HSTS (Strict-Transport-Security)',
      description: bi('Trình duyệt không được yêu cầu luôn dùng HTTPS cho tên miền này, nên lần truy cập đầu qua HTTP có thể bị hạ cấp trên mạng không tin cậy.',
        'Browsers are not told to always use HTTPS for this host, so a first visit over HTTP can be downgraded on an untrusted network.'),
      recommendation: bi('Thêm tiêu đề `Strict-Transport-Security: max-age=31536000; includeSubDomains` trên mọi phản hồi HTTPS sau khi chắc chắn mọi tên miền con đều hỗ trợ HTTPS.',
        'Send `Strict-Transport-Security: max-age=31536000; includeSubDomains` on every HTTPS response once all subdomains support HTTPS.'),
      evidence: [ev('strict-transport-security', null)] });
  } else {
    const m = /max-age\s*=\s*"?(\d+)/i.exec(hsts);
    const age = m ? Number(m[1]) : 0;
    if (age < 15552000) {
      add({ rule_id: 'hsts_short', severity: 'INFO', confidence: 'HIGH', location: loc, refs: [cwe(319), A05],
        title: 'HSTS có thời hạn ngắn (dưới 180 ngày)',
        description: bi(`max-age hiện là ${age} giây.`, `max-age is ${age} seconds.`),
        recommendation: bi('Tăng max-age lên ít nhất 15552000 (180 ngày), khuyến nghị 31536000 (1 năm).', 'Raise max-age to at least 15552000 (180 days); 31536000 (1 year) is recommended.'),
        evidence: [ev('strict-transport-security', hsts.slice(0, 300))] });
    }
  }

  // CSP
  covered.push('csp_missing', 'csp_unsafe_inline');
  const csp = h.get('content-security-policy');
  const ctype = (h.get('content-type') ?? '').toLowerCase();
  const isHtml = ctype.includes('text/html');
  if (!csp && isHtml) {
    add({ rule_id: 'csp_missing', severity: 'LOW', confidence: 'HIGH', location: loc, refs: [cwe(693), A05],
      title: 'Chưa có Content-Security-Policy',
      description: bi('Không có CSP, trình duyệt không có lớp phòng thủ bổ sung nếu trang bị chèn mã (XSS).', 'Without a CSP the browser has no second line of defence if script injection (XSS) occurs.'),
      recommendation: bi("Bắt đầu với CSP ở chế độ Content-Security-Policy-Report-Only, ví dụ `default-src 'self'; object-src 'none'; frame-ancestors 'self'`, theo dõi báo cáo rồi chuyển sang chế độ chặn.",
        "Start with a Content-Security-Policy-Report-Only policy such as `default-src 'self'; object-src 'none'; frame-ancestors 'self'`, review reports, then enforce."),
      evidence: [ev('content-security-policy', null)] });
  } else if (csp) {
    const script = /(?:^|;)\s*script-src([^;]*)/i.exec(csp)?.[1] ?? /(?:^|;)\s*default-src([^;]*)/i.exec(csp)?.[1] ?? '';
    if (/'unsafe-inline'/i.test(script) && !/'nonce-|'sha(256|384|512)-|'strict-dynamic'/i.test(script)) {
      add({ rule_id: 'csp_unsafe_inline', severity: 'INFO', confidence: 'HIGH', location: loc, refs: [cwe(693), A05],
        title: "CSP cho phép script nội tuyến ('unsafe-inline')",
        description: bi('Chính sách hiện tại cho phép mọi script nội tuyến nên giảm đáng kể tác dụng chống XSS.', 'The policy allows any inline script, which largely removes its XSS protection.'),
        recommendation: bi("Thay 'unsafe-inline' bằng nonce hoặc hash cho từng script cần thiết.", "Replace 'unsafe-inline' with per-script nonces or hashes."),
        evidence: [ev('content-security-policy', csp.slice(0, 1000))] });
    }
  }

  // Clickjacking
  covered.push('clickjacking');
  const xfo = h.get('x-frame-options');
  if (isHtml && !xfo && !(csp && /frame-ancestors/i.test(csp))) {
    add({ rule_id: 'clickjacking', severity: 'LOW', confidence: 'HIGH', location: loc, refs: [cwe(1021), A05],
      title: 'Trang có thể bị nhúng vào trang khác (clickjacking)',
      description: bi('Không có X-Frame-Options hay CSP frame-ancestors, nên trang web khác có thể nhúng trang này trong iframe để lừa người dùng bấm.',
        'Neither X-Frame-Options nor CSP frame-ancestors is set, so another site could frame this page to trick users into clicking.'),
      recommendation: bi("Thêm `Content-Security-Policy: frame-ancestors 'self'` (hoặc `X-Frame-Options: SAMEORIGIN`).", "Add `Content-Security-Policy: frame-ancestors 'self'` (or `X-Frame-Options: SAMEORIGIN`)."),
      evidence: [ev('x-frame-options', null)] });
  }

  covered.push('xcto_missing');
  if ((h.get('x-content-type-options') ?? '').toLowerCase().trim() !== 'nosniff') {
    add({ rule_id: 'xcto_missing', severity: 'INFO', confidence: 'HIGH', location: loc, refs: [cwe(693), A05],
      title: 'Thiếu X-Content-Type-Options: nosniff',
      description: bi('Trình duyệt có thể tự đoán kiểu nội dung, làm tăng rủi ro khi người dùng tải tệp lên.', 'Browsers may guess content types, which raises risk where users can upload files.'),
      recommendation: bi('Thêm `X-Content-Type-Options: nosniff` cho mọi phản hồi.', 'Send `X-Content-Type-Options: nosniff` on all responses.'),
      evidence: [ev('x-content-type-options', h.get('x-content-type-options'))] });
  }

  covered.push('referrer_policy_missing');
  if (isHtml && !h.get('referrer-policy')) {
    add({ rule_id: 'referrer_policy_missing', severity: 'INFO', confidence: 'HIGH', location: loc, refs: [cwe(200), A05],
      title: 'Chưa đặt Referrer-Policy',
      description: bi('Trình duyệt hiện đại mặc định khá an toàn, nhưng khai báo rõ giúp tránh lộ đường dẫn chứa dữ liệu sang trang khác.', 'Modern browsers default to a safe value, but an explicit policy avoids leaking URLs with data to other sites.'),
      recommendation: bi('Thêm `Referrer-Policy: strict-origin-when-cross-origin`.', 'Add `Referrer-Policy: strict-origin-when-cross-origin`.'),
      evidence: [ev('referrer-policy', null)] });
  }

  covered.push('permissions_policy_missing');
  if (isHtml && !h.get('permissions-policy')) {
    add({ rule_id: 'permissions_policy_missing', severity: 'INFO', confidence: 'HIGH', location: loc, refs: [cwe(693)],
      title: 'Chưa đặt Permissions-Policy',
      description: bi('Không giới hạn các tính năng trình duyệt (camera, micro, vị trí…) mà trang hoặc iframe nhúng có thể yêu cầu.', 'Browser features (camera, microphone, geolocation…) available to the page and embedded frames are not restricted.'),
      recommendation: bi('Thêm ví dụ `Permissions-Policy: camera=(), microphone=(), geolocation=()` và chỉ mở những gì thật sự cần.', 'Add e.g. `Permissions-Policy: camera=(), microphone=(), geolocation=()` and allow only what you need.'),
      evidence: [ev('permissions-policy', null)] });
  }

  // Cookies (names + attributes only; values are never read into evidence).
  covered.push('cookie_insecure', 'cookie_no_httponly', 'cookie_no_samesite');
  for (const raw of setCookies(h).slice(0, 20)) {
    const ck = parseSetCookie(raw);
    if (!ck.name) continue;
    const cev = { kind: 'HEADER' as const, data: { url: loc, header: 'set-cookie', name: ck.name, secure: ck.secure, httponly: ck.httpOnly, samesite: ck.sameSite } };
    if (!ck.secure) add({ key: ck.name, rule_id: 'cookie_insecure', severity: 'LOW', confidence: 'HIGH', location: loc, refs: [cwe(614), A05],
      title: `Cookie "${ck.name}" thiếu thuộc tính Secure`,
      description: bi('Cookie có thể bị gửi qua HTTP không mã hoá.', 'The cookie may be sent over unencrypted HTTP.'),
      recommendation: bi('Đặt thuộc tính `Secure` cho cookie.', 'Set the `Secure` attribute on the cookie.'), evidence: [cev] });
    if (!ck.httpOnly) add({ key: ck.name, rule_id: 'cookie_no_httponly', severity: 'INFO', confidence: 'MEDIUM', location: loc, refs: [cwe(1004)],
      title: `Cookie "${ck.name}" thiếu HttpOnly`,
      description: bi('JavaScript trên trang đọc được cookie này. Chỉ là vấn đề nếu đây là cookie phiên hoặc xác thực.', 'Page JavaScript can read this cookie. It matters only if it is a session or authentication cookie.'),
      recommendation: bi('Nếu là cookie phiên/xác thực, đặt thuộc tính `HttpOnly`.', 'If it is a session/auth cookie, set `HttpOnly`.'), evidence: [cev] });
    if (!ck.sameSite) add({ key: ck.name, rule_id: 'cookie_no_samesite', severity: 'INFO', confidence: 'MEDIUM', location: loc, refs: [cwe(1275)],
      title: `Cookie "${ck.name}" chưa khai báo SameSite`,
      description: bi('Trình duyệt mặc định Lax, nhưng khai báo rõ giúp hành vi nhất quán và giảm rủi ro CSRF.', 'Browsers default to Lax, but an explicit value keeps behaviour consistent and reduces CSRF risk.'),
      recommendation: bi('Đặt `SameSite=Lax` (hoặc `Strict` cho cookie nhạy cảm).', 'Set `SameSite=Lax` (or `Strict` for sensitive cookies).'), evidence: [cev] });
  }

  // Server banner disclosure (versions only; product names alone are fine).
  covered.push('banner_disclosure');
  const banners = (['server', 'x-powered-by', 'x-aspnet-version', 'x-aspnetmvc-version'] as const)
    .map((k) => [k, h.get(k)] as const).filter(([k, v]) => v && (k !== 'server' || /\d+\.\d+/.test(v)));
  if (banners.length) {
    add({ rule_id: 'banner_disclosure', severity: 'INFO', confidence: 'HIGH', location: loc, refs: [cwe(200), A05],
      title: 'Máy chủ để lộ phiên bản phần mềm',
      description: bi('Tiêu đề phản hồi cho biết phần mềm và phiên bản, giúp kẻ tấn công chọn lỗ hổng phù hợp nhanh hơn.', 'Response headers reveal software and versions, which helps attackers pick matching exploits.'),
      recommendation: bi('Ẩn số phiên bản trong tiêu đề Server và gỡ X-Powered-By / X-AspNet-Version.', 'Hide version numbers in the Server header and remove X-Powered-By / X-AspNet-Version.'),
      evidence: banners.map(([k, v]) => ev(k, (v ?? '').slice(0, 200))) });
  }

  // HTTP → HTTPS redirect.
  try {
    const http = await ctx.fetch(`http://${host}/`, { maxRedirects: 0, maxBytes: 1024 });
    covered.push('http_no_redirect');
    const first = http.hops[0];
    const redirectsToHttps = first && first.status >= 300 && first.status < 400 && /^https:\/\//i.test(new URL(first.location ?? '', `http://${host}/`).toString());
    if (first && !redirectsToHttps && first.status >= 200 && first.status < 300) {
      add({ rule_id: 'http_no_redirect', severity: 'MEDIUM', confidence: 'HIGH', location: `http://${host}/`, refs: [cwe(319), { type: 'OWASP', value: 'A04:2025' }],
        title: 'Trang vẫn phục vụ qua HTTP không mã hoá',
        description: bi('Truy cập http:// trả về nội dung thay vì chuyển sang https://, nên dữ liệu có thể bị xem hoặc sửa trên đường truyền.',
          'Requests to http:// are served instead of being redirected to https://, so traffic can be read or altered in transit.'),
        recommendation: bi('Cấu hình chuyển hướng vĩnh viễn (301/308) mọi yêu cầu HTTP sang HTTPS, sau đó bật HSTS.', 'Permanently redirect (301/308) all HTTP requests to HTTPS, then enable HSTS.'),
        evidence: [{ kind: 'HTTP_EXCHANGE', data: { request: `GET http://${host}/`, status: first.status, location: first.location ?? null } }] });
    }
  } catch {
    // Port 80 closed / unreachable is fine (nothing served in clear text); the rule counts as evaluated.
    covered.push('http_no_redirect');
  }

  return { status: 'SUCCEEDED', summary: { requests: ctx.requests(), duration_ms: Date.now() - started, https_status: https.status, covered_rules: covered,
    tech: techObservations(h, https.body, isHtml) }, findings };
}

/**
 * Additive (intel, S4): technology hints from what this engine already fetched (no extra requests):
 * banner headers, the HTML generator meta tag of the page body already read (≤ 64 KB) and Set-Cookie
 * names (never values). Consumed by lib/techinv.ts; versions are only what the strings literally say.
 */
export function techObservations(h: Headers, body: string, isHtml: boolean) {
  const headers: Record<string, string> = {};
  for (const k of ['server', 'x-powered-by', 'x-generator', 'x-aspnet-version']) { const v = h.get(k); if (v) headers[k] = v.slice(0, 200); }
  let meta: string | null = null;
  if (isHtml && body) {
    const tag = /<meta\b[^>]*\bname\s*=\s*["']?generator["']?[^>]*>/i.exec(body.slice(0, 64 * 1024))?.[0];
    const content = tag ? /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag) : null;
    meta = content ? (content[1] ?? content[2] ?? '').trim().slice(0, 200) || null : null;
  }
  const cookie_names = setCookies(h).slice(0, 20).map((c) => parseSetCookie(c).name).filter(Boolean);
  return { headers, meta_generator: meta, cookie_names };
}

export const engine: WorkerEngine = { manifest, run };
