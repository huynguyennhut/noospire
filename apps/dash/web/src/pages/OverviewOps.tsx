// Overview: what is live now, one-button assessment with ETA, charts over the period, and security news.
// Data: GET /orgs/:id/overview/ops. Colour carries severity or state only (and always beside a label).
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n } from '../i18n';
import type { Action } from '../lib/types';
import { Button, Empty, Frame, Notice, Pill, Segmented, useToast } from '../components/ui';
import { useOrgHref } from '../components/Shell';

type Sev = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
type Counts = Record<Sev, number>;
interface Live { asset_id: string; name: string; host: string; main: boolean; up: boolean | null; status: number | null; latency_ms: number | null; at: string | null; uptime_24h: number | null; avg_ms_24h: number | null; hours: ({ up: number; n: number; ms: number } | null)[] }
export interface Ops {
  at: string; days: number; live: Live[]; system: { bot: string; scanner: string; scanner_at: string | null };
  issues: { total: number; raw: number; by_severity: Counts; top: { title: string; severity: Sev; cvss: number | null; count: number; assets: string[] }[] };
  top_assets: { asset_id: string; name: string; counts: Counts }[]; age: number[]; closed: { n: number; avg_days: number | null };
  new_by_severity: ({ day: string } & Counts)[]; posture: { day: string; aggregate: number | null }[];
  scans: { day: string; ok: number; partial: number; failed: number }[]; engines: { engine_id: string; ok: number; failed: number; last_at: string | null; avg_s: number | null }[];
  batch: { id: string; status: string; source: string; profile_id: string; total: number; created_at: string; finished_at: string | null; timing: { done: number; total: number; elapsed_ms: number; eta_ms: number | null; eta_at: string | null }; results: Record<string, number> } | null;
  next: { quick: string | null; deep: string | null } | null; quota: { used: number; limit: number };
  news: { url: string; source: string; title: string; summary: string | null; published_at: string }[];
}
interface Profiles { consent: { text_version: string; vi: string; en: string }; items: { id: string; name: { vi: string; en: string }; requires_consent: boolean }[] }

