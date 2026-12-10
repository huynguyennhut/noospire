// 0015: org-wide automation card (Monitoring page) — auto-scan ALL verified, in-scope assets every 3/6/12/24 h or
// weekly, automatic security-news check (sent through the NoosPire Telegram bot), and a one-off "scan all" batch.
// Every run still goes through the scan gates server-side (ownership, scope, consent, concurrency, daily quota).
import { useEffect, useState } from 'react';
import { Button, ConfirmButton, Frame, Loadable, Notice, Pill, Switch, Tag, useToast } from '../components/ui';
import { useOrg } from '../lib/session';
import { api, useQuery } from '../lib/api';
import { MONITOR_MANAGE, useMonT } from './monStrings';
import type { Action } from '../lib/types';

interface Auto { scan_enabled: boolean; interval_hours: number; profile_id: string; engines: string[] | null; consent_recorded: boolean; next_scan_at: string | null;
  last_status: string | null; news_enabled: boolean; last_batch_id: string | null }
interface Batch { id: string; status: string; source: string; profile_id: string; total: number; queued: number; refused: number; pending: number; stop_reason: string | null; created_at: string; finished_at: string | null }
interface AutoResp { automation: Auto; intervals: number[]; scannable_assets: number; max_scans_per_day: number; last_batch: Batch | null }
interface Profile { id: string; name: { vi: string; en: string }; requires_consent: boolean }
const SCAN_RUN = 'scan.run' as Action;
const ACTIVE = new Set(['QUEUED', 'RUNNING']);

