// 0017 — Manual ownership-verification requests from organizations. A SUPERADMIN approves (step-up → time-limited
// ADMIN_ATTESTATION, labelled as attested in reports) or rejects with a reason; the requester is told by mail and
// Telegram. Approval is for hosts the org demonstrably controls (contract, registrar letter, meeting) — never infer
// ownership from a DNS suffix.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, useQuery } from '../lib/api';
import { useI18n } from '../i18n';
import { Button, Empty, Frame, Loadable, Notice, PageHead, Pill, Segmented, useDocTitle, useToast, type Tone } from '../components/ui';
import { Guard, ReasonDialog, type ReasonRequest } from '../components/admin';

interface Req {
  id: string; org_id: string; org_name: string; asset_id: string; asset_name: string | null; asset_type: string | null; hostname: string;
  reference: string; note: string | null; contact: string | null; status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  decision_note: string | null; decided_at: string | null; requested_by_name: string | null; requested_by_email: string | null;
  verification_status: string | null; created_at: string;
}
const TONE: Record<Req['status'], Tone> = { PENDING: 'wait', APPROVED: 'ok', REJECTED: 'bad', CANCELLED: 'neutral' };
const S = {
  vi: {
    title: 'Yêu cầu xác minh thủ công', lede: 'Doanh nghiệp gửi yêu cầu khi không thể chứng minh bằng DNS/HTTP. Chỉ chấp thuận khi có bằng chứng sở hữu (hợp đồng, thư nhà đăng ký tên miền, biên bản làm việc).',
    all: 'Tất cả', PENDING: 'Chờ duyệt', APPROVED: 'Đã duyệt', REJECTED: 'Từ chối', CANCELLED: 'Đã huỷ',
    approve: 'Chấp thuận', reject: 'Từ chối', by: 'Người gửi', ref: 'Tham chiếu', note: 'Ghi chú', contact: 'Liên hệ', decision: 'Quyết định',
    approveTitle: 'Chấp thuận xác minh', approveBody: 'Ghi nhận chứng thực của quản trị viên cho {host} (hiệu lực 180 ngày). Tài sản sẽ được coi là đã xác minh và có thể quét trong phạm vi được duyệt.',
    rejectTitle: 'Từ chối yêu cầu', rejectBody: 'Lý do sẽ được gửi cho người yêu cầu qua mail và Telegram.', none: 'Không có yêu cầu nào',
    approved: 'Đã chấp thuận', rejected: 'Đã từ chối', pendingN: '{n} yêu cầu đang chờ',
  },
  en: {
    title: 'Manual verification requests', lede: 'Organizations ask when DNS/HTTP proofs are impractical. Approve only with evidence of ownership (contract, registrar letter, meeting record).',
    all: 'All', PENDING: 'Pending', APPROVED: 'Approved', REJECTED: 'Rejected', CANCELLED: 'Cancelled',
    approve: 'Approve', reject: 'Reject', by: 'Requested by', ref: 'Reference', note: 'Note', contact: 'Contact', decision: 'Decision',
    approveTitle: 'Approve verification', approveBody: 'Records an admin attestation for {host} (valid 180 days). The asset counts as verified and can be scanned within its approved scope.',
    rejectTitle: 'Reject request', rejectBody: 'The reason is sent to the requester by mail and Telegram.', none: 'No requests',
    approved: 'Approved', rejected: 'Rejected', pendingN: '{n} pending',
  },
};

export function RequestsPage() {
  useDocTitle('nav.requests');
  const { lang, fmtDateTime } = useI18n();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  const toast = useToast();
  const [status, setStatus] = useState<'ALL' | Req['status']>('PENDING');
  const q = useQuery<{ items: Req[]; pending: number }>(`/admin/platform/ownership-requests${status === 'ALL' ? '' : `?status=${status}`}`);
  const [dlg, setDlg] = useState<ReasonRequest | null>(null);
  const approve = (r: Req) => setDlg({ title: s.approveTitle, body: s.approveBody.replace('{host}', r.hostname), mode: 'reason', confirmLabel: s.approve,
    run: async (reason) => { await api(`/admin/platform/ownership-requests/${r.id}/approve`, { body: { reason } }); toast(s.approved); q.reload(); } });
  const reject = (r: Req) => setDlg({ title: s.rejectTitle, body: s.rejectBody, mode: 'reason', confirmLabel: s.reject, danger: true,
    run: async (reason) => { await api(`/admin/platform/ownership-requests/${r.id}/reject`, { body: { reason } }); toast(s.rejected); q.reload(); } });
  return (
    <>
      <PageHead title={s.title} lede={s.lede} actions={<Button size="sm" icon="refresh" onClick={q.reload}>{lang === 'en' ? 'Refresh' : 'Làm mới'}</Button>} />
      <div className="stack-lg">
        <Segmented label={s.title} value={status} onChange={setStatus}
          options={(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'ALL'] as const).map((v) => ({ value: v, label: v === 'ALL' ? s.all : s[v] }))} />
        <Loadable q={q} rows={5}>
          {(d) => (
            <div className="stack">
              {d.pending ? <Notice tone="warn" icon="alert">{s.pendingN.replace('{n}', String(d.pending))}</Notice> : null}
              {!d.items.length ? <Empty title={s.none} /> : d.items.map((r) => (
                <Frame key={r.id} title={r.hostname} sub={`${r.org_name} · ${fmtDateTime(r.created_at)}`}
                  actions={<Pill tone={TONE[r.status]}>{s[r.status]}</Pill>}>
                  <div className="stack">
                    <dl className="kv">
                      <dt>{s.by}</dt><dd>{r.requested_by_name ?? '—'} <span className="faint">{r.requested_by_email ?? ''}</span></dd>
                      <dt>{s.ref}</dt><dd className="break">{r.reference}</dd>
                      {r.note ? <><dt>{s.note}</dt><dd className="break">{r.note}</dd></> : null}
                      {r.contact ? <><dt>{s.contact}</dt><dd>{r.contact}</dd></> : null}
                      <dt>Asset</dt><dd><Link to={`/orgs/${encodeURIComponent(r.org_id)}`}>{r.asset_name ?? r.asset_id}</Link> <span className="faint">{r.asset_type} · {r.verification_status}</span></dd>
                      {r.decision_note ? <><dt>{s.decision}</dt><dd className="break">{r.decision_note} <span className="faint">· {fmtDateTime(r.decided_at)}</span></dd></> : null}
                    </dl>
                    {r.status === 'PENDING' ? (
                      <Guard>{(dis) => (
                        <div className="row" style={{ gap: 8 }}>
                          <Button variant="primary" size="sm" icon="check" disabled={dis} onClick={() => approve(r)}>{s.approve}</Button>
                          <Button size="sm" icon="x" disabled={dis} onClick={() => reject(r)}>{s.reject}</Button>
                        </div>
                      )}</Guard>
                    ) : null}
                  </div>
                </Frame>
              ))}
            </div>
          )}
        </Loadable>
      </div>
      <ReasonDialog req={dlg} onClose={() => setDlg(null)} />
    </>
  );
}
