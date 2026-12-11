// 0017 — Bot operations on the bot page: request log (volume + Worker processing time per update, last 24 h; no
// message text) and messages to organizations through the bot (one org or every org with an active key).
import { useState } from 'react';
import { api, useQuery } from '../lib/api';
import { useI18n } from '../i18n';
import { Button, F, Frame, Loadable, Notice, Pill } from '../components/ui';
import { Guard } from '../components/admin';

interface Requests {
  total: number; p50_ms: number | null; p95_ms: number | null; max_ms: number | null;
  kinds: { kind: string; n: number; avg_ms: number | null; max_ms: number | null; errors: number }[];
  hours: { hour: string; n: number; avg_ms: number | null }[];
  outcomes: { outcome: string; n: number }[];
  recent: { update_id: number; kind: string | null; ms: number | null; ok: number | null; outcome: string | null; received_at: string; user_id: string | null; org_id: string | null;
    user_name: string | null; user_email: string | null; org_name: string | null; key_label: string | null; key_prefix: string | null }[];
}
interface BotUser {
  ref: string; user_id: string | null; user_name: string | null; user_email: string | null; org_id: string | null; org_name: string | null; role: string | null;
  bot_key_id: string | null; key_label: string | null; key_prefix: string | null; key_revoked_at: string | null; linked_at: string; last_seen_at: string | null;
  requests_24h: number; requests_7d: number; last_request: string | null;
}
interface Broadcasts { items: { id: string; target: string; org_name: string | null; text: string; chats: number; sent: number; failed: number; created_at: string; created_by_name: string | null }[] }