export function AutomationCard() {
  const org = useOrg();
  const { mt, monError, when, lang } = useMonT();
  const toast = useToast();
  const q = useQuery<AutoResp>(`/orgs/${org.orgId}/automation`);
  const bq = useQuery<{ items: Batch[] }>(`/orgs/${org.orgId}/scan-batches`);
  const profQ = useQuery<{ consent: { text_version: string; vi: string; en: string }; items: Profile[] }>(`/orgs/${org.orgId}/scan-profiles`);
  const canManage = org.can(MONITOR_MANAGE) && !org.readOnly;
  const canRun = org.can(SCAN_RUN) && !org.readOnly;
  const [form, setForm] = useState<{ scan_enabled: boolean; interval_hours: number; profile_id: string; news_enabled: boolean } | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { if (q.data && !form) setForm({ scan_enabled: q.data.automation.scan_enabled, interval_hours: q.data.automation.interval_hours, profile_id: q.data.automation.profile_id, news_enabled: q.data.automation.news_enabled }); }, [q.data, form]);
  const latest = bq.data?.items[0] ?? null;
  useEffect(() => { // live progress while a batch is active
    if (!latest || !ACTIVE.has(latest.status)) return undefined;
    const id = setInterval(() => bq.reload(), 15_000);
    return () => clearInterval(id);
  }, [latest?.id, latest?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const prof = profQ.data?.items.find((p) => p.id === form?.profile_id);
  const needsConsent = !!prof?.requires_consent && !(q.data?.automation.consent_recorded && q.data.automation.profile_id === form?.profile_id);
  const save = async () => {
    if (!form || !profQ.data) return;
    setBusy('save');
    try {
      await api(`/orgs/${org.orgId}/automation`, { method: 'PUT', body: { ...form, ...(needsConsent && consent ? { consent: { accepted: true, text_version: profQ.data.consent.text_version } } : {}) } });
      toast(mt('auto.saved')); setConsent(false); q.reload();
    } catch (e) { toast(monError(e), 'bad'); } finally { setBusy(null); }
  };
  const scanAll = async () => {
    if (!form || !profQ.data) return;
    setBusy('all');
    try {
      await api(`/orgs/${org.orgId}/scan-batches`, { body: { profile_id: form.profile_id, ...(prof?.requires_consent ? { consent: { accepted: true, text_version: profQ.data.consent.text_version } } : {}) } });
      toast(mt('auto.batchStarted')); bq.reload();
    } catch (e) { toast(monError(e), 'bad'); } finally { setBusy(null); }
  };
  const stop = async (b: Batch) => {
    try { await api(`/orgs/${org.orgId}/scan-batches/${b.id}/cancel`, { body: {} }); bq.reload(); } catch (e) { toast(monError(e), 'bad'); }
  };
  const label = (h: number) => (h === 168 ? mt('auto.weekly') : mt('auto.every', { h }));

  return (
    <Frame title={mt('auto.title')} sub={mt('auto.sub')}>
      <Loadable q={q} rows={3}>
        {(d) => !form ? null : (
          <div className="stack">
            <div className="chips">
              <Pill tone={d.automation.scan_enabled ? 'ok' : 'neutral'}>{d.automation.scan_enabled ? label(d.automation.interval_hours) : mt('auto.off')}</Pill>
              <Pill tone={d.automation.news_enabled ? 'ok' : 'neutral'}>{d.automation.news_enabled ? mt('auto.newsOn') : mt('auto.newsOff')}</Pill>
              <Tag>{mt('auto.assets', { n: d.scannable_assets })}</Tag>
              {d.automation.scan_enabled && d.automation.next_scan_at ? <Tag>{mt('auto.next', { t: when(d.automation.next_scan_at) })}</Tag> : null}
            </div>
            {d.automation.last_status && d.automation.last_status !== 'STARTED' ? <Notice tone="warn" icon="alert">{mt('auto.lastProblem', { c: d.automation.last_status })}</Notice> : null}
            {(() => {
              const perDay = form.interval_hours === 168 ? Math.ceil(d.scannable_assets / 7) : Math.ceil((24 / form.interval_hours) * d.scannable_assets);
              return form.scan_enabled && perDay > d.max_scans_per_day
                ? <Notice tone="warn" icon="alert">{mt('auto.quota', { n: perDay, l: d.max_scans_per_day })}</Notice> : null;
            })()}
            <div className="grid-1-1">
              <Switch checked={form.scan_enabled} onChange={(v) => setForm({ ...form, scan_enabled: v })} label={mt('auto.scanLabel')} disabled={!canManage} />
              <Switch checked={form.news_enabled} onChange={(v) => setForm({ ...form, news_enabled: v })} label={mt('auto.newsLabel')} disabled={!canManage} />
              <label className="field"><span className="field-label">{mt('auto.interval')}</span>
                <select className="select" value={form.interval_hours} disabled={!canManage} onChange={(e) => setForm({ ...form, interval_hours: Number(e.target.value) })}>
                  {d.intervals.map((h) => <option key={h} value={h}>{label(h)}</option>)}
                </select></label>
              <label className="field"><span className="field-label">{mt('mon.profile')}</span>
                <select className="select" value={form.profile_id} disabled={!canManage} onChange={(e) => setForm({ ...form, profile_id: e.target.value })}>
                  {(profQ.data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name[lang]}</option>)}
                </select></label>
            </div>
            {needsConsent && form.scan_enabled ? (
              <label className="row-between" style={{ justifyContent: 'flex-start', alignItems: 'flex-start' }}>
                <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                <span>{profQ.data ? <span className="muted">{profQ.data.consent[lang]} </span> : null}{mt('mon.consent', { v: profQ.data?.consent.text_version ?? '' })}</span>
              </label>
            ) : null}
            <p className="faint">{mt('auto.help')}</p>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {canManage ? <Button variant="primary" busy={busy === 'save'} disabled={needsConsent && form.scan_enabled && !consent} onClick={() => void save()}>{mt('mon.save')}</Button> : null}
              {canRun ? <ConfirmButton icon="refresh" disabled={!!latest && ACTIVE.has(latest.status) || d.scannable_assets === 0 || (!!prof?.requires_consent && !consent && !d.automation.consent_recorded)}
                onConfirm={() => void scanAll()}>{mt('auto.scanAll', { n: d.scannable_assets })}</ConfirmButton> : null}
            </div>
            {latest ? (
              <div className="stack-sm">
                <div className="row-between">
                  <strong>{mt('auto.batch')}</strong>
                  <span className="faint">{when(latest.created_at)} · {latest.source === 'SCHEDULE' ? mt('auto.scheduled') : mt('auto.manual')} · {latest.profile_id}</span>
                </div>
                <div className="auto-progress" role="progressbar" aria-valuemin={0} aria-valuemax={latest.total} aria-valuenow={latest.queued + latest.refused}>
                  <span style={{ width: `${latest.total ? Math.round(((latest.queued + latest.refused) / latest.total) * 100) : 100}%` }} />
                </div>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <Pill tone={latest.status === 'DONE' ? 'ok' : ACTIVE.has(latest.status) ? 'run' : 'wait'}>{mt(`auto.st.${latest.status}`)}</Pill>
                  <Tag>{mt('auto.counts', { q: latest.queued, t: latest.total, p: latest.pending, r: latest.refused })}</Tag>
                  {latest.stop_reason ? <Tag>{monError({ code: latest.stop_reason })}</Tag> : null}
                  {ACTIVE.has(latest.status) && org.can('scan.cancel' as Action) ? <Button size="sm" variant="ghost" onClick={() => void stop(latest)}>{mt('auto.stop')}</Button> : null}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </Loadable>
    </Frame>
  );
}
