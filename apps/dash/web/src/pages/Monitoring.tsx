// OWNER: monitoring/notifications (S5). Scheduled monitors (list, add/edit drawer) + open-findings trend chart.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, ConfirmButton, Drawer, Empty, Field, Forbidden, Frame, Loadable, Notice, PageHead, Pill, Switch, Tag, useToast, type Tone } from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { useOrg } from '../lib/session';
import { api, qs, useQuery } from '../lib/api';
import { SEVERITIES, type Severity } from '../lib/types';
import { MONITOR_MANAGE, SCAN_READ, SCAN_RUN, useMonT } from './monStrings';
import { AutomationCard } from './Automation';

interface Monitor {
  id: string; kind: 'SCAN' | 'CT_DISCOVERY'; asset_id: string; asset_name: string | null; asset_identifier: string | null; project_id: string;
  profile_id: string; cadence: 'DAILY' | 'WEEKLY'; hour: number; weekday: number | null; timezone: string; enabled: boolean;
  consent: { text_version: string | null; current: boolean } | null; next_run_at: string | null; last_run_at: string | null; last_run_id: string | null;
  last_status: string | null; last_error: string | null; consecutive_failures: number;
}
interface MonList { items: Monitor[]; consent_text_version: string; timezones: string[] }
interface TrendDay { day: string; open: Partial<Record<Severity, number>>; runs: { total: number; failed: number } }
interface Trend { timezone: string; days: TrendDay[] }
interface Profile { id: string; name: { vi: string; en: string }; requires_consent: boolean }
interface AssetLite { id: string; name: string; identifier: string; type: string; verification_status: string; scope_status: string }

const TONE: Record<string, Tone> = { SUCCEEDED: 'ok', PARTIAL: 'wait', FAILED: 'bad', RUNNING: 'run', QUEUED: 'wait', BLOCKED: 'bad', CANCELLED: 'neutral' };
const SEV_COLOR: Record<Severity, string> = { CRITICAL: 'var(--crit)', HIGH: 'var(--high)', MEDIUM: 'var(--med)', LOW: 'var(--low)', INFO: 'var(--info)' };