const S = {
  vi: {
    live: 'Hệ thống đang hoạt động?', liveSub: 'Kiểm tra từ mạng Cloudflare: trang chính mỗi phút, các trang khác luân phiên.', up: 'Hoạt động', down: 'Không phản hồi', wait: 'Chờ kiểm tra', noLive: 'Chưa có địa chỉ web nào đã xác minh để theo dõi.',
    uptime: 'Hoạt động 24 giờ', latency: 'Phản hồi', checked: 'kiểm tra', hours: '24 giờ qua, mỗi ô một giờ (trái cũ, phải mới)', bot: 'Bot Telegram', scanner: 'Máy quét', on: 'đang chạy', off: 'mất kết nối', standby: 'máy dự phòng', others: 'Các trang khác',
    scan: 'Đánh giá thủ công', scanSub: 'Bấm một nút, NoosPire tự quét toàn bộ tài sản đã xác minh và trong phạm vi.', start: 'Quét toàn bộ ngay', agree: 'Khi bấm nút, bạn đồng ý:', running: 'Đang quét', elapsed: 'Đã chạy', eta: 'Dự kiến xong', left: 'còn khoảng', noEta: 'chưa đủ dữ liệu để ước tính', stop: 'Dừng', last: 'Lần quét gần nhất', took: 'mất', started: 'Đã bắt đầu quét', quota: 'Hôm nay đã quét', nextDeep: 'Quét sâu kế tiếp', nextQuick: 'Kiểm tra cấu hình kế tiếp', noPerm: 'Tài khoản của bạn không có quyền quét.',
    issues: 'Vấn đề đang mở theo mức độ', issuesSub: 'Đã gộp các phát hiện trùng nhau, cùng cách đếm với báo cáo PDF.', fromRaw: 'gộp từ {n} phát hiện', newSev: 'Phát hiện mới theo ngày', posture: 'Chỉ số bảo mật theo ngày', scans: 'Lượt quét theo ngày', assets: 'Tài sản có nhiều vấn đề nhất', top: 'Vấn đề cần xử lý trước', age: 'Phát hiện đang mở đã tồn tại bao lâu', ageSub: 'Không tính mức Thông tin.', engines: 'Công cụ quét', lat: 'Thời gian phản hồi của {h}, 24 giờ', closed: 'Đã khắc phục trong kỳ', avgFix: 'trung bình {d} ngày',
    ages: ['Dưới 7 ngày', '7–30 ngày', '30–90 ngày', 'Trên 90 ngày'], ok: 'Hoàn tất', partial: 'Một phần', failed: 'Lỗi', none: 'Chưa có dữ liệu trong kỳ này.', fewDays: 'Cần ít nhất 2 ngày dữ liệu để vẽ.', hosts: 'nơi', table: 'Xem dạng bảng', day: 'Ngày', engine: 'Công cụ', avg: 'Trung bình', lastOk: 'Lần cuối', news: 'Tin bảo mật mới', newsSub: 'CISA, NCSC (Anh), SANS ISC, The Hacker News, BleepingComputer, Krebs on Security. Bấm để mở nguồn.', noNews: 'Chưa tải được tin.', kev: 'Lỗ hổng đang bị khai thác (CISA KEV)', more: 'Xem tất cả', score: 'Điểm', matched: 'liên quan tài sản của bạn',
    sev: { CRITICAL: 'Nghiêm trọng', HIGH: 'Cao', MEDIUM: 'Trung bình', LOW: 'Thấp', INFO: 'Thông tin' } as Record<Sev, string>,
  },
  en: {
    live: 'Is everything up?', liveSub: 'Checked from Cloudflare’s network: the main site every minute, the others in turn.', up: 'Up', down: 'Not responding', wait: 'Waiting for a check', noLive: 'No verified web address to watch yet.',
    uptime: 'Uptime, 24 hours', latency: 'Response', checked: 'checked', hours: 'Last 24 hours, one cell per hour (oldest left)', bot: 'Telegram bot', scanner: 'Scanner', on: 'running', off: 'offline', standby: 'standby', others: 'Other sites',
    scan: 'Manual assessment', scanSub: 'One button: NoosPire scans every verified, in-scope asset.', start: 'Scan everything now', agree: 'By pressing the button you agree:', running: 'Scanning', elapsed: 'Elapsed', eta: 'Expected to finish', left: 'about', noEta: 'not enough data to estimate', stop: 'Stop', last: 'Last scan', took: 'took', started: 'Scan started', quota: 'Scans today', nextDeep: 'Next deep scan', nextQuick: 'Next configuration check', noPerm: 'Your account cannot start scans.',
    issues: 'Open issues by severity', issuesSub: 'Duplicates merged, counted the same way as the PDF report.', fromRaw: 'merged from {n} findings', newSev: 'New findings per day', posture: 'Security index per day', scans: 'Scans per day', assets: 'Assets with the most issues', top: 'Fix these first', age: 'Age of open findings', ageSub: 'Informational findings left out.', engines: 'Scan engines', lat: 'Response time of {h}, 24 hours', closed: 'Fixed in this period', avgFix: '{d} days on average',
    ages: ['Under 7 days', '7–30 days', '30–90 days', 'Over 90 days'], ok: 'Completed', partial: 'Partial', failed: 'Failed', none: 'No data in this period.', fewDays: 'Needs at least 2 days of data.', hosts: 'places', table: 'Show as a table', day: 'Day', engine: 'Engine', avg: 'Average', lastOk: 'Last', news: 'Security news', newsSub: 'CISA, NCSC (UK), SANS ISC, The Hacker News, BleepingComputer, Krebs on Security. Click to open the source.', noNews: 'No news loaded yet.', kev: 'Actively exploited (CISA KEV)', more: 'See all', score: 'Score', matched: 'affects your assets',
    sev: { CRITICAL: 'Critical', HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low', INFO: 'Info' } as Record<Sev, string>,
  },
};
const COLOR: Record<string, string> = { CRITICAL: 'var(--crit)', HIGH: 'var(--high)', MEDIUM: 'var(--med)', LOW: 'var(--low)', INFO: 'var(--info)', ok: 'var(--low)', partial: 'var(--med)', failed: 'var(--crit)' };
const SEVS: Sev[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ''));
const useS = () => { const i = useI18n(); return { ...i, s: S[i.lang === 'en' ? 'en' : 'vi'] }; };
export const span = (ms: number, en: boolean) => { const m = Math.max(1, Math.round(ms / 60_000)); const h = Math.floor(m / 60); return h ? `${h} ${en ? 'h' : 'giờ'}${m % 60 ? ` ${m % 60} ${en ? 'min' : 'phút'}` : ''}` : `${m} ${en ? 'min' : 'phút'}`; };
const ACTIVE = new Set(['QUEUED', 'RUNNING']);

