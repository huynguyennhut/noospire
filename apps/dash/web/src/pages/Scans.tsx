// OWNER: orchestrator. Scans list, run detail, "Run assessment" drawer, and the finding "Advanced" expander.
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, ConfirmButton, Drawer, Empty, Frame, Loadable, Notice, PageHead, Pager, Pill, SevCells, Tag, useToast, type Tone } from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { useOrg } from '../lib/session';
import { api, newIdempotencyKey, qs, useQuery } from '../lib/api';
import type { SevCounts } from '../lib/types';
import { SCAN_CANCEL, SCAN_RUN, useScanT } from './scanStrings';
import { AiRunSummary } from './AiComponents'; // AI (S6)

type RunStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'CANCELLED';
interface Run {
  id: string; asset_id: string; asset_name: string | null; asset_identifier: string | null; project_id: string; profile_id: string;
  status: RunStatus; trigger: string; consent: { text_version: string; accepted_at: string } | null; requested_by_name: string | null;
  summary: { host?: string; engines?: string[]; skipped?: { engine_id: string; reason: string }[] };
  created_at: string; started_at: string | null; finished_at: string | null;
}
interface Job {
  id: string; engine_id: string; execution: 'WORKER' | 'RUNNER'; status: string; attempts: number; max_attempts: number;
  result_summary: { findings?: number; verified_fixed?: number; still_present?: number; error?: string } | null; error: string | null;
  started_at: string | null; finished_at: string | null; available_at: string;
}
interface RunDetail extends Run { jobs: Job[]; findings: { detected: number; verified_fixed: number; still_present: number; by_severity: SevCounts } }
interface Profile { id: string; name: { vi: string; en: string }; explain: { vi: string; en: string }; max_tier: string; engines: string[]; requires_consent: boolean }
interface Profiles { consent: { text_version: string; vi: string; en: string }; items: Profile[] }

const TONE: Record<string, Tone> = { QUEUED: 'wait', RUNNING: 'run', LEASED: 'run', SUCCEEDED: 'ok', PARTIAL: 'wait', FAILED: 'bad', DEAD: 'bad', CANCELLED: 'neutral' };
const ACTIVE = new Set(['QUEUED', 'RUNNING']);

export function RunStatusPill({ status }: { status: string }) {
  const { st } = useScanT();
  return <Pill tone={TONE[status] ?? 'neutral'}>{st(`st.${status}`)}</Pill>;
}