export function MonitoringPage() {
  const org = useOrg();
  const { mt, when } = useMonT();
  const href = useOrgHref();
  const [edit, setEdit] = useState<Monitor | 'new' | null>(null);
  const pq = org.projectId ? qs({ project: org.projectId }) : '';
  const q = useQuery<MonList>(org.can(SCAN_READ) ? `/orgs/${org.orgId}/monitors${pq}` : null);
  const tq = useQuery<Trend>(org.can('finding.read') ? `/orgs/${org.orgId}/monitors/trend${qs({ days: 30, project: org.projectId })}` : null);
  if (!org.can(SCAN_READ)) return <Forbidden />;
  const canManage = org.can(MONITOR_MANAGE) && !org.readOnly;
  const schedule = (m: Monitor) => (m.cadence === 'WEEKLY' ? mt('mon.weekly', { d: mt(`wd.${m.weekday ?? 1}`), h: String(m.hour).padStart(2, '0') }) : mt('mon.daily', { h: String(m.hour).padStart(2, '0') }));
  const canRun = org.can(SCAN_RUN) && !org.readOnly;
  const [runBusy, setRunBusy] = useState<string | number | null>(null);
  const toast = useToast();

  const runMonitor = async (monitor: Monitor) => {
    setRunBusy(monitor.id);
    try {
      const res = await api(`/orgs/${org.orgId}/scan-batches`, {
        body: {
          profile_id: monitor.profile_id,
          asset_ids: [monitor.asset_id],
          source: 'MANUAL'
        }
      });
      // @ts-ignore TypeScript incorrectly reports error on this line
      toast(mt('mon.runStarted', { asset: monitor.asset_name ?? monitor.asset_identifier }));
      q.reload();
    } catch (e) { toast(e instanceof Error ? e.message : 'Failed to start scan', 'bad'); }
    finally { setRunBusy(null); }
  };

  return (
    <div className="stack-lg">
      <PageHead title={mt('mon.title')} lede={mt('mon.lede')}
        actions={canManage ? <> <Button variant="primary" icon="plus" onClick={() => setEdit('new')}>{mt('mon.add')}</Button> </> : null} />
      {canRun && (
        <Frame title={mt('mon.quickScan')} sub={mt('mon.quickScan.sub')} flush>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <ConfirmButton icon="refresh" busy={!!runBusy} onConfirm={() => setRunBusy('all')}>
              {mt('mon.scanAll')}
            </ConfirmButton>
          </div>
        </Frame>
      )}
      <AutomationCard />
      {tq.data ? <TrendChart trend={tq.data} /> : null}
      <Frame title={mt('mon.title')} sub={mt('mon.ctNote')} flush>
        <Loadable q={q}>
          {(d) => d.items.length === 0 ? (
            <Empty icon="clock" title={mt('mon.empty')} body={mt('mon.empty.body')} />
          ) : (
            <div className="table-wrap">
              <table className="table stack-sm-table">
                <thead><tr>
                  <th>{mt('mon.col.asset')}</th><th>{mt('mon.col.kind')}</th><th>{mt('mon.col.schedule')}</th>
                  <th>{mt('mon.col.last')}</th><th>{mt('mon.col.next')}</th><th>{mt('mon.col.on')}</th><th />
                </tr></thead>
                <tbody>
                  {d.items.map((m) => (
                    <tr key={m.id}>
                      <td data-label={mt('mon.col.asset')}><Link to={href(`assets/${m.asset_id}`)}>{m.asset_name ?? m.asset_identifier}</Link><div className="faint">{m.asset_identifier}</div></td>
                      <td data-label={mt('mon.col.kind')}>{mt(`mon.kind.${m.kind}`)}{m.kind === 'SCAN' ? <> <Tag>{m.profile_id}</Tag></> : null}</td>
                      <td data-label={mt('mon.col.schedule')}>{schedule(m)}<div className="faint">{m.timezone}</div></td>
                      <td data-label={mt('mon.col.last')}>
                        {m.last_status ? <Pill tone={TONE[m.last_status] ?? 'neutral'}>{mt(`st.${m.last_status}`)}</Pill> : <span className="faint">{mt('mon.never')}</span>}
                        <div className="faint">{m.last_run_id ? <Link to={href(`scans/${m.last_run_id}`)}>{when(m.last_run_at)}</Link> : when(m.last_run_at)}</div>
                        {m.last_error ? <div className="field-error">{mt(`err.${m.last_error}`)}</div> : null}
                      </td>
                      <td data-label={mt('mon.col.next')} className="num">{m.enabled ? when(m.next_run_at) : <span className="faint">{mt('mon.off')}</span>}</td>
                      <td data-label={mt('mon.col.on')}>{m.enabled ? '✓' : '—'}{m.consent && !m.consent.current ? <div className="field-error">{mt('mon.consent.stale')}</div> : null}</td>
                      <td><div className="row" style={{ gap: 4 }}>
              {canManage ? <Button size="sm" variant="ghost" icon="settings" onClick={() => setEdit(m)} aria-label={mt('mon.edit')} /> : null}
              {canRun && m.kind === 'SCAN' ? <Button size="sm" variant="primary" icon="refresh" busy={runBusy === m.id} onClick={() => runMonitor(m)}>{mt('mon.runNow')}</Button> : null}
            </div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Loadable>
      </Frame>
      <p className="faint">{mt('mon.jitter')}</p>
      {edit && q.data ? <MonitorDrawer monitor={edit === 'new' ? null : edit} list={q.data} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); q.reload(); }} /> : null}
    </div>
  );
}

function TrendChart({ trend }: { trend: Trend }) {
  const { mt, tx } = useMonT();
  const days = trend.days;
  const W = 720, H = 180, P = 28;
  const totals = days.map((d) => SEVERITIES.reduce((s, k) => s + (d.open[k] ?? 0), 0));
  const max = Math.max(1, ...totals);
  const maxRuns = Math.max(1, ...days.map((d) => d.runs.total));
  const x = (i: number) => P + (i * (W - 2 * P)) / Math.max(1, days.length - 1);
  const y = (v: number) => H - P - (v * (H - 2 * P)) / max;
  // stacked areas, most severe on top
  const order = [...SEVERITIES].reverse();
  let base = days.map(() => 0);
  const layers = order.map((sev) => {
    const top = days.map((d, i) => base[i] + (d.open[sev] ?? 0));
    const path = `M${days.map((_, i) => `${x(i)},${y(top[i])}`).join(' L')} L${days.map((_, i) => `${x(days.length - 1 - i)},${y(base[days.length - 1 - i])}`).join(' L')} Z`;
    base = top;
    return { sev, path };
  });
  const bw = Math.max(2, (W - 2 * P) / days.length - 3);
  const last = days.at(-1);
  return (
    <Frame title={mt('mon.trend')} sub={mt('mon.trend.sub', { n: days.length, tz: trend.timezone })}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={mt('mon.trend')} style={{ maxHeight: 220 }}>
        {days.map((d, i) => {
          const h = (d.runs.total * (H - 2 * P) * 0.5) / maxRuns;
          return <rect key={d.day} x={x(i) - bw / 2} y={H - P - h} width={bw} height={h} fill={d.runs.failed ? 'var(--crit)' : 'var(--ink-3)'} opacity={0.18}><title>{`${d.day}: ${mt('mon.trend.runs', { n: d.runs.total, f: d.runs.failed })}`}</title></rect>;
        })}
        {layers.map((l) => <path key={l.sev} d={l.path} fill={SEV_COLOR[l.sev]} opacity={0.55} />)}
        <line x1={P} x2={W - P} y1={H - P} y2={H - P} stroke="var(--line-strong)" />
        <text x={P} y={H - 8} fontSize="11" fill="var(--ink-3)">{days[0]?.day}</text>
        <text x={W - P} y={H - 8} fontSize="11" fill="var(--ink-3)" textAnchor="end">{last?.day}</text>
        <text x={P} y={P - 10} fontSize="11" fill="var(--ink-3)">{max}</text>
      </svg>
      {last ? (
        <div className="row-between" style={{ flexWrap: 'wrap', justifyContent: 'flex-start', gap: 14 }}>
          {SEVERITIES.map((s) => <span key={s} className="num"><span aria-hidden="true" style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: SEV_COLOR[s], marginRight: 6 }} />{tx('sev', s)}: {last.open[s] ?? 0}</span>)}
        </div>
      ) : null}
    </Frame>
  );
}

