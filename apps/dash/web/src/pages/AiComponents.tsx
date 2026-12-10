// OWNER: AI agent (S6). AI UI pieces: finding-drawer explanation, scan-run summary, settings panel.
// Every answer is grounded in stored data; citations link to the evidence they came from.
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button, ConfirmButton, F, Frame, Notice, Pill, Skeleton, Switch, Tag, useToast } from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { api, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { AI_USE, useAiT } from './aiStrings';

/* ---------------- Types ---------------- */
export interface AiStatus {
  enabled: boolean; org_enabled: boolean; platform_disabled: boolean;
  configured: boolean; key_source: 'ORG' | 'PLATFORM' | null; provider: 'anthropic' | 'gateway' | null;
  platform_provider: 'anthropic' | 'gateway'; byo_use_gateway: boolean;
  org_key: { set: boolean; hint: string | null; set_at: string | null };
  can_use: boolean; can_manage_key: boolean; model: string;
  rate_limit: { calls: number; window_minutes: number };
  usage: { month: string; used: number; limit: number; calls: number; by_feature: Record<string, { calls: number; tokens: number }> };
}
interface ExplainAnswer {
  risk_summary: string; technical_detail: string; remediation_steps: string[]; verification_steps: string[];
  confidence: 'LOW' | 'MEDIUM' | 'HIGH'; confidence_reason: string; limitations: string; cited: string[];
}
interface EvidenceRef { id: string; kind: string; engine_id: string | null; scan_run_id: string | null; data: unknown; observed_at: string }
interface Explanation { answer: ExplainAnswer; cited: string[]; model: string; created_at: string; cached: boolean; stale?: boolean; evidence: EvidenceRef[] }
interface DiffItem { id: string; title: string; severity: string; status: string }
interface RunSummary {
  answer: { headline: string; executive_narrative: string; key_changes: string[]; next_steps: string[]; confidence: string; cited: string[] };
  model: string; created_at: string; cached: boolean; meta: { compare_to?: string | null; counts?: { new: number; resolved: number; still_present: number } };
  diff?: { base: { id: string; created_at: string } | null; new: DiffItem[]; resolved: DiffItem[]; still_present: DiffItem[]; counts: { new: number; resolved: number; still_present: number } };
}

export function useAiStatus() {
  const org = useOrg();
  return useQuery<AiStatus>(`/orgs/${org.orgId}/ai/status`);
}

/** Friendly states shared by every AI surface; null when AI can run. */
export function AiUnavailable({ status }: { status: AiStatus | undefined }) {
  const { at } = useAiT();
  if (!status) return null;
  if (!status.enabled) return <Notice tone="neutral" icon="lock">{status.platform_disabled ? at('settings.platformOff') : at('state.disabled')}</Notice>;
  if (!status.configured) return <Notice tone="neutral" icon="info"><strong>{at('state.notConfigured')}</strong> {at('state.notConfigured.body')}</Notice>;
  return null;
}

export function GatewayNotice({ status }: { status: AiStatus | undefined }) {
  const { at } = useAiT();
  return status?.provider === 'gateway' ? <Notice tone="warn" icon="info">{at('state.gateway')}</Notice> : null;
}

function Meta({ model, created_at, cached }: { model: string; created_at: string; cached: boolean }) {
  const { at, fmtDateTime } = useAiT();
  return <p className="faint small">{at('meta', { model, time: fmtDateTime(created_at), cached: cached ? at('meta.cached') : '' })} · {at('disclaimer')}</p>;
}

const confTone = (c: string) => (c === 'HIGH' ? 'ok' : c === 'MEDIUM' ? 'wait' : 'neutral') as 'ok' | 'wait' | 'neutral';

/* ---------------- Finding drawer ---------------- */
export function AiExplainPanel({ findingId }: { findingId: string }) {
  const { at, lang, aiError } = useAiT();
  const org = useOrg();
  const status = useAiStatus();
  const cached = useQuery<{ explanation: Explanation | null }>(`/orgs/${org.orgId}/ai/findings/${findingId}/explain?locale=${lang}`);
  const [data, setData] = useState<Explanation | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setData(null); setErr(null); }, [findingId, lang]);
  const exp = data ?? cached.data?.explanation ?? null;
  const canGen = org.can(AI_USE) && !org.readOnly && !!status.data?.enabled && !!status.data?.configured;
  const generate = async (refresh: boolean) => {
    setBusy(true); setErr(null);
    try {
      const r = await api<{ explanation: Explanation }>(`/orgs/${org.orgId}/ai/findings/${findingId}/explain`, { method: 'POST', body: { locale: lang, refresh } });
      setData(r.explanation);
    } catch (e) { setErr(aiError(e)); } finally { setBusy(false); }
  };
  const evById = new Map((exp?.evidence ?? []).map((e) => [e.id, e]));
  return (
    <section className="section ai-panel" aria-busy={busy}>
      <div className="section-head-row">
        <h3>{at('explain.title')}</h3>
        {canGen ? (
          <Button size="sm" variant={exp ? 'ghost' : 'primary'} icon={exp ? 'refresh' : 'info'} busy={busy} onClick={() => generate(!!exp)}>
            {exp ? at('explain.refresh') : at('explain.btn')}
          </Button>
        ) : null}
      </div>
      <p className="faint small">{at('explain.sub')}</p>
      {!org.can(AI_USE) ? <p className="faint small">{at('explain.noPerm')}</p> : <AiUnavailable status={status.data} />}
      <GatewayNotice status={status.data} />
      {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
      {cached.loading && !exp ? <Skeleton rows={2} /> : null}
      {!cached.loading && !exp && !busy ? <p className="faint">{at('explain.none')}</p> : null}
      {busy && !exp ? <Skeleton rows={4} /> : null}
      {exp ? (
        <div className="stack">
          {exp.stale ? <Notice tone="warn" icon="clock">{at('explain.stale')}</Notice> : null}
          <div className="chips"><Pill tone={confTone(exp.answer.confidence)}>{at('conf', { level: at(`conf.${exp.answer.confidence}`) })}</Pill></div>
          <div><h4 className="small">{at('explain.risk')}</h4><p className="prose">{exp.answer.risk_summary}</p></div>
          <div><h4 className="small">{at('explain.tech')}</h4><p className="prose">{exp.answer.technical_detail}</p></div>
          <div><h4 className="small">{at('explain.fix')}</h4><ol className="prose list">{exp.answer.remediation_steps.map((s, i) => <li key={i}>{s}</li>)}</ol></div>
          <div><h4 className="small">{at('explain.verify')}</h4><ol className="prose list">{exp.answer.verification_steps.map((s, i) => <li key={i}>{s}</li>)}</ol></div>
          <div><h4 className="small">{at('explain.limits')}</h4><p className="prose small">{exp.answer.limitations} <span className="faint">({exp.answer.confidence_reason})</span></p></div>
          <div>
            <h4 className="small">{at('cited')}</h4>
            <ul className="chips" aria-label={at('cited')}>
              {exp.cited.map((id) => {
                const ev = evById.get(id);
                return <li key={id}>{ev ? <a className="tag" href={`#ai-ev-${id}`}>{at('cited.evidence', { kind: ev.kind })}</a> : <Tag>{id === findingId ? at('cited.finding') : id}</Tag>}</li>;
              })}
            </ul>
            {exp.evidence.length ? (
              <div className="stack-sm" style={{ marginTop: 8 }}>
                {exp.evidence.map((e) => (
                  <details key={e.id} id={`ai-ev-${e.id}`}>
                    <summary className="small">{e.kind} · {e.engine_id ?? '—'} · <span className="mono">{e.id}</span></summary>
                    <pre className="code evidence">{JSON.stringify(e.data, null, 2)}</pre>
                  </details>
                ))}
              </div>
            ) : null}
          </div>
          <Meta model={exp.model} created_at={exp.created_at} cached={exp.cached} />
        </div>
      ) : null}
    </section>
  );
}

