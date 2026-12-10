// What NoosPire says about a finding, independent of which engine saw it: one issue key shared by engines that
// report the same thing, a CVSS v3.1 vector (NoosPire's own rating of the generic weakness; the score is computed,
// never typed in), OWASP/WSTG references and Vietnamese text. Rules not listed keep their engine's own rating and
// are reported without a vector. Used by engine-ingest (same severity everywhere) and the PDF report (one entry per issue).
import { cvssScore, cvssSeverity } from './cvss';
import type { Severity } from './types';

export interface Issue {
  key: string; title: string; vector?: string; owasp?: string; wstg?: string; impact: string; fix: string;
  /** Not a weakness (scanner's own housekeeping or plain technology detection). */
  noise?: boolean;
}
const V = (s: string) => `CVSS:3.1/${s}`;
const I: Issue[] = [
  { key: 'cert_expired', title: 'Chứng chỉ TLS đã hết hạn', vector: V('AV:N/AC:L/PR:N/UI:R/S:U/C:L/I:L/A:N'), owasp: 'A02:2021', wstg: 'WSTG-CRYP-01',
    impact: 'Trình duyệt và ứng dụng báo lỗi hoặc từ chối kết nối HTTPS. Nếu ứng dụng được lập trình bỏ qua lỗi chứng chỉ, kẻ đứng giữa có thể giả mạo máy chủ.', fix: 'Gia hạn chứng chỉ (trên bảng điều khiển CDN nếu dịch vụ do CDN cung cấp), bật tự động gia hạn và cảnh báo trước 21 ngày.' },
  { key: 'tls_legacy', title: 'Máy chủ còn chấp nhận giao thức TLS 1.0 hoặc 1.1 đã lỗi thời', vector: V('AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:L/A:N'), owasp: 'A02:2021', wstg: 'WSTG-CRYP-01',
    impact: 'Kẻ tấn công ở vị trí giữa đường truyền có thể ép máy khách cũ dùng giao thức yếu. RFC 8996 đã loại bỏ hai phiên bản này và PCI DSS không chấp nhận.', fix: 'Chỉ cho phép TLS 1.2 và 1.3. Trên Cloudflare: SSL/TLS → Edge Certificates → Minimum TLS Version = 1.2.' },
  { key: 'tls_fs', title: 'Máy chủ chấp nhận trao đổi khóa RSA tĩnh (không có forward secrecy)', vector: V('AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:N/A:N'), owasp: 'A02:2021', wstg: 'WSTG-CRYP-01',
    impact: 'Nếu khóa riêng của máy chủ bị lộ về sau, lưu lượng đã bị ghi lại trước đó có thể bị giải mã.', fix: 'Chỉ bật bộ mã ECDHE, tắt các bộ mã TLS_RSA_*.' },
  { key: 'clickjack', title: 'Trang có thể bị nhúng vào trang khác (clickjacking)', vector: V('AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CLNT-09',
    impact: 'Kẻ xấu có thể nhúng trang vào website của họ và lừa người dùng đang đăng nhập bấm vào nút ngoài ý muốn.', fix: "Thêm Content-Security-Policy: frame-ancestors 'self' (hoặc X-Frame-Options: SAMEORIGIN)." },
  { key: 'csrf', title: 'Biểu mẫu chưa thấy mã chống giả mạo yêu cầu (CSRF)', vector: V('AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A01:2021', wstg: 'WSTG-SESS-05',
    impact: 'Nếu biểu mẫu thay đổi dữ liệu và dựa vào cookie phiên, kẻ xấu có thể khiến người dùng gửi yêu cầu ngoài ý muốn. Cần xác minh thủ công: công cụ chỉ thấy thiếu mã, chưa chứng minh khai thác được.', fix: 'Xác minh biểu mẫu có thay đổi dữ liệu không; nếu có, dùng mã CSRF và cookie SameSite=Lax hoặc Strict.' },
  { key: 'csp', title: 'Chưa có Content-Security-Policy', vector: V('AV:N/AC:H/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-12',
    impact: 'Thiếu một lớp phòng vệ: nếu trang có lỗi chèn mã (XSS), trình duyệt sẽ không chặn mã lạ. Bản thân việc thiếu CSP không phải là lỗ hổng khai thác được ngay.', fix: 'Triển khai CSP ở chế độ Report-Only trước, rà soát báo cáo, sau đó bật chính thức.' },
  { key: 'csp_weak', title: 'Content-Security-Policy còn thiếu chỉ thị quan trọng', vector: V('AV:N/AC:H/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-12',
    impact: 'Chính sách hiện có để hở một số chỉ thị không kế thừa default-src, làm giảm khả năng chặn mã lạ.', fix: "Bổ sung frame-ancestors, form-action, base-uri và object-src 'none'; bỏ 'unsafe-inline' khi có thể." },
  { key: 'hsts', title: 'Thiếu HSTS (Strict-Transport-Security)', vector: V('AV:N/AC:H/PR:N/UI:R/S:U/C:L/I:N/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-07',
    impact: 'Lần truy cập đầu qua HTTP có thể bị kẻ đứng giữa chặn và hạ cấp trước khi chuyển sang HTTPS.', fix: 'Gửi Strict-Transport-Security: max-age=31536000; includeSubDomains sau khi chắc chắn mọi tên miền con đều chạy HTTPS.' },
  { key: 'xcto', title: 'Thiếu X-Content-Type-Options: nosniff', vector: V('AV:N/AC:H/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-07',
    impact: 'Trình duyệt có thể đoán sai kiểu tệp và chạy nội dung tải lên như mã.', fix: 'Gửi X-Content-Type-Options: nosniff cho mọi phản hồi.' },
  { key: 'ds_store', title: 'Tệp .DS_Store bị công khai trên máy chủ web', vector: V('AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-04',
    impact: 'Tệp do macOS tạo ra này liệt kê tên tệp và thư mục, giúp kẻ tấn công biết cấu trúc mã nguồn hoặc tệp chưa được liên kết công khai.', fix: 'Xóa tệp, chặn mọi đường dẫn bắt đầu bằng dấu chấm ở máy chủ web, thêm .DS_Store vào .gitignore và quy trình đóng gói.' },
  { key: 'spf', title: 'Tên miền chưa có bản ghi SPF', vector: V('AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-01',
    impact: 'Kẻ xấu dễ gửi email mạo danh tên miền này để lừa học viên, phụ huynh hoặc nhân viên.', fix: 'Tên miền có gửi thư qua Google: thêm TXT "v=spf1 include:_spf.google.com ~all". Tên miền không gửi thư: thêm TXT "v=spf1 -all".' },
  { key: 'dmarc', title: 'Tên miền chưa có chính sách DMARC', vector: V('AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-01',
    impact: 'Máy chủ nhận thư không được hướng dẫn từ chối email giả mạo tên miền.', fix: 'Thêm TXT tại _dmarc. Tên miền không gửi thư: "v=DMARC1; p=reject".' },
  { key: 'dmarc_none', title: 'DMARC mới ở chế độ theo dõi (p=none)', vector: V('AV:N/AC:H/PR:N/UI:R/S:U/C:N/I:L/A:N'), owasp: 'A05:2021', wstg: 'WSTG-CONF-01',
    impact: 'Email giả mạo vẫn được chuyển tới hộp thư người nhận.', fix: 'Bổ sung SPF và DKIM, theo dõi báo cáo rua vài tuần, rồi nâng lên p=quarantine và p=reject.' },
  { key: 'banner', title: 'Máy chủ để lộ tên hoặc phiên bản phần mềm', owasp: 'A05:2021', wstg: 'WSTG-INFO-02', impact: 'Giúp kẻ tấn công chọn lỗ hổng phù hợp; không gây hại trực tiếp.', fix: 'Ẩn tiêu đề Server và X-Powered-By.' },
  { key: 'timestamp', title: 'Dấu thời gian Unix trong nội dung trang', wstg: 'WSTG-INFO-05', impact: 'Thường là dữ liệu bình thường; không gây hại trực tiếp.', fix: 'Không cần xử lý nếu thời gian đó không nhạy cảm.' },
  { key: 'comments', title: 'Ghi chú trong mã nguồn phía trình duyệt', wstg: 'WSTG-INFO-05', impact: 'Có thể lộ gợi ý cho kẻ tấn công; cần xem nội dung.', fix: 'Xóa ghi chú nội bộ khi đóng gói.' },
  { key: 'url_info', title: 'Tham số trên URL có thể chứa thông tin nhạy cảm', wstg: 'WSTG-SESS-04', impact: 'Dữ liệu trên URL bị lưu trong lịch sử và nhật ký.', fix: 'Chuyển dữ liệu nhạy cảm sang thân yêu cầu POST.' },
  { key: 'cache', title: 'Chỉ thị bộ nhớ đệm nên được xem lại', wstg: 'WSTG-ATHN-06', impact: 'Trang có dữ liệu cá nhân có thể bị lưu đệm.', fix: 'Đặt Cache-Control: no-store cho trang có dữ liệu cá nhân.' },
  { key: 'sri', title: 'Tệp tải từ bên thứ ba chưa có Subresource Integrity', owasp: 'A08:2021', wstg: 'WSTG-CONF-12', impact: 'Nếu nhà cung cấp tệp bị xâm nhập, mã lạ có thể chạy trên trang.', fix: 'Thêm thuộc tính integrity cho tệp cố định; tệp thay đổi thường xuyên (Google Fonts, GTM) không áp dụng được.' },
  { key: 'referrer', title: 'Chưa đặt Referrer-Policy', owasp: 'A05:2021', wstg: 'WSTG-CONF-07', impact: 'Đường dẫn đầy đủ có thể bị gửi sang trang khác.', fix: 'Gửi Referrer-Policy: strict-origin-when-cross-origin.' },
  { key: 'permissions', title: 'Chưa đặt Permissions-Policy', owasp: 'A05:2021', wstg: 'WSTG-CONF-07', impact: 'Không gây hại trực tiếp.', fix: 'Tắt các quyền trình duyệt không dùng.' },
  { key: 'isolation', title: 'Thiếu các tiêu đề cách ly trình duyệt (COOP, COEP, CORP…)', wstg: 'WSTG-CONF-07', impact: 'Không gây hại trực tiếp; là lớp phòng vệ bổ sung.', fix: 'Cân nhắc sau khi đã có CSP và HSTS.' },
  { key: 'xss_hint', title: 'Thuộc tính HTML có thể do người dùng điều khiển', owasp: 'A03:2021', wstg: 'WSTG-INPV-01', impact: 'Dấu hiệu cần kiểm tra XSS thủ công; chưa có bằng chứng khai thác.', fix: 'Kiểm tra thủ công việc mã hóa đầu ra tại tham số này.' },
  { key: 'caa', title: 'Chưa có bản ghi CAA', wstg: 'WSTG-CONF-01', impact: 'Mọi nhà cung cấp chứng chỉ đều có thể cấp chứng chỉ cho tên miền.', fix: 'Thêm bản ghi CAA chỉ cho phép nhà cung cấp đang dùng.' },
  { key: 'dnssec', title: 'DNSSEC chưa bật', wstg: 'WSTG-CONF-01', impact: 'Câu trả lời DNS không được ký số.', fix: 'Bật DNSSEC tại nhà đăng ký tên miền.' },
  { key: 'scanner', title: 'Thông tin về chính công cụ quét', impact: '', fix: '', noise: true },
  { key: 'tech', title: 'Nhận diện công nghệ', impact: '', fix: '', noise: true },
];
const BY = new Map(I.map((x) => [x.key, x]));
const RULE: Record<string, string> = {
  'TLS-CERT-EXPIRED': 'cert_expired', 'TLS-PROTO-TLSV10': 'tls_legacy', 'TLS-PROTO-TLSV11': 'tls_legacy', 'TLS-NO-FORWARD-SECRECY': 'tls_fs',
  clickjacking: 'clickjack', 'ZAP-10020': 'clickjack', 'ZAP-10202': 'csrf', csp_missing: 'csp', 'ZAP-10038': 'csp', 'ZAP-10055': 'csp_weak', csp_unsafe_inline: 'csp_weak',
  hsts_missing: 'hsts', 'ZAP-10035': 'hsts', xcto_missing: 'xcto', 'ZAP-10021': 'xcto', 'NUCLEI-ds-store-file': 'ds_store',
  spf_missing: 'spf', dmarc_missing: 'dmarc', dmarc_p_none: 'dmarc_none', banner_disclosure: 'banner', 'ZAP-10037': 'banner', 'ZAP-10036': 'banner',
  'ZAP-10096': 'timestamp', 'ZAP-10027': 'comments', 'ZAP-10024': 'url_info', 'ZAP-10015': 'cache', 'ZAP-10049': 'cache', 'NUCLEI-missing-sri': 'sri', 'ZAP-90003': 'sri', 'ZAP-90004': 'isolation', 'ZAP-10063': 'permissions', 'ZAP-10031': 'xss_hint',
  referrer_policy_missing: 'referrer', permissions_policy_missing: 'permissions', caa_missing: 'caa', dnssec_unsigned: 'dnssec',
  'ZAP-10116': 'scanner', 'ZAP-10109': 'tech', 'ZAP-10111': 'tech',
};
const NUCLEI_HEADER: Record<string, string> = {
  'content-security-policy': 'csp', 'x-frame-options': 'clickjack', 'strict-transport-security': 'hsts', 'x-content-type-options': 'xcto', 'referrer-policy': 'referrer', 'permissions-policy': 'permissions',
};
const DUPLICATE_HEADER = /^NUCLEI-http-missing-security-headers:(.+)$/;

export function issueOf(ruleId: string | null | undefined): Issue | null {
  if (!ruleId) return null;
  const h = DUPLICATE_HEADER.exec(ruleId);
  const key = h ? NUCLEI_HEADER[h[1]] ?? 'isolation' : RULE[ruleId] ?? (/^NUCLEI-(tech-detect|waf-detect|aws-detect|aws-bucket-service|s3-detect)\b/.test(ruleId) ? 'tech' : /^NUCLEI-weak-csp-detect\b/.test(ruleId) ? 'csp_weak' : null);
  return key ? BY.get(key) ?? null : null;
}
/** Score and severity for a known rule (no vector = informational); null = keep what the engine said. */
export function ratingOf(ruleId: string | null | undefined): { cvss: number | null; severity: Severity; vector: string | null } | null {
  const i = issueOf(ruleId);
  if (!i) return null;
  if (!i.vector) return { cvss: null, severity: 'INFO', vector: null };
  const n = cvssScore(i.vector)!;
  return { cvss: n, severity: cvssSeverity(n), vector: i.vector };
}
export const isScannerNoise = (ruleId: string | null | undefined) => issueOf(ruleId)?.key === 'scanner';

/* ---------------- one entry per issue ---------------- */
const RANK: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, INFO: 4 };
const CLOSED = new Set(['RESOLVED', 'FALSE_POSITIVE', 'RISK_ACCEPTED']);
export interface Groupable { title: string; severity: Severity; status: string; rule_id: string | null; cvss: number | null; asset_name: string; location: string | null; asset_identifier: string; confidence?: string | null }
export interface Grouped { issue: Issue | null; vector: string | null; count: number; affected: { asset: string; locations: string[]; more: number }[] }

/** Same issue on several pages/hosts, or seen by several engines → one entry. Closed findings and noise are left out. */
export function groupFindings<T extends Groupable>(list: T[]): (T & Grouped)[] {
  const out = new Map<string, T & Grouped & { _hosts: Map<string, Set<string>> }>();
  for (const f of list) {
    if (CLOSED.has(f.status)) continue;
    const issue = issueOf(f.rule_id);
    if (issue?.noise) continue;
    const key = issue?.key ?? `${f.rule_id ?? ''}|${f.title}`;
    const r = ratingOf(f.rule_id);
    const severity = r?.severity ?? f.severity;
    let g = out.get(key);
    if (!g) {
      g = { ...f, title: issue?.title ?? f.title, severity, cvss: r ? r.cvss : f.cvss, issue, vector: r?.vector ?? null, count: 0, affected: [], _hosts: new Map() };
      out.set(key, g);
    } else if (RANK[severity] < RANK[g.severity]) g.severity = severity;
    g.count++;
    const asset = f.asset_identifier.replace(/^https?:\/\//, '');
    const locs = g._hosts.get(asset) ?? new Set<string>();
    if (f.location) locs.add(f.location);
    g._hosts.set(asset, locs);
  }
  return [...out.values()].map(({ _hosts, ...g }) => ({
    ...g, affected: [..._hosts].map(([asset, locs]) => ({ asset, locations: [...locs].slice(0, 5), more: Math.max(0, locs.size - 5) })),
  }) as unknown as T & Grouped).sort((x, y) => RANK[x.severity] - RANK[y.severity] || (y.cvss ?? 0) - (x.cvss ?? 0) || y.count - x.count);
}