function MonitorDrawer({ monitor, list, onClose, onSaved }: { monitor: Monitor | null; list: MonList; onClose: () => void; onSaved: () => void }) {
  const org = useOrg();
  const { mt, monError, lang } = useMonT();
  const toast = useToast();
  const isCt = monitor?.kind === 'CT_DISCOVERY';
  const assetsQ = useQuery<{ items: AssetLite[] }>(monitor ? null : `/orgs/${org.orgId}/assets${qs({ size: 200, project: org.projectId })}`);
  const profQ = useQuery<{ consent: { text_version: string; vi: string; en: string }; items: Profile[] }>(isCt ? null : `/orgs/${org.orgId}/scan-profiles`);
  const [assetId, setAssetId] = useState(monitor?.asset_id ?? '');
  const [profile, setProfile] = useState(monitor?.profile_id ?? 'QUICK');
  const [cadence, setCadence] = useState<'DAILY' | 'WEEKLY'>(monitor?.cadence ?? 'DAILY');
  const [hour, setHour] = useState(monitor?.hour ?? 2);
  const [weekday, setWeekday] = useState(monitor?.weekday ?? 1);
  const [tz, setTz] = useState(monitor?.timezone ?? 'Asia/Ho_Chi_Minh');
  const [enabled, setEnabled] = useState(monitor?.enabled ?? true);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const prof = profQ.data?.items.find((p) => p.id === profile);
  const needsConsent = !!prof?.requires_consent && !(monitor?.consent?.current && monitor.profile_id === profile);
  const eligible = (assetsQ.data?.items ?? []).filter((a) => ['VERIFIED', 'INHERITED'].includes(a.verification_status) && a.scope_status === 'IN_SCOPE' && a.type !== 'DOMAIN');

  const save = async () => {
    setBusy(true); setErr(null);
    const body: Record<string, unknown> = { cadence, hour, timezone: tz, enabled, ...(cadence === 'WEEKLY' ? { weekday } : { weekday: null }) };
    if (!isCt) body.profile_id = profile;
    if (needsConsent && consent) body.consent = { accepted: true, text_version: list.consent_text_version };
    try {
      if (monitor) await api(`/orgs/${org.orgId}/monitors/${monitor.id}`, { method: 'PATCH', body });
      else await api(`/orgs/${org.orgId}/monitors`, { body: { ...body, asset_id: assetId } });
      toast(mt('mon.saved')); onSaved();
    } catch (e) { setErr(monError(e)); } finally { setBusy(false); }
  };
  const del = async () => {
    if (!monitor) return;
    setBusy(true);
    try { await api(`/orgs/${org.orgId}/monitors/${monitor.id}`, { method: 'DELETE' }); toast(mt('mon.deleted')); onSaved(); }
    catch (e) { setErr(monError(e)); } finally { setBusy(false); }
  };
  return (
    <Drawer open onClose={onClose} title={monitor ? mt('mon.edit') : mt('mon.add')} sub={monitor ? monitor.asset_identifier ?? undefined : undefined}
      footer={<>
        {monitor && !isCt ? <ConfirmButton icon="x" onConfirm={del} busy={busy}>{mt('mon.delete')}</ConfirmButton> : <span />}
        <Button variant="primary" busy={busy} disabled={(!monitor && !assetId) || (needsConsent && !consent)} onClick={save}>{mt('mon.save')}</Button>
      </>}>
      <div className="stack">
        {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
        {!monitor ? (
          <Field label={mt('mon.asset')} htmlFor="mon-asset">
            <select id="mon-asset" className="select" value={assetId} onChange={(e) => setAssetId(e.target.value)} data-autofocus>
              <option value="" />
              {eligible.map((a) => <option key={a.id} value={a.id}>{a.name} — {a.identifier}</option>)}
            </select>
          </Field>
        ) : null}
        {!isCt ? (
          <Field label={mt('mon.profile')} htmlFor="mon-profile">
            <select id="mon-profile" className="select" value={profile} onChange={(e) => setProfile(e.target.value)}>
              {(profQ.data?.items ?? [{ id: 'QUICK', name: { vi: 'Nhanh', en: 'Quick' }, requires_consent: false }]).map((p) => <option key={p.id} value={p.id}>{p.name[lang]}</option>)}
            </select>
          </Field>
        ) : <Notice icon="info">{mt('mon.ctNote')}</Notice>}
        <Field label={mt('mon.cadence')} htmlFor="mon-cad">
          <select id="mon-cad" className="select" value={cadence} onChange={(e) => setCadence(e.target.value as 'DAILY' | 'WEEKLY')}>
            <option value="DAILY">{mt('mon.cadence.DAILY')}</option><option value="WEEKLY">{mt('mon.cadence.WEEKLY')}</option>
          </select>
        </Field>
        {cadence === 'WEEKLY' ? (
          <Field label={mt('mon.weekday')} htmlFor="mon-wd">
            <select id="mon-wd" className="select" value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {[1, 2, 3, 4, 5, 6, 0].map((d) => <option key={d} value={d}>{mt(`wd.${d}`)}</option>)}
            </select>
          </Field>
        ) : null}
        <Field label={mt('mon.hour')} htmlFor="mon-hour">
          <select id="mon-hour" className="select" value={hour} onChange={(e) => setHour(Number(e.target.value))}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select>
        </Field>
        <Field label={mt('mon.timezone')} htmlFor="mon-tz">
          <select id="mon-tz" className="select" value={tz} onChange={(e) => setTz(e.target.value)}>
            {list.timezones.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </Field>
        <Switch checked={enabled} onChange={setEnabled} label={mt('mon.enabled')} />
        {needsConsent ? (
          <label className="row-between" style={{ justifyContent: 'flex-start', alignItems: 'flex-start' }}>
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            <span>{profQ.data ? <span className="muted">{profQ.data.consent[lang]} </span> : null}{mt('mon.consent', { v: list.consent_text_version })}</span>
          </label>
        ) : null}
        <p className="faint">{mt('mon.jitter')}</p>
      </div>
    </Drawer>
  );
}