export function ScansPage() {
  const { st, lang, fmtRelative, fmtDateTime } = useScanT();
  const org = useOrg();
  const href = useOrgHref();
  const [sp, setSp] = useSearchParams();
  const filter = sp.get('f') ?? 'all';
  const page = Number(sp.get('page') || 1);
  useEffect(() => { document.title = `${st('title')} · Noospire Dash`; }, [st, lang]);
  const status = filter === 'active' ? 'QUEUED,RUNNING' : filter === 'done' ? 'SUCCEEDED,PARTIAL,FAILED,CANCELLED' : '';
  const q = useQuery<{ items: Run[]; page: number; size: number; total: number }>(
    `/orgs/${org.orgId}/scans${qs({ status, page, project_id: org.projectId || undefined, asset_id: sp.get('asset_id') })}`);
  const anyActive = q.data?.items.some((r) => ACTIVE.has(r.status));
  useEffect(() => { if (!anyActive) return; const t = window.setInterval(q.reload, 5000); return () => window.clearInterval(t); }, [anyActive, q.reload]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); if (k !== 'page') n.delete('page'); setSp(n, { replace: true }); };
  return (
    <>
      <PageHead title={st('title')} lede={st('lede')} />
      <div className="toolbar">
        <div className="segmented" role="group" aria-label={st('col.status')}>
          {(['all', 'active', 'done'] as const).map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => set('f', f === 'all' ? '' : f)}>{st(`filter.${f}`)}</button>
          ))}
        </div>
      </div>
      <Loadable q={q} rows={6}>
        {(d) => d.items.length === 0 ? <Empty icon="shield" title={st('empty')} body={st('empty.body')} /> : (
          <Frame flush title={st('title')}>
            <div className="table-wrap">
              <table className="table stack-sm-table">
                <thead><tr>
                  <th scope="col">{st('col.when')}</th><th scope="col">{st('col.asset')}</th><th scope="col">{st('col.profile')}</th>
                  <th scope="col">{st('col.status')}</th><th scope="col">{st('col.by')}</th>
                </tr></thead>
                <tbody>
                  {d.items.map((r) => (
                    <tr key={r.id}>
                      <td className="nowrap"><Link to={href(`scans/${r.id}`)} title={fmtDateTime(r.created_at)}>{fmtRelative(r.created_at)}</Link></td>
                      <td data-label={st('col.asset')}><Link to={href(`assets/${r.asset_id}`)}>{r.asset_name ?? r.asset_id}</Link>
                        {r.summary.host ? <div className="faint small mono">{r.summary.host}</div> : null}</td>
                      <td data-label={st('col.profile')}><Tag>{r.profile_id}</Tag></td>
                      <td data-label={st('col.status')}><RunStatusPill status={r.status} /></td>
                      <td data-label={st('col.by')} className="small">{r.requested_by_name ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={d.page} size={d.size} total={d.total} onPage={(p) => set('page', String(p))} />
          </Frame>
        )}
      </Loadable>
    </>
  );
}

export function ScanRunPage() {
  const { runId = '' } = useParams();
  const { st, fmtDateTime, scanError } = useScanT();
  const org = useOrg();
  const href = useOrgHref();
  const toast = useToast();
  const q = useQuery<RunDetail>(`/orgs/${org.orgId}/scans/${runId}`);
  const [busy, setBusy] = useState(false);
  const active = q.data ? ACTIVE.has(q.data.status) : false;
  useEffect(() => { if (!active) return; const t = window.setInterval(q.reload, 5000); return () => window.clearInterval(t); }, [active, q.reload]);
  const cancel = async () => {
    setBusy(true);
    try { await api(`/orgs/${org.orgId}/scans/${runId}/cancel`, { method: 'POST' }); toast(st('run.cancelled')); q.reload(); }
    catch (e) { toast(scanError(e), 'bad'); } finally { setBusy(false); }
  };
  return (
    <>
      <p className="crumb"><Link to={href('scans')}>← {st('run.back')}</Link></p>
      <Loadable q={q} rows={8}>
        {(r) => (
          <>
            <PageHead title={`${r.profile_id} · ${r.asset_name ?? r.asset_id}`} lede={r.summary.host}
              actions={active && org.can(SCAN_CANCEL) ? <ConfirmButton icon="x" onConfirm={cancel} busy={busy}>{st('run.cancel')}</ConfirmButton> : null} />
            <div className="stack-lg">
              <div className="strip">
                <div className="strip-item"><span className="strip-label">{st('col.status')}</span><RunStatusPill status={r.status} /></div>
                <div className="strip-item"><span className="strip-label">{st('run.asset')}</span><Link to={href(`assets/${r.asset_id}`)}>{r.asset_name ?? r.asset_id}</Link></div>
                <div className="strip-item"><span className="strip-label">{st('run.started')}</span><span>{fmtDateTime(r.started_at)}</span></div>
                <div className="strip-item"><span className="strip-label">{st('run.finished')}</span><span>{fmtDateTime(r.finished_at)}</span></div>
              </div>
              {active ? <p className="faint small">{st('run.autoRefresh')}</p> : null}
              {r.consent ? <Notice icon="shield">{st('run.consent', { v: r.consent.text_version, time: fmtDateTime(r.consent.accepted_at) })}</Notice> : null}
              {r.summary.skipped?.length ? (
                <Notice tone="warn" icon="info">{st('run.skipped', { list: r.summary.skipped.map((s) => `${s.engine_id} (${st(`skip.${s.reason}`)})`).join(', ') })}</Notice>
              ) : null}
              <Frame title={st('run.detected')} sub={<SevCells counts={r.findings.by_severity} />}
                actions={<Link className="btn btn-ghost btn-sm" to={href('findings', { asset_id: r.asset_id })}>{st('run.viewFindings')}</Link>}>
                <div className="chips">
                  <Tag>{st('run.found', { n: r.findings.detected })}</Tag>
                  <Tag>{st('run.fixed', { n: r.findings.verified_fixed })}</Tag>
                  <Tag>{st('run.still', { n: r.findings.still_present })}</Tag>
                </div>
              </Frame>
              <AiRunSummary runId={r.id} finished={!active} />
              <Frame title={st('run.jobs')} sub={st('run.jobs.sub')} flush>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr>
                      <th scope="col">{st('run.engine')}</th><th scope="col">{st('run.where')}</th><th scope="col">{st('col.status')}</th>
                      <th scope="col" className="r">{st('run.attempts')}</th><th scope="col">{st('run.result')}</th>
                    </tr></thead>
                    <tbody>
                      {r.jobs.map((j) => (
                        <tr key={j.id}>
                          <td className="mono">{j.engine_id}</td>
                          <td data-label={st('run.where')} className="small">{st(`run.exec.${j.execution}`)}</td>
                          <td data-label={st('col.status')}><RunStatusPill status={j.status} /></td>
                          <td data-label={st('run.attempts')} className="r num">{j.attempts}/{j.max_attempts}</td>
                          <td data-label={st('run.result')} className="small">
                            {j.status === 'SUCCEEDED' && j.result_summary ? [
                              st('run.found', { n: j.result_summary.findings ?? 0 }),
                              j.result_summary.verified_fixed ? st('run.fixed', { n: j.result_summary.verified_fixed }) : null,
                            ].filter(Boolean).join(' · ') : j.error ? <span className="mono break">{j.error}</span> : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Frame>
            </div>
          </>
        )}
      </Loadable>
    </>
  );
}

/** "Run assessment" button + drawer with profile picker and consent text (asset detail page). */
export function RunAssessmentButton({ asset }: { asset: { id: string; verification_status?: string; scope_status?: string } }) {
  const { st, lang, scanError } = useScanT();
  const org = useOrg();
  const href = useOrgHref();
  const navigate = useNavigate();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [profile, setProfile] = useState('QUICK');
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [key, setKey] = useState(newIdempotencyKey);
  const q = useQuery<Profiles>(open ? `/orgs/${org.orgId}/scan-profiles` : null);
  if (!org.can(SCAN_RUN)) return null;
  const verified = !asset.verification_status || asset.verification_status === 'VERIFIED' || asset.verification_status === 'INHERITED';
  const inScope = !asset.scope_status || asset.scope_status === 'IN_SCOPE';
  const p = q.data?.items.find((x) => x.id === profile);
  const needsConsent = !!p?.requires_consent;
  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      const res = await api<{ run: { id: string } }>(`/orgs/${org.orgId}/scans`, {
        method: 'POST', headers: { 'idempotency-key': key },
        body: { asset_id: asset.id, profile_id: profile, ...(needsConsent ? { consent: { accepted: agree, text_version: q.data!.consent.text_version } } : {}) },
      });
      toast(st('start.done'));
      setOpen(false); setKey(newIdempotencyKey());
      navigate(href(`scans/${res.run.id}`));
    } catch (e) { setErr(scanError(e)); setKey(newIdempotencyKey()); } finally { setBusy(false); }
  };
  return (
    <>
      <Button variant="primary" icon="shield" onClick={() => { setOpen(true); setErr(null); }}>{st('start')}</Button>
      <Drawer open={open} onClose={() => setOpen(false)} title={st('start.title')} sub={st('start.sub')}
        footer={<div className="btn-row">
          <Button variant="primary" busy={busy} disabled={!verified || !inScope || !p || (needsConsent && !agree)} onClick={submit}>{st('start.submit')}</Button>
          <Button variant="ghost" onClick={() => setOpen(false)}>{lang === 'en' ? 'Cancel' : 'Huỷ'}</Button>
        </div>}>
        <div className="stack-lg">
          {!verified ? <Notice tone="warn" icon="lock">{st('start.needVerify')}</Notice> : null}
          {verified && !inScope ? <Notice tone="warn" icon="lock">{st('start.needScope')}</Notice> : null}
          {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
          <Loadable q={q} rows={4}>
            {(d) => (
              <fieldset className="fieldset stack">
                <legend>{st('start.profile')}</legend>
                <div className="stack" role="radiogroup" aria-label={st('start.profile')}>
                  {d.items.map((x) => (
                    <label key={x.id} className={'ws-choice' + (profile === x.id ? ' selected' : '')}>
                      <input type="radio" name="scan_profile" value={x.id} checked={profile === x.id} onChange={() => { setProfile(x.id); setAgree(false); }} />
                      <span>
                        <strong>{x.name[lang]} <Tag>{st(`start.tier.${x.max_tier}`)}</Tag></strong>
                        <small className="muted">{x.explain[lang]}</small>
                      </span>
                    </label>
                  ))}
                </div>
                {needsConsent ? (
                  <div className="stack-sm">
                    <strong>{st('start.consent.title')}</strong>
                    <p className="prose small">{d.consent[lang]}</p>
                    <label className="check"><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} /> {st('start.consent.check')}</label>
                  </div>
                ) : null}
              </fieldset>
            )}
          </Loadable>
        </div>
      </Drawer>
    </>
  );
}

interface EvidenceRow { id: string; scan_run_id: string | null; engine_id: string | null; kind: string; data: Record<string, unknown>; observed_at: string }
type EngineFields = { id: string; engine_id?: string | null; confidence?: string | null; category?: string | null; refs?: string | { type: string; value: string }[] | null;
  verification_status?: string | null; last_scan_run_id?: string | null };

function refHref(r: { type: string; value: string }): string | null {
  if (r.type === 'CWE') { const n = /CWE-(\d+)/i.exec(r.value)?.[1]; return n ? `https://cwe.mitre.org/data/definitions/${n}.html` : null; }
  if (r.type === 'CVE') return `https://www.cve.org/CVERecord?id=${encodeURIComponent(r.value)}`;
  if (r.type === 'URL' && /^https:\/\//.test(r.value)) return r.value;
  return null;
}

/** Engine provenance, confidence, references, verification and structured evidence (finding drawer). */
export function FindingAdvanced({ finding }: { finding: EngineFields }) {
  const { st, fmtDateTime } = useScanT();
  const org = useOrg();
  const href = useOrgHref();
  const [open, setOpen] = useState(false);
  const q = useQuery<EvidenceRow[]>(open && finding.engine_id ? `/orgs/${org.orgId}/finding-evidence/${finding.id}` : null);
  if (!finding.engine_id) return null;
  const refs = (typeof finding.refs === 'string' ? (() => { try { return JSON.parse(finding.refs) as { type: string; value: string }[]; } catch { return []; } })() : finding.refs ?? []);
  const vs = finding.verification_status ?? 'NONE';
  return (
    <section className="section">
      <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary><strong>{st('adv.title')}</strong> <Pill tone={vs === 'VERIFIED_FIXED' ? 'ok' : vs === 'STILL_PRESENT' ? 'wait' : 'neutral'}>{st(`ver.${vs}`)}</Pill></summary>
        <div className="stack" style={{ marginTop: 12 }}>
          <dl className="facts">
            <dt>{st('adv.engine')}</dt><dd className="mono">{finding.engine_id}</dd>
            {finding.confidence ? <><dt>{st('adv.confidence')}</dt><dd>{st(`conf.${finding.confidence}`)}</dd></> : null}
            {finding.category ? <><dt>{st('adv.category')}</dt><dd>{finding.category}</dd></> : null}
            <dt>{st('adv.verification')}</dt><dd>{st(`ver.${vs}`)}</dd>
            {finding.last_scan_run_id ? <><dt>{st('adv.run')}</dt><dd><Link to={href(`scans/${finding.last_scan_run_id}`)} className="mono">{finding.last_scan_run_id}</Link></dd></> : null}
            {refs.length ? <><dt>{st('adv.refs')}</dt><dd className="chips">{refs.map((r) => {
              const u = refHref(r);
              return u ? <a key={r.type + r.value} className="tag" href={u} target="_blank" rel="noopener noreferrer">{r.value}</a> : <Tag key={r.type + r.value}>{r.value}</Tag>;
            })}</dd></> : null}
          </dl>
          <h4 className="small">{st('adv.evidence')}</h4>
          {open ? (
            <Loadable q={q} rows={2}>
              {(rows) => rows.length === 0 ? <p className="faint small">{st('adv.noEvidence')}</p> : (
                <ul className="stack-sm">
                  {rows.map((e) => (
                    <li key={e.id}>
                      <div className="faint small">{e.kind} · {e.engine_id} · {fmtDateTime(e.observed_at)}</div>
                      <pre className="code evidence">{JSON.stringify(e.data, null, 2)}</pre>
                    </li>
                  ))}
                </ul>
              )}
            </Loadable>
          ) : null}
        </div>
      </details>
    </section>
  );
}