type OpsQuery = ReturnType<typeof useQuery<Ops>>;
export function useOps(days: number): OpsQuery {
  const org = useOrg();
  const q = useQuery<Ops>(`/orgs/${org.orgId}/overview/ops?days=${days}`);
  const busy = !!q.data?.batch && ACTIVE.has(q.data.batch.status);
  const { reload } = q;
  useEffect(() => {
    const h = window.setInterval(() => { if (!document.hidden) reload(); }, busy ? 60_000 : 300_000);
    return () => window.clearInterval(h);
  }, [busy, days]); // eslint-disable-line react-hooks/exhaustive-deps
  return q;
}

/* ---------------- chart pieces ---------------- */
const W = 560, H = 170, PL = 34, PR = 6, PT = 8, PB = 22;
const nice = (m: number) => { if (m <= 4) return Math.max(1, Math.ceil(m)); const p = 10 ** Math.floor(Math.log10(m)); return [1, 2, 4, 5, 10].map((x) => x * p).find((x) => x >= m)!; };

function Legend({ items }: { items: { key: string; label: string; n?: number }[] }) {
  return <div className="ops-legend">{items.map((x) => <span key={x.key}><i className="ops-key" style={{ background: COLOR[x.key] ?? 'var(--ink)' }} aria-hidden="true" />{x.label}{x.n !== undefined ? ` ${x.n}` : ''}</span>)}</div>;
}

