// OWNER: orchestrator. Strings for the scans UI (own namespace; VI primary).
import { useI18n } from '../i18n';
import type { Action } from '../lib/types';

/** scan.* permissions (the shared Action union predates S3). */
export const SCAN_RUN = 'scan.run' as Action;
export const SCAN_CANCEL = 'scan.cancel' as Action;
export const SCAN_READ = 'scan.read' as Action;

const vi = {
  'title': 'Đánh giá',
  'lede': 'Các lần chạy đánh giá bảo mật trên tài sản đã xác minh quyền sở hữu và nằm trong phạm vi.',
  'empty': 'Chưa có lần đánh giá nào',
  'empty.body': 'Mở một tài sản đã xác minh và chọn "Chạy đánh giá".',
  'col.when': 'Thời điểm', 'col.asset': 'Tài sản', 'col.profile': 'Gói', 'col.status': 'Trạng thái', 'col.by': 'Người chạy',
  'filter.all': 'Tất cả', 'filter.active': 'Đang chạy', 'filter.done': 'Đã xong',
  'st.QUEUED': 'Đang chờ', 'st.RUNNING': 'Đang chạy', 'st.SUCCEEDED': 'Hoàn tất', 'st.PARTIAL': 'Hoàn tất một phần', 'st.FAILED': 'Thất bại',
  'st.CANCELLED': 'Đã huỷ', 'st.LEASED': 'Đang thực thi', 'st.DEAD': 'Hết lượt thử',
  'run.back': 'Danh sách đánh giá', 'run.cancel': 'Huỷ lần chạy', 'run.cancelled': 'Đã huỷ lần chạy',
  'run.jobs': 'Công cụ trong lần chạy', 'run.jobs.sub': 'Mỗi công cụ chạy độc lập; lỗi tạm thời được thử lại sau 1, 5 và 25 phút.',
  'run.engine': 'Công cụ', 'run.where': 'Nơi chạy', 'run.attempts': 'Lượt thử', 'run.result': 'Kết quả',
  'run.exec.WORKER': 'Đám mây NoosPire', 'run.exec.RUNNER': 'Runner tự host',
  'run.found': '{n} phát hiện', 'run.fixed': '{n} đã khắc phục', 'run.still': '{n} vẫn còn',
  'run.detected': 'Phát hiện trong lần chạy', 'run.verifiedFixed': 'Đã xác minh khắc phục', 'run.stillPresent': 'Vẫn còn',
  'run.viewFindings': 'Xem phát hiện của tài sản',
  'run.skipped': 'Không chạy: {list}',
  'skip.not_registered': 'chưa có runner đăng ký', 'skip.disabled': 'đang tắt', 'skip.asset_type': 'không áp dụng cho loại tài sản này', 'skip.tier': 'vượt cấp của gói',
  'run.consent': 'Đồng ý kiểm tra chủ động đã ghi nhận (phiên bản {v}) lúc {time}.',
  'run.started': 'Bắt đầu', 'run.finished': 'Kết thúc', 'run.profile': 'Gói đánh giá', 'run.asset': 'Tài sản', 'run.target': 'Mục tiêu',
  'run.autoRefresh': 'Tự cập nhật mỗi 5 giây khi đang chạy.',
  'start': 'Chạy đánh giá', 'start.title': 'Chạy đánh giá bảo mật', 'start.sub': 'Chọn mức độ kiểm tra. Bạn có thể huỷ bất cứ lúc nào.',
  'start.profile': 'Gói đánh giá', 'start.tier.L0': 'Thụ động', 'start.tier.L1': 'Chủ động mức thấp',
  'start.consent.title': 'Xác nhận cho phép kiểm tra chủ động', 'start.consent.check': 'Tôi đã đọc và đồng ý với nội dung trên',
  'start.submit': 'Bắt đầu', 'start.done': 'Đã xếp lịch đánh giá',
  'start.needVerify': 'Cần xác minh quyền sở hữu tài sản trước khi đánh giá.', 'start.needScope': 'Tài sản cần được duyệt là "trong phạm vi" trước khi đánh giá.',
  'err.ownership_required': 'Chưa xác minh quyền sở hữu tài sản này.', 'err.scope_required': 'Tài sản chưa được duyệt trong phạm vi.',
  'err.consent_required': 'Gói này cần bạn xác nhận đồng ý kiểm tra chủ động.', 'err.concurrency_limit': 'Đã có 2 lần đánh giá đang chạy. Hãy chờ hoặc huỷ bớt.',
  'err.quota_scans': 'Đã đạt giới hạn số lần đánh giá trong ngày của gói dịch vụ.', 'err.no_engines': 'Không có công cụ nào trong gói hỗ trợ loại tài sản này.',
  'err.invalid_target': 'Định danh tài sản không phải tên miền công khai hợp lệ.',
  'adv.title': 'Nâng cao', 'adv.engine': 'Công cụ', 'adv.confidence': 'Độ tin cậy', 'adv.category': 'Nhóm', 'adv.refs': 'Tham chiếu',
  'adv.verification': 'Xác minh', 'adv.evidence': 'Bằng chứng có cấu trúc', 'adv.noEvidence': 'Không có bằng chứng có cấu trúc.',
  'adv.run': 'Lần chạy', 'conf.LOW': 'Thấp', 'conf.MEDIUM': 'Trung bình', 'conf.HIGH': 'Cao', 'conf.CONFIRMED': 'Đã xác nhận',
  'ver.NONE': 'Chưa xác minh lại', 'ver.PENDING_RESCAN': 'Chờ quét lại', 'ver.VERIFIED_FIXED': 'Đã xác minh khắc phục', 'ver.STILL_PRESENT': 'Vẫn còn ở lần quét gần nhất',
};
type K = keyof typeof vi;
const en: Record<K, string> = {
  'title': 'Assessments',
  'lede': 'Security assessment runs on assets whose ownership is verified and that are approved as in scope.',
  'empty': 'No assessments yet',
  'empty.body': 'Open a verified asset and choose "Run assessment".',
  'col.when': 'When', 'col.asset': 'Asset', 'col.profile': 'Profile', 'col.status': 'Status', 'col.by': 'Started by',
  'filter.all': 'All', 'filter.active': 'Running', 'filter.done': 'Finished',
  'st.QUEUED': 'Queued', 'st.RUNNING': 'Running', 'st.SUCCEEDED': 'Completed', 'st.PARTIAL': 'Partially completed', 'st.FAILED': 'Failed',
  'st.CANCELLED': 'Cancelled', 'st.LEASED': 'Executing', 'st.DEAD': 'Out of retries',
  'run.back': 'Assessments', 'run.cancel': 'Cancel run', 'run.cancelled': 'Run cancelled',
  'run.jobs': 'Engines in this run', 'run.jobs.sub': 'Each engine runs independently; transient errors are retried after 1, 5 and 25 minutes.',
  'run.engine': 'Engine', 'run.where': 'Runs on', 'run.attempts': 'Attempts', 'run.result': 'Result',
  'run.exec.WORKER': 'NoosPire cloud', 'run.exec.RUNNER': 'Self-hosted runner',
  'run.found': '{n} findings', 'run.fixed': '{n} fixed', 'run.still': '{n} still present',
  'run.detected': 'Detected in this run', 'run.verifiedFixed': 'Verified fixed', 'run.stillPresent': 'Still present',
  'run.viewFindings': 'View asset findings',
  'run.skipped': 'Not run: {list}',
  'skip.not_registered': 'no runner registered', 'skip.disabled': 'disabled', 'skip.asset_type': 'not applicable to this asset type', 'skip.tier': 'above the profile tier',
  'run.consent': 'Active-testing consent recorded (version {v}) at {time}.',
  'run.started': 'Started', 'run.finished': 'Finished', 'run.profile': 'Profile', 'run.asset': 'Asset', 'run.target': 'Target',
  'run.autoRefresh': 'Refreshes every 5 seconds while running.',
  'start': 'Run assessment', 'start.title': 'Run a security assessment', 'start.sub': 'Choose how deep to test. You can cancel at any time.',
  'start.profile': 'Profile', 'start.tier.L0': 'Passive', 'start.tier.L1': 'Low-volume active',
  'start.consent.title': 'Confirm active testing', 'start.consent.check': 'I have read and agree to the statement above',
  'start.submit': 'Start', 'start.done': 'Assessment queued',
  'start.needVerify': 'Verify ownership of this asset before assessing it.', 'start.needScope': 'Approve this asset as in scope before assessing it.',
  'err.ownership_required': 'Ownership of this asset is not verified.', 'err.scope_required': 'This asset is not approved as in scope.',
  'err.consent_required': 'This profile needs your consent for active testing.', 'err.concurrency_limit': '2 assessments are already running. Wait or cancel one.',
  'err.quota_scans': 'Your plan\'s daily assessment limit is reached.', 'err.no_engines': 'No engine in this profile supports this asset type.',
  'err.invalid_target': 'The asset identifier is not a valid public hostname.',
  'adv.title': 'Advanced', 'adv.engine': 'Engine', 'adv.confidence': 'Confidence', 'adv.category': 'Category', 'adv.refs': 'References',
  'adv.verification': 'Verification', 'adv.evidence': 'Structured evidence', 'adv.noEvidence': 'No structured evidence.',
  'adv.run': 'Run', 'conf.LOW': 'Low', 'conf.MEDIUM': 'Medium', 'conf.HIGH': 'High', 'conf.CONFIRMED': 'Confirmed',
  'ver.NONE': 'Not re-verified', 'ver.PENDING_RESCAN': 'Awaiting rescan', 'ver.VERIFIED_FIXED': 'Verified fixed', 'ver.STILL_PRESENT': 'Still present at last scan',
};

export function useScanT() {
  const i = useI18n();
  const d = i.lang === 'en' ? en : vi;
  const st = (key: string, vars?: Record<string, string | number>) => {
    const s = (d as Record<string, string>)[key] ?? (vi as Record<string, string>)[key] ?? key;
    return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
  };
  const scanError = (e: unknown) => {
    const code = (e as { code?: string })?.code;
    return code && `err.${code}` in vi ? st(`err.${code}`) : i.errorText(e);
  };
  return { ...i, st, scanError };
}