/* ---------------- Scan run page ---------------- */
export function AiRunSummary({ runId, finished }: { runId: string; finished: boolean }) {
  const { at, lang, aiError, fmtDateTime } = useAiT();
  const org = useOrg();
  const href = useOrgHref();
  const status = useAiStatus();
  const cached = useQuery<{ summary: RunSummary | null }>(`/orgs/${org.orgId}/ai/scans/${runId}/summary?locale=${lang}`);
  const [data, setData] = useState<RunSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setData(null); setErr(null); }, [runId, lang]);
  const s = data ?? cached.data?.summary ?? null;
  const canGen = finished && org.can(AI_USE) && !org.readOnly && !!status.data?.enabled && !!status.data?.configured;
  const generate = async () => {
    setBusy(true); setErr(null);
    try { setData((await api<{ summary: RunSummary }>(`/orgs/${org.orgId}/ai/scans/${runId}/summary`, { method: 'POST', body: { locale: lang, refresh: !!s } })).summary); }
    catch (e) { setErr(aiError(e)); } finally { setBusy(false); }
  };
  const counts = s?.diff?.counts ?? s?.meta.counts;
  const list = (items: DiffItem[] | undefined) => items?.length ? (
    <ul className="stack-sm">{items.map((x) => <li key={x.id} className="small"><Tag>{x.severity}</Tag> <Link to={href('findings', { finding: x.id })}>{x.title}</Link></li>)}</ul>
  ) : null;
  return (
    <Frame title={at('run.title')} sub={at('run.sub')}
      actions={canGen ? <Button size="sm" variant={s ? 'ghost' : 'primary'} icon={s ? 'refresh' : 'info'} busy={busy} onClick={generate}>{s ? at('explain.refresh') : at('run.btn')}</Button> : null}>
      <div className="stack">
        {!finished ? <p className="faint small">{at('run.active')}</p> : null}
        {org.can(AI_USE) ? <AiUnavailable status={status.data} /> : null}
        <GatewayNotice status={status.data} />
        {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
        {(cached.loading || busy) && !s ? <Skeleton rows={3} /> : null}
        {!cached.loading && !busy && !s && finished ? <p className="faint">{at('run.none')}</p> : null}
        {s ? (
          <>
            <p><strong>{s.answer.headline}</strong></p>
            <p className="prose">{s.answer.executive_narrative}</p>
            {counts ? (
              <div className="chips">
                <Tag>{at('run.new', { n: counts.new })}</Tag><Tag>{at('run.resolved', { n: counts.resolved })}</Tag><Tag>{at('run.still', { n: counts.still_present })}</Tag>
                <Pill tone={confTone(s.answer.confidence)}>{at('conf', { level: at(`conf.${s.answer.confidence}`) })}</Pill>
              </div>
            ) : null}
            {s.diff ? <p className="faint small">{s.diff.base ? <>{at('run.base', { when: fmtDateTime(s.diff.base.created_at) })} — <Link to={href(`scans/${s.diff.base.id}`)} className="mono">{s.diff.base.id}</Link></> : at('run.firstRun')}</p> : null}
            {s.answer.key_changes.length ? <div><h3 className="small">{at('run.changes')}</h3><ul className="prose list">{s.answer.key_changes.map((x, i) => <li key={i}>{x}</li>)}</ul></div> : null}
            {s.answer.next_steps.length ? <div><h3 className="small">{at('run.next')}</h3><ol className="prose list">{s.answer.next_steps.map((x, i) => <li key={i}>{x}</li>)}</ol></div> : null}
            {s.diff ? (
              <details>
                <summary className="small">{at('cited')}</summary>
                <div className="stack-sm" style={{ marginTop: 8 }}>
                  {s.diff.new.length ? <><strong className="small">{at('run.new', { n: s.diff.counts.new })}</strong>{list(s.diff.new)}</> : null}
                  {s.diff.resolved.length ? <><strong className="small">{at('run.resolved', { n: s.diff.counts.resolved })}</strong>{list(s.diff.resolved)}</> : null}
                  {s.diff.still_present.length ? <><strong className="small">{at('run.still', { n: s.diff.counts.still_present })}</strong>{list(s.diff.still_present)}</> : null}
                </div>
              </details>
            ) : null}
            <Meta model={s.model} created_at={s.created_at} cached={s.cached} />
          </>
        ) : null}
      </div>
    </Frame>
  );
}