/** Stacked columns, one per day. Hover, focus or tap a day to read its numbers. */
function Columns({ rows, keys, labels, aria }: { rows: ({ day: string } & Record<string, number | string>)[]; keys: string[]; labels: Record<string, string>; aria: string }) {
  const { s, fmtDate } = useS();
  const [at, setAt] = useState<number | null>(null);
  const val = (r: (typeof rows)[number], k: string) => Number(r[k] ?? 0);
  const sum = (r: (typeof rows)[number]) => keys.reduce((a, k) => a + val(r, k), 0);
  const used = keys.filter((k) => rows.some((r) => val(r, k) > 0));
  if (!used.length) return <p className="muted">{s.none}</p>;
  const max = nice(Math.max(...rows.map(sum)));
  const step = (W - PL - PR) / rows.length;
  const bw = Math.min(26, Math.max(2, step - 3));
  const y = (v: number) => PT + (H - PT - PB) * (1 - v / max);
  const cur = at === null ? null : rows[at];
  return (
    <div className="chart">
      <Legend items={used.map((k) => ({ key: k, label: labels[k], n: rows.reduce((a, r) => a + val(r, k), 0) }))} />
      <div className="ops-read" aria-live="polite">{cur ? `${fmtDate(cur.day)}: ${used.filter((k) => val(cur, k)).map((k) => `${labels[k]} ${val(cur, k)}`).join(' · ') || 0}` : ''}</div>
      <svg viewBox={`0 0 ${W} ${H}`} className="ops-svg" role="img" aria-label={aria} onMouseLeave={() => setAt(null)}>
        {[...new Set([0, Math.round(max / 2), max])].map((v) => <g key={v}><line x1={PL} x2={W - PR} y1={y(v)} y2={y(v)} className="grid" /><text x={PL - 6} y={y(v) + 4} textAnchor="end" className="axis">{v}</text></g>)}
        {rows.map((r, i) => {
          let base = 0;
          const x = PL + step * i + (step - bw) / 2;
          return (
            <g key={r.day}>
              {[...used].reverse().map((k) => {
                const v = val(r, k);
                if (!v) return null;
                const top = y(base + v); const h = y(base) - top; base += v;
                return <rect key={k} x={x} y={top} width={bw} height={Math.max(1, h - 1)} rx={Math.min(2, bw / 2)} fill={COLOR[k]} />;
              })}
              <rect className="hit" x={PL + step * i} y={PT} width={step} height={H - PT - PB} onMouseEnter={() => setAt(i)} onClick={() => setAt(i)} />
            </g>
          );
        })}
        <text x={PL} y={H - 5} className="axis">{fmtDate(rows[0].day)}</text>
        <text x={W - PR} y={H - 5} textAnchor="end" className="axis">{fmtDate(rows[rows.length - 1].day)}</text>
      </svg>
      <details className="more"><summary>{s.table}</summary>
        <div className="table-wrap"><table className="table">
          <thead><tr><th scope="col">{s.day}</th>{used.map((k) => <th key={k} scope="col" className="r">{labels[k]}</th>)}</tr></thead>
          <tbody>{rows.filter(sum).map((r) => <tr key={r.day}><td>{fmtDate(r.day)}</td>{used.map((k) => <td key={k} className="r num">{val(r, k)}</td>)}</tr>)}</tbody>
        </table></div>
      </details>
    </div>
  );
}