const S = {
  vi: {
    req: 'Nhật ký request bot', reqSub: 'Ai gửi, thuộc doanh nghiệp và key nào, yêu cầu gì (lệnh, nút, menu), kết quả và thời gian xử lý. Không lưu nội dung tin nhắn.',
    total: 'Request 24h', p50: 'Trung vị', p95: 'p95', max: 'Chậm nhất', kind: 'Yêu cầu', count: 'Số lượng', avg: 'TB (ms)', errors: 'Lỗi', none: 'Chưa có request nào.',
    slow: 'Độ trễ p95 trên 3 giây — thường do câu trả lời AI hoặc nhiều truy vấn D1; xem cột "Chậm nhất" theo loại.',
    allOrgs: 'Mọi doanh nghiệp', allOutcomes: 'Mọi kết quả', time: 'Thời gian', who: 'Người dùng', org: 'Doanh nghiệp', key: 'Key', what: 'Yêu cầu', result: 'Kết quả', dur: 'Xử lý',
    byKind: 'Theo loại yêu cầu (24h)', clear: 'Bỏ lọc', unlinked: 'chưa liên kết',
    users: 'Người dùng bot', usersSub: 'Các tài khoản đã liên kết Telegram: doanh nghiệp đang chọn, key đã kích hoạt, hoạt động gần đây.', role: 'Vai trò', lastSeen: 'Hoạt động', req24: '24h', req7: '7 ngày', last: 'Gần nhất', noUsers: 'Chưa có ai liên kết bot.', viewLog: 'Xem log',
    bc: 'Gửi tin nhắn tới doanh nghiệp', bcSub: 'Gửi qua bot tới mọi chat đã liên kết của doanh nghiệp. Văn bản thuần, tối đa 3 lần/giờ, có ghi nhật ký.',
    target: 'Gửi tới', allBot: 'Tất cả doanh nghiệp đã kích hoạt bot', text: 'Nội dung', reason: 'Lý do (ghi nhật ký)', send: 'Gửi tin', inactive: ' (bot chưa kích hoạt)',
    sent: 'Đã gửi {sent}/{chats} chat ({orgs} doanh nghiệp)', history: 'Đã gửi gần đây', noHistory: 'Chưa gửi tin nào.',
    o: { ok: 'Thành công', bot_off: 'Bot chưa kích hoạt', denied: 'Không có quyền', not_linked: 'Chưa liên kết', expired: 'Nút hết hạn', rate_limited: 'Quá nhiều', error: 'Lỗi', group: 'Nhóm' } as Record<string, string>,
  },
  en: {
    req: 'Bot request log', reqSub: 'Who sent it, for which business and key, what was asked (command, button, menu), the outcome and processing time. No message text is stored.',
    total: 'Requests 24h', p50: 'Median', p95: 'p95', max: 'Slowest', kind: 'Request', count: 'Count', avg: 'Avg (ms)', errors: 'Errors', none: 'No requests yet.',
    slow: 'p95 above 3 s — usually AI answers or many D1 round trips; see "Slowest" per kind.',
    allOrgs: 'Every business', allOutcomes: 'Every outcome', time: 'Time', who: 'User', org: 'Business', key: 'Key', what: 'Request', result: 'Outcome', dur: 'Took',
    byKind: 'By request kind (24h)', clear: 'Clear filters', unlinked: 'not linked',
    users: 'Bot users', usersSub: 'Accounts linked to Telegram: selected business, activated key, recent activity.', role: 'Role', lastSeen: 'Last seen', req24: '24h', req7: '7 days', last: 'Latest', noUsers: 'Nobody has linked the bot yet.', viewLog: 'View log',
    bc: 'Message businesses', bcSub: 'Sent through the bot to every linked chat of the business. Plain text, at most 3 per hour, audited.',
    target: 'Send to', allBot: 'Every business with an active bot', text: 'Message', reason: 'Reason (audited)', send: 'Send', inactive: ' (bot not activated)',
    sent: 'Sent {sent}/{chats} chats ({orgs} businesses)', history: 'Recently sent', noHistory: 'Nothing sent yet.',
    o: { ok: 'OK', bot_off: 'Bot not activated', denied: 'Not permitted', not_linked: 'Not linked', expired: 'Button expired', rate_limited: 'Rate limited', error: 'Error', group: 'Group' } as Record<string, string>,
  },
};
const ms = (v: number | null) => (v == null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`);

const OUT_TONE: Record<string, 'ok' | 'wait' | 'bad' | 'neutral'> = { ok: 'ok', bot_off: 'wait', denied: 'bad', error: 'bad', rate_limited: 'wait', expired: 'neutral', not_linked: 'neutral', group: 'neutral' };

/** Shared filter state: the users frame can open the log for one user. */
let openUserLog: ((u: { id: string; name: string }) => void) | null = null;

export function BotRequestsFrame({ orgs }: { orgs: { id: string; name: string }[] }) {
  const { lang, fmtNumber, fmtDateTime, fmtRelative } = useI18n();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  const [org, setOrg] = useState('');
  const [outcome, setOutcome] = useState('');
  const [user, setUser] = useState<{ id: string; name: string } | null>(null);
  openUserLog = (u) => { setUser(u); setOrg(''); document.getElementById('bot-log')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  const qs = new URLSearchParams();
  if (org) qs.set('org_id', org); if (outcome) qs.set('outcome', outcome); if (user) qs.set('user_id', user.id);
  const q = useQuery<Requests>(`/admin/bot/requests${qs.toString() ? `?${qs}` : ''}`);
  return (
    <Frame id="bot-log" title={s.req} sub={s.reqSub} actions={<Button size="sm" icon="refresh" onClick={q.reload} aria-label="refresh" />}>
      <div className="stack">
        <div className="filter-row">
          <select className="select select-sm" value={org} onChange={(e) => setOrg(e.target.value)} aria-label={s.org}>
            <option value="">{s.allOrgs}</option>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <select className="select select-sm" value={outcome} onChange={(e) => setOutcome(e.target.value)} aria-label={s.result}>
            <option value="">{s.allOutcomes}</option>{Object.entries(s.o).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          {user ? <span className="tag">{s.who}: {user.name} <button type="button" className="tag-x" aria-label={s.clear} onClick={() => setUser(null)}>×</button></span> : null}
          {org || outcome || user ? <Button size="sm" variant="ghost" onClick={() => { setOrg(''); setOutcome(''); setUser(null); }}>{s.clear}</Button> : null}
        </div>
        <Loadable q={q} rows={4}>
          {(d) => !d.recent.length ? <p className="muted">{s.none}</p> : (
            <div className="stack">
              <div className="strip">
                <div className="strip-item"><span className="strip-label">{s.total}</span><span className="strip-value">{fmtNumber(d.total)}</span></div>
                <div className="strip-item"><span className="strip-label">{s.p50}</span><span className="strip-value">{ms(d.p50_ms)}</span></div>
                <div className="strip-item"><span className="strip-label">{s.p95}</span><span className="strip-value">{ms(d.p95_ms)}</span></div>
                <div className="strip-item"><span className="strip-label">{s.max}</span><span className="strip-value">{ms(d.max_ms)}</span></div>
              </div>
              {(d.p95_ms ?? 0) > 3000 ? <Notice tone="warn" icon="clock">{s.slow}</Notice> : null}
              {d.hours.length > 1 ? (
                <div className="bars" aria-hidden="true">
                  {d.hours.map((h) => <span key={h.hour} title={`${h.hour}:00 · ${h.n} · ${ms(h.avg_ms)}`} style={{ height: `${Math.max(6, (h.n / Math.max(...d.hours.map((x) => x.n))) * 100)}%` }} />)}
                </div>
              ) : null}
              <div className="table-wrap">
                <table className="table stack-sm-table">
                  <thead><tr><th scope="col">{s.time}</th><th scope="col">{s.who}</th><th scope="col">{s.org}</th><th scope="col">{s.key}</th><th scope="col">{s.what}</th><th scope="col">{s.result}</th><th scope="col" className="r">{s.dur}</th></tr></thead>
                  <tbody>{d.recent.slice(0, 100).map((r) => (
                    <tr key={r.update_id}>
                      <td className="nowrap small" title={fmtDateTime(r.received_at)}>{fmtRelative(r.received_at)}</td>
                      <td data-label={s.who} className="small">{r.user_name ? <><span className="break">{r.user_name}</span><div className="row-sub break">{r.user_email}</div></> : <span className="faint">{s.unlinked}</span>}</td>
                      <td data-label={s.org} className="small break">{r.org_name ?? '—'}</td>
                      <td data-label={s.key} className="small">{r.key_label ? <>{r.key_label}<div className="row-sub mono">nbk_{r.key_prefix}</div></> : <span className="faint">—</span>}</td>
                      <td data-label={s.what} className="small mono break">{r.kind ?? '—'}</td>
                      <td data-label={s.result}><Pill tone={OUT_TONE[r.outcome ?? 'error'] ?? 'neutral'}>{s.o[r.outcome ?? ''] ?? r.outcome ?? '—'}</Pill></td>
                      <td data-label={s.dur} className={'r num small' + ((r.ms ?? 0) > 5000 ? ' overdue' : '')}>{ms(r.ms)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              {d.kinds.length ? (
                <details>
                  <summary className="small">{s.byKind}</summary>
                  <div className="table-wrap" style={{ marginTop: 8 }}><table className="table">
                    <thead><tr><th scope="col">{s.kind}</th><th scope="col" className="r">{s.count}</th><th scope="col" className="r">{s.avg}</th><th scope="col" className="r">{s.max}</th><th scope="col" className="r">{s.errors}</th></tr></thead>
                    <tbody>{d.kinds.map((k) => (
                      <tr key={k.kind}><td className="mono small">{k.kind}</td><td className="r num">{fmtNumber(k.n)}</td><td className="r num">{k.avg_ms ?? '—'}</td>
                        <td className={'r num' + ((k.max_ms ?? 0) > 5000 ? ' overdue' : '')}>{ms(k.max_ms)}</td><td className={'r num' + (k.errors ? ' overdue' : '')}>{k.errors}</td></tr>
                    ))}</tbody>
                  </table></div>
                </details>
              ) : null}
            </div>
          )}
        </Loadable>
      </div>
    </Frame>
  );
}

export function BotUsersFrame() {
  const { lang, fmtNumber, fmtRelative, fmtDateTime } = useI18n();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  const q = useQuery<{ items: BotUser[] }>('/admin/bot/users');
  return (
    <Frame title={s.users} sub={s.usersSub} flush actions={<Button size="sm" icon="refresh" onClick={q.reload} aria-label="refresh" />}>
      <Loadable q={q} rows={3}>
        {(d) => !d.items.length ? <div className="pad-sm"><p className="muted">{s.noUsers}</p></div> : (
          <div className="table-wrap">
            <table className="table stack-sm-table">
              <thead><tr><th scope="col">{s.who}</th><th scope="col">{s.org}</th><th scope="col">{s.key}</th><th scope="col">{s.lastSeen}</th><th scope="col" className="r">{s.req24}</th><th scope="col" className="r">{s.req7}</th><th scope="col"><span className="sr-only">log</span></th></tr></thead>
              <tbody>{d.items.map((u) => (
                <tr key={u.ref}>
                  <td><span className="row-title break">{u.user_name ?? '—'}</span><div className="row-sub break">{u.user_email}</div></td>
                  <td data-label={s.org} className="small">{u.org_name ?? '—'}{u.role ? <div className="row-sub">{u.role}</div> : null}</td>
                  <td data-label={s.key} className="small">{u.key_label ? <>{u.key_label}{u.key_revoked_at ? <> <Pill tone="bad">REVOKED</Pill></> : null}<div className="row-sub mono">nbk_{u.key_prefix}</div></> : <span className="faint">—</span>}</td>
                  <td data-label={s.lastSeen} className="small" title={fmtDateTime(u.last_seen_at)}>{u.last_seen_at ? fmtRelative(u.last_seen_at) : '—'}{u.last_request ? <div className="row-sub mono">{u.last_request}</div> : null}</td>
                  <td data-label={s.req24} className="r num">{fmtNumber(u.requests_24h)}</td>
                  <td data-label={s.req7} className="r num">{fmtNumber(u.requests_7d)}</td>
                  <td>{u.user_id ? <Button size="sm" variant="ghost" onClick={() => openUserLog?.({ id: u.user_id!, name: u.user_name ?? u.user_id! })}>{s.viewLog}</Button> : null}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Loadable>
    </Frame>
  );
}

export function BotBroadcastFrame({ orgs }: { orgs: { id: string; name: string; active: boolean }[] }) {
  const { lang, fmtDateTime, errorText } = useI18n();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  const hist = useQuery<Broadcasts>('/admin/bot/broadcasts');
  const [target, setTarget] = useState('ALL');
  const [text, setText] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ tone: 'ok' | 'bad'; msg: string } | null>(null);
  const send = async () => {
    setBusy(true); setRes(null);
    try {
      const r = await api<{ orgs: number; chats: number; sent: number }>('/admin/bot/broadcast', { body: { target, text: text.trim(), reason: reason.trim() } });
      setRes({ tone: 'ok', msg: s.sent.replace('{sent}', String(r.sent)).replace('{chats}', String(r.chats)).replace('{orgs}', String(r.orgs)) });
      setText(''); setReason(''); hist.reload();
    } catch (e) { setRes({ tone: 'bad', msg: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Frame title={s.bc} sub={s.bcSub}>
      <Guard>{(dis) => (
        <div className="stack">
          <F label={s.target}>{(id) => (
            <select id={id} className="select" value={target} disabled={dis} onChange={(e) => setTarget(e.target.value)}>
              <option value="ALL">{s.allBot}</option>
              {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}{o.active ? '' : s.inactive}</option>)}
            </select>
          )}</F>
          <F label={s.text}>{(id) => <textarea id={id} className="textarea" rows={4} maxLength={3000} value={text} disabled={dis} onChange={(e) => setText(e.target.value)} />}</F>
          <F label={s.reason}>{(id) => <input id={id} className="input" maxLength={500} value={reason} disabled={dis} onChange={(e) => setReason(e.target.value)} />}</F>
          <div><Button variant="primary" icon="send" busy={busy} disabled={dis || text.trim().length < 3 || reason.trim().length < 5} onClick={() => void send()}>{s.send}</Button></div>
          {res ? <Notice tone={res.tone} icon={res.tone === 'ok' ? 'check' : 'alert'}>{res.msg}</Notice> : null}
        </div>
      )}</Guard>
      <h3 className="small faint" style={{ marginTop: 16 }}>{s.history}</h3>
      <Loadable q={hist} rows={2}>
        {(d) => !d.items.length ? <p className="muted small">{s.noHistory}</p> : (
          <ul className="stack-sm" style={{ listStyle: 'none', padding: 0 }}>
            {d.items.slice(0, 10).map((b) => (
              <li key={b.id} className="small"><span className="faint">{fmtDateTime(b.created_at)}</span> · <strong>{b.target === 'ALL' ? s.allBot : b.org_name ?? b.target}</strong> · <Pill tone={b.failed ? 'wait' : 'ok'}>{b.sent}/{b.chats}</Pill> · {b.created_by_name ?? ''}
                <div className="faint break" style={{ whiteSpace: 'pre-wrap' }}>{b.text.length > 200 ? b.text.slice(0, 200) + '…' : b.text}</div></li>
            ))}
          </ul>
        )}
      </Loadable>
    </Frame>
  );
}