/* ---------------- Settings → AI ---------------- */
export function AiSettingsPanel() {
  const { at, t, fmtNumber, fmtDateTime, aiError } = useAiT();
  const org = useOrg();
  const toast = useToast();
  const q = useAiStatus();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const st = q.data;
  if (q.loading && !st) return <Skeleton rows={6} />;
  if (!st) return q.error ? <Notice tone="bad" icon="alert">{aiError(q.error)}</Notice> : null;
  const canManage = st.can_manage_key && !org.readOnly;
  const patch = async (body: Record<string, boolean>) => {
    setErr(null);
    try { await api(`/orgs/${org.orgId}/ai/settings`, { method: 'PATCH', body }); toast(t('common.saved')); q.reload(); }
    catch (e) { setErr(aiError(e)); }
  };
  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try { await api(`/orgs/${org.orgId}/ai/key`, { method: 'PUT', body: { api_key: key.trim() } }); setKey(''); toast(at('key.saved')); q.reload(); }
    catch (ex) { setErr(aiError(ex)); } finally { setBusy(false); }
  };
  const clearKey = async () => {
    try { await api(`/orgs/${org.orgId}/ai/key`, { method: 'DELETE' }); toast(at('key.cleared')); q.reload(); }
    catch (ex) { setErr(aiError(ex)); }
  };
  const pct = st.usage.limit > 0 ? Math.min(100, Math.round((st.usage.used / st.usage.limit) * 100)) : 100;
  const meterState = st.usage.used >= st.usage.limit ? ' meter-full' : pct >= 80 ? ' meter-near' : '';
  return (
    <div className="stack-lg">
      {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
      <Frame title={at('settings.status')}>
        <div className="stack">
          <AiUnavailable status={st} />
          <GatewayNotice status={st} />
          <dl className="facts">
            <dt>{at('settings.provider')}</dt><dd>{st.provider ? at(`provider.${st.provider}`) : '—'}</dd>
            <dt>{at('settings.source')}</dt><dd>{st.key_source ? at(`source.${st.key_source}`) : at('source.none')}</dd>
            <dt>Model</dt><dd className="mono">{st.model}</dd>
          </dl>
          <Switch checked={st.org_enabled} disabled={!canManage} label={at('settings.enabled')} onChange={(v) => patch({ enabled: v })} />
          {st.platform_disabled ? <p className="faint small">{at('settings.platformOff')}</p> : null}
          <p className="faint small">{at('settings.rate', { calls: st.rate_limit.calls, min: st.rate_limit.window_minutes })}</p>
        </div>
      </Frame>
      <Frame title={at('settings.usage', { month: st.usage.month })} sub={at('settings.usage.sub')}>
        <div className="usage form-narrow">
          <div className="usage-row">
            <span className="usage-label" id="ai-usage-tokens">{at('settings.usage.tokens')}</span>
            <span className="usage-num">{fmtNumber(st.usage.used)} / {fmtNumber(st.usage.limit)}</span>
            <div className={'meter' + meterState} role="meter" aria-labelledby="ai-usage-tokens" aria-valuemin={0} aria-valuemax={st.usage.limit} aria-valuenow={Math.min(st.usage.used, st.usage.limit)}>
              <span style={{ width: `${pct}%` }} />
            </div>
          </div>
          {(['EXPLAIN', 'RUN_SUMMARY', 'ASK'] as const).map((k) => {
            const f = st.usage.by_feature[k] ?? { calls: 0, tokens: 0 };
            const p = st.usage.limit > 0 ? Math.min(100, Math.round((f.tokens / st.usage.limit) * 100)) : 0;
            return (
              <div className="usage-row" key={k}>
                <span className="usage-label" id={`ai-usage-${k}`}>{at(`feature.${k}`)}</span>
                <span className="usage-num">{fmtNumber(f.tokens)} · {at('settings.calls', { n: f.calls })}</span>
                <div className="meter" role="meter" aria-labelledby={`ai-usage-${k}`} aria-valuemin={0} aria-valuemax={st.usage.limit} aria-valuenow={Math.min(f.tokens, st.usage.limit)}>
                  <span style={{ width: `${p}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      </Frame>
      <Frame title={at('key.title')} sub={at('key.sub')}>
        <div className="stack form-narrow">
          <p>{st.org_key.set ? at('key.current', { hint: st.org_key.hint ?? '••••', time: fmtDateTime(st.org_key.set_at) }) : at('key.none')}</p>
          {canManage ? (
            <>
              <form className="stack" onSubmit={saveKey}>
                <F label={at('key.label')}>{(id) => (
                  <input id={id} className="input mono" type="password" autoComplete="off" spellCheck={false} minLength={20} maxLength={300}
                    required value={key} onChange={(e) => setKey(e.target.value)} />
                )}</F>
                <div className="btn-row">
                  <Button type="submit" variant="primary" busy={busy} disabled={key.trim().length < 20}>{at('key.save')}</Button>
                  {st.org_key.set ? <ConfirmButton icon="x" onConfirm={clearKey}>{at('key.clear')}</ConfirmButton> : null}
                </div>
              </form>
              {st.platform_provider === 'gateway' && st.org_key.set ? (
                <Switch checked={st.byo_use_gateway} label={at('key.useGateway')} onChange={(v) => patch({ byo_use_gateway: v })} />
              ) : null}
            </>
          ) : <p className="faint small">{at('key.readOnly')}</p>}
        </div>
      </Frame>
    </div>
  );
}