/** One line; gaps where there is no value. */
function Line({ points, unit, max: fixed, aria }: { points: { label: string; v: number | null }[]; unit: string; max?: number; aria: string }) {
  const { s } = useS();
  const [at, setAt] = useState<number | null>(null);
  const have = points.filter((p) => p.v !== null);
  if (have.length < 2) return <p className="muted">{have.length ? `${have[0].label}: ${have[0].v}${unit}. ` : ''}{s.fewDays.replace('2 ngày', '2 mốc').replace('2 days', '2 points')}</p>;
  const max = fixed ?? nice(Math.max(...have.map((p) => p.v!)));
  const step = (W - PL - PR) / (points.length - 1);
  const x = (i: number) => PL + step * i;
  const y = (v: number) => PT + (H - PT - PB) * (1 - v / max);
  let d = ''; let pen = false;
  points.forEach((p, i) => { if (p.v === null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)} `; pen = true; });
  const cur = at !== null ? points[at] : null;
  return (
    <div className="chart">
      <div className="ops-read" aria-live="polite">{cur ? `${cur.label}: ${cur.v === null ? '—' : `${cur.v}${unit}`}` : `${have[have.length - 1].label}: ${have[have.length - 1].v}${unit}`}</div>
      <svg viewBox={`0 0 ${W} ${H}`} className="ops-svg" role="img" aria-label={aria} onMouseLeave={() => setAt(null)}>
        {[...new Set([0, Math.round(max / 2), max])].map((v) => <g key={v}><line x1={PL} x2={W - PR} y1={y(v)} y2={y(v)} className="grid" /><text x={PL - 6} y={y(v) + 4} textAnchor="end" className="axis">{v}</text></g>)}
        <path d={d} fill="none" stroke="var(--ink)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {points.map((p, i) => p.v !== null && (points.length <= 31 || i === at) ? <circle key={i} cx={x(i)} cy={y(p.v)} r={i === at ? 5 : 2.5} fill="var(--ink)" stroke="var(--panel)" strokeWidth={i === at ? 2 : 0} /> : null)}
        {points.map((_, i) => <rect key={i} className="hit" style={{ fill: 'transparent' }} x={x(i) - step / 2} y={PT} width={step} height={H - PT - PB} onMouseEnter={() => setAt(i)} onClick={() => setAt(i)} />)}
        <text x={PL} y={H - 5} className="axis">{points[0].label}</text>
        <text x={W - PR} y={H - 5} textAnchor="end" className="axis">{points[points.length - 1].label}</text>
      </svg>
    </div>
  );
}

function Bar({ head, right, parts, max, title }: { head: ReactNode; right: ReactNode; parts: { key: string; n: number }[]; max: number; title?: string }) {
  return (
    <div className="ops-bar" title={title}>
      <div className="ops-bar-head"><span>{head}</span><span className="num">{right}</span></div>
      <div className="ops-track" aria-hidden="true">{parts.filter((p) => p.n).map((p) => <i key={p.key} style={{ width: `${(p.n / max) * 100}%`, background: COLOR[p.key] ?? 'var(--ink)' }} />)}</div>
    </div>
  );
}

function Beat({ hours, label }: { hours: Live['hours']; label: string }) {
  return <div className="ops-beat" role="img" aria-label={label} title={label}>{hours.map((h, i) => <i key={i} className={!h ? '' : h.up === h.n ? 'up' : h.up ? 'part' : 'down'} title={h ? `${Math.round((h.up / h.n) * 100)}% · ${h.ms} ms` : '—'} />)}</div>;
}

/* ---------------- sections ---------------- */
function LiveFrame({ d }: { d: Ops }) {
  const { s, fmtRelative, fmtNumber } = useS();
  const pill = (x: Live) => <Pill tone={x.up === null ? 'neutral' : x.up ? 'ok' : 'bad'}>{x.up === null ? s.wait : x.up ? s.up : s.down}</Pill>;
  const sub = (x: Live) => [x.status ? `HTTP ${x.status}` : '', x.latency_ms !== null && x.up ? `${fmtNumber(x.latency_ms)} ms` : '', x.uptime_24h !== null ? `24h ${x.uptime_24h}%` : ''].filter(Boolean).join(' · ');
  const [main, others] = [d.live.filter((x) => x.main), d.live.filter((x) => !x.main)];
  return (
    <Frame title={s.live} sub={s.liveSub}>
      {!d.live.length ? <Notice icon="info">{s.noLive}</Notice> : (
        <div className="stack">
          {main.map((x) => (
            <div key={x.asset_id} className="stack-sm">
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}><strong className="big-num" style={{ fontSize: 22 }}>{x.host}</strong>{pill(x)}</div>
              <span className="faint small">{sub(x)}{x.at ? ` · ${s.checked} ${fmtRelative(x.at)}` : ''}</span>
              <Beat hours={x.hours} label={`${x.host}: ${s.hours}`} />
              <span className="faint small">{s.hours}</span>
            </div>
          ))}
          {others.length ? <div>{others.map((x) => (
            <div key={x.asset_id} className="ops-site">{pill(x)}<span className="min0" style={{ overflowWrap: 'anywhere' }}>{x.host}</span><span className="faint small num">{sub(x)}</span><Beat hours={x.hours} label={`${x.host}: ${s.hours}`} /></div>
          ))}</div> : null}
        </div>
      )}
      <div className="chips" style={{ marginTop: 14 }}>
        <Pill tone={d.system.bot === 'alive' ? 'ok' : 'wait'}>{s.bot}: {d.system.bot === 'alive' ? s.on : s.standby}</Pill>
        <Pill tone={d.system.scanner === 'alive' ? 'ok' : 'bad'}>{s.scanner}: {d.system.scanner === 'alive' ? s.on : s.off}</Pill>
      </div>
    </Frame>
  );
}

function ScanFrame({ d, reload }: { d: Ops; reload: () => void }) {
  const { s, lang, fmtDateTime, errorText } = useS();
  const en = lang === 'en';
  const org = useOrg();
  const toast = useToast();
  const canRun = org.can('scan.run' as Action) && !org.readOnly;
  const p = useQuery<Profiles>(canRun ? `/orgs/${org.orgId}/scan-profiles` : null);
  const items = (p.data?.items ?? []).filter((x) => ['QUICK', 'STANDARD', 'ADVANCED'].includes(x.id));
  const [pick, setPick] = useState('ADVANCED');
  const [busy, setBusy] = useState(false);
  const prof = items.find((x) => x.id === pick) ?? items[0];
  const b = d.batch;
  const live = b && ACTIVE.has(b.status);
  const run = async () => {
    if (!prof || !p.data) return;
    setBusy(true);
    try {
      await api(`/orgs/${org.orgId}/scan-batches`, { body: { profile_id: prof.id, ...(prof.requires_consent ? { consent: { accepted: true, text_version: p.data.consent.text_version } } : {}) } });
      toast(s.started); reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  const stop = async () => {
    if (!b) return;
    try { await api(`/orgs/${org.orgId}/scan-batches/${b.id}/cancel`, { body: {} }); reload(); } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <Frame title={s.scan} sub={s.scanSub}>
      <div className="stack">
        {live ? (
          <div className="stack-sm" aria-live="polite">
            <div className="row-between"><Pill tone="run">{s.running} · {items.find((x) => x.id === b.profile_id)?.name[en ? 'en' : 'vi'] ?? b.profile_id}</Pill><strong className="num">{b.timing.done}/{b.total}</strong></div>
            <div className="auto-progress" role="progressbar" aria-valuemin={0} aria-valuemax={b.total} aria-valuenow={b.timing.done}><span style={{ width: `${b.total ? (b.timing.done / b.total) * 100 : 0}%` }} /></div>
            <dl className="ops-kv">
              <dt>{s.elapsed}</dt><dd>{span(b.timing.elapsed_ms, en)}</dd>
              <dt>{s.eta}</dt><dd>{b.timing.eta_at ? `${fmtDateTime(b.timing.eta_at)} (${s.left} ${span(b.timing.eta_ms!, en)}${en ? ' left' : ''})` : s.noEta}</dd>
            </dl>
            {org.can('scan.cancel' as Action) ? <div><Button size="sm" variant="ghost" icon="x" onClick={() => void stop()}>{s.stop}</Button></div> : null}
          </div>
        ) : canRun && prof ? (
          <>
            <Segmented label={s.scan} value={prof.id} onChange={setPick} options={items.map((x) => ({ value: x.id, label: x.name[en ? 'en' : 'vi'] }))} />
            <div><Button variant="primary" icon="refresh" busy={busy} onClick={() => void run()}>{s.start}</Button></div>
            {prof.requires_consent && p.data ? <p className="faint small" style={{ margin: 0 }}>{s.agree} {p.data.consent[en ? 'en' : 'vi']}</p> : null}
          </>
        ) : canRun ? null : <Notice icon="info">{s.noPerm}</Notice>}
        <dl className="ops-kv">
          {b && !live ? <><dt>{s.last}</dt><dd>{fmtDateTime(b.finished_at ?? b.created_at)} · {s.took} {span(b.timing.elapsed_ms, en)} · {[[s.ok, b.results.SUCCEEDED], [s.partial, b.results.PARTIAL], [s.failed, b.results.FAILED]].filter((x) => x[1]).map((x) => `${x[1]} ${String(x[0]).toLowerCase()}`).join(', ')}</dd></> : null}
          {d.next?.deep ? <><dt>{s.nextDeep}</dt><dd>{fmtDateTime(d.next.deep)}</dd></> : null}
          {d.next?.quick ? <><dt>{s.nextQuick}</dt><dd>{fmtDateTime(d.next.quick)}</dd></> : null}
          <dt>{s.quota}</dt><dd className="num">{d.quota.used} / {d.quota.limit}</dd>
        </dl>
      </div>
    </Frame>
  );
}

function Failed({ q }: { q: OpsQuery }) {
  const { errorText } = useI18n();
  return q.error ? <Notice tone="bad" icon="alert">{errorText(q.error)}</Notice> : null;
}

export function OpsTop({ q }: { q: OpsQuery }) {
  if (!q.data) return <Failed q={q} />;
  return <div className="ops-grid"><LiveFrame d={q.data} /><ScanFrame d={q.data} reload={q.reload} /></div>;
}

export function OpsCharts({ q }: { q: OpsQuery }) {
  const { s, fmtDate, fmtRelative, lang } = useS();
  const href = useOrgHref();
  const d = q.data;
  if (!d) return null;
  const sevMax = Math.max(1, ...SEVS.map((x) => d.issues.by_severity[x]));
  const total = (c: Counts) => c.CRITICAL + c.HIGH + c.MEDIUM + c.LOW;
  const assetMax = Math.max(1, ...d.top_assets.map((a) => total(a.counts)));
  const ageMax = Math.max(1, ...d.age);
  const main = d.live.find((x) => x.main);
  const hour = (i: number) => new Date((Math.floor(Date.parse(d.at) / 3600_000) - 23 + i) * 3600_000).toLocaleTimeString(lang === 'en' ? 'en-GB' : 'vi-VN', { hour: '2-digit', minute: '2-digit' });
  return (
    <div className="ops-cols">
      <Frame title={s.issues} sub={s.issuesSub}>
        <p className="big-num num" style={{ marginTop: 0 }}>{d.issues.total} <span className="faint small">{fill(s.fromRaw, { n: d.issues.raw })}</span></p>
        {SEVS.map((x) => <Bar key={x} head={s.sev[x]} right={d.issues.by_severity[x]} parts={[{ key: x, n: d.issues.by_severity[x] }]} max={sevMax} />)}
      </Frame>
      <Frame title={s.top}>
        {d.issues.top.length ? <ul className="list">{d.issues.top.slice(0, 6).map((x) => (
          <li key={x.title} style={{ padding: '8px 0' }}><span className="ops-legend"><span><i className="ops-key" style={{ background: COLOR[x.severity] }} aria-hidden="true" />{s.sev[x.severity]}{x.cvss ? ` · CVSS ${x.cvss}` : ''} · {x.count} {s.hosts}</span></span><div className="row-title">{x.title}</div><div className="row-sub">{x.assets.join(', ')}</div></li>
        ))}</ul> : <p className="muted">{s.none}</p>}
      </Frame>
      <Frame title={s.newSev}><Columns rows={d.new_by_severity as never} keys={SEVS} labels={s.sev} aria={s.newSev} /></Frame>
      <Frame title={s.scans}><Columns rows={d.scans as never} keys={['failed', 'partial', 'ok']} labels={{ ok: s.ok, partial: s.partial, failed: s.failed }} aria={s.scans} /></Frame>
      <Frame title={s.posture}><Line points={d.posture.map((x) => ({ label: fmtDate(x.day), v: x.aggregate === null ? null : Math.round(x.aggregate) }))} unit="/100" max={100} aria={s.posture} /></Frame>
      {main ? <Frame title={fill(s.lat, { h: main.host })}><Line points={main.hours.map((h, i) => ({ label: hour(i), v: h && h.ms ? h.ms : null }))} unit=" ms" aria={fill(s.lat, { h: main.host })} /></Frame> : null}
      <Frame title={s.assets}>
        {d.top_assets.length ? <><Legend items={SEVS.slice(0, 4).filter((k) => d.top_assets.some((a) => a.counts[k])).map((k) => ({ key: k, label: s.sev[k] }))} /><div style={{ marginTop: 12 }}>{d.top_assets.map((a) => (
          <Bar key={a.asset_id} head={<Link to={href(`assets/${a.asset_id}`)}>{a.name}</Link>} right={total(a.counts)} parts={SEVS.slice(0, 4).map((k) => ({ key: k, n: a.counts[k] }))} max={assetMax} title={SEVS.slice(0, 4).map((k) => `${s.sev[k]} ${a.counts[k]}`).join(' · ')} />
        ))}</div></> : <p className="muted">{s.none}</p>}
      </Frame>
      <Frame title={s.age} sub={s.ageSub}>
        {d.age.map((n, i) => <Bar key={i} head={s.ages[i]} right={n} parts={[{ key: 'age', n }]} max={ageMax} />)}
        <p className="faint small" style={{ marginBottom: 0 }}>{s.closed}: {d.closed.n}{d.closed.avg_days !== null ? ` (${fill(s.avgFix, { d: d.closed.avg_days })})` : ''}</p>
      </Frame>
      <Frame title={s.engines} flush>
        {d.engines.length ? <div className="table-wrap"><table className="table"><thead><tr><th scope="col">{s.engine}</th><th scope="col" className="r">{s.ok}</th><th scope="col" className="r">{s.failed}</th><th scope="col" className="r">{s.avg}</th><th scope="col">{s.lastOk}</th></tr></thead>
          <tbody>{d.engines.map((e) => <tr key={e.engine_id}><td className="mono">{e.engine_id}</td><td className="r num">{e.ok}</td><td className={`r num${e.failed ? ' overdue' : ''}`}>{e.failed}</td><td className="r num">{e.avg_s === null ? '—' : e.avg_s < 90 ? `${e.avg_s}s` : `${Math.round(e.avg_s / 60)}m`}</td><td>{e.last_at ? fmtRelative(e.last_at) : '—'}</td></tr>)}</tbody></table></div> : <Empty icon="search" title={s.none} />}
      </Frame>
    </div>
  );
}

interface Kev { days: number; relevant: KevItem[]; general: KevItem[] }
interface KevItem { id: string; cve: string | null; title: string | null; vendor: string | null; product_name: string | null; kev_date_added: string | null; matched?: boolean }
export function OpsNews({ q }: { q: OpsQuery }) {
  const { s, fmtRelative, fmtDate } = useS();
  const org = useOrg();
  const href = useOrgHref();
  const canIntel = org.can('intel.read' as Action);
  const kev = useQuery<Kev>(canIntel ? `/orgs/${org.orgId}/intel/news?days=30` : null);
  if (!q.data) return null;
  const list = [...(kev.data?.relevant ?? []).map((x) => ({ ...x, matched: true })), ...[...(kev.data?.general ?? [])].sort((a, b) => String(b.kev_date_added).localeCompare(String(a.kev_date_added)))].slice(0, 8);
  return (
    <div className="ops-grid">
      <Frame title={s.news} sub={s.newsSub} flush>
        {q.data.news.length ? <ul className="list">{q.data.news.map((n) => (
          <li key={n.url} className="list-row"><div className="grow min0"><a className="row-title plain" href={/^https:\/\//.test(n.url) ? n.url : '#'} target="_blank" rel="noopener noreferrer nofollow">{n.title}</a><div className="row-sub"><span className="tag">{n.source}</span>{fmtRelative(n.published_at)}</div></div></li>
        ))}</ul> : <Empty icon="inbox" title={s.noNews} />}
      </Frame>
      {canIntel ? (
        <Frame title={s.kev} flush actions={<Link className="btn btn-ghost btn-sm" to={href('intel')}>{s.more}</Link>}>
          {list.length ? <ul className="list">{list.map((a) => (
            <li key={a.id} className="list-row"><div className="grow min0"><div className="row-title">{a.cve ?? a.id} — {a.title ?? `${a.vendor ?? ''} ${a.product_name ?? ''}`}</div><div className="row-sub">{a.kev_date_added ? fmtDate(a.kev_date_added) : ''}{a.matched ? <Pill tone="wait">{s.matched}</Pill> : null}</div></div></li>
          ))}</ul> : <Empty icon="shield" title={s.none} />}
        </Frame>
      ) : null}
    </div>
  );
}
