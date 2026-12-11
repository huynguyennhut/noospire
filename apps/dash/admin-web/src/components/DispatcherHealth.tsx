// OWNER: monitoring/notifications (S5). Read-only notification dispatcher health for the System page.
import { Empty, Frame, Pill } from './ui';
import { useI18n } from '../i18n';
import type { DispatcherHealth as DH } from '../lib/types';

const S = {
  vi: { title: 'Bộ gửi thông báo', sub: 'Sự kiện chờ gửi, trạng thái gửi 7 ngày qua và các kênh đang lỗi (chỉ đọc).', pending: 'Sự kiện chờ phân phối', oldest: 'cũ nhất',
    ok: 'Không có kênh nào đang lỗi', failures: '{n} lỗi', disabled: 'Đã tắt', auto: 'tự tắt', none: 'Chưa có dữ liệu' },
  en: { title: 'Notification dispatcher', sub: 'Pending events, last 7 days of deliveries and failing channels (read-only).', pending: 'Events awaiting dispatch', oldest: 'oldest',
    ok: 'No failing channels', failures: '{n} failures', disabled: 'Disabled', auto: 'auto', none: 'No data yet' },
};

export function DispatcherHealthFrame({ h }: { h: DH | null | undefined }) {
  const { lang, fmtRelative, fmtNumber } = useI18n();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  if (!h) return <Frame title={s.title} sub={s.sub}><Empty icon="server" title={s.none} /></Frame>;
  return (
    <Frame title={s.title} sub={s.sub}>
      <div className="stack">
        <div className="row-between" style={{ flexWrap: 'wrap', justifyContent: 'flex-start', gap: 16 }}>
          <span>{s.pending}: <strong className="num">{fmtNumber(h.events_pending)}</strong>{h.oldest_pending_at ? <span className="faint"> · {s.oldest} {fmtRelative(h.oldest_pending_at)}</span> : null}</span>
          {Object.entries(h.deliveries).map(([k, n]) => (
            <span key={k} className="num"><Pill tone={k === 'DEAD' ? 'bad' : k === 'SENT' ? 'ok' : 'neutral'}>{k}</Pill> {fmtNumber(n)}</span>
          ))}
        </div>
        {h.channels.length === 0 ? <p className="faint">{s.ok}</p> : (
          <div className="table-wrap">
            <table className="table">
              <tbody>
                {h.channels.map((c) => (
                  <tr key={c.id}>
                    <td>{c.org.name}</td><td className="mono small">{c.kind}</td>
                    <td>{c.status === 'DISABLED' ? <Pill tone="bad">{s.disabled}{c.disabled_reason === 'auto' ? ` (${s.auto})` : ''}</Pill> : <Pill tone="wait">{s.failures.replace('{n}', String(c.failure_count))}</Pill>}</td>
                    <td className="faint small">{c.last_error ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Frame>
  );
}
