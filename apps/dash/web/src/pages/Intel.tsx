// OWNER: intel agent (S4). Security news + vulnerability matches + observed technology, remediation tasks
// (with "Request re-check"), the posture index panel and the per-user Simple/Advanced mode.
// Simple mode hides CVSS/EPSS and shows plain-language next actions; Advanced shows the scoring detail.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n, type TKey } from '../i18n';
import type { Action, Severity } from '../lib/types';
import {
  Button, Drawer, Empty, Field, FormError, Frame, Loadable, Notice, PageHead, Pill, Segmented, SevChip, Tabs, useDocTitle, useToast, type Tone,
} from '../components/ui';
import { useOrgHref } from '../components/Shell';

const can = (org: ReturnType<typeof useOrg>, a: string) => org.can(a as Action);

/* ---------------- Simple / Advanced mode (per user, server-side) ---------------- */

type UiMode = 'SIMPLE' | 'ADVANCED';
const ModeCtx = createContext<{ mode: UiMode; setMode: (m: UiMode) => void }>({ mode: 'SIMPLE', setMode: () => {} });

export function UiModeProvider({ children }: { children: ReactNode }) {
  const org = useOrg();
  const [mode, setModeState] = useState<UiMode>('SIMPLE');
  useEffect(() => {
    if (!can(org, 'posture.read')) return;
    api<{ ui_mode: UiMode }>(`/orgs/${org.orgId}/posture/prefs`).then((p) => setModeState(p.ui_mode), () => {});
  }, [org.orgId]); // eslint-disable-line react-hooks/exhaustive-deps
  const setMode = useCallback((m: UiMode) => {
    setModeState(m);
    api(`/orgs/${org.orgId}/posture/prefs`, { method: 'PUT', body: { ui_mode: m } }).catch(() => {});
  }, [org.orgId]);
  return <ModeCtx.Provider value={{ mode, setMode }}>{children}</ModeCtx.Provider>;
}
export const useUiMode = () => useContext(ModeCtx);

export function ModeToggle() {
  const { t } = useI18n();
  const { mode, setMode } = useUiMode();
  return (
    <Segmented<UiMode> value={mode} label={t('mode.label')} onChange={setMode}
      options={[{ value: 'SIMPLE', label: t('mode.SIMPLE') }, { value: 'ADVANCED', label: t('mode.ADVANCED') }]} />
  );
}

/* ---------------- Posture panel ---------------- */

interface Category { key: string; weight: number; status: string; score: number | null; coverage: number | null; gated: boolean; open_findings: number;
  top: { finding_id: string; title: string; severity: string; penalty: number; kev: boolean }[] }
interface NextAction { kind: string; finding_id?: string; title?: string; asset_id?: string; category?: string; count?: number }
interface Posture { aggregate: number | null; band: string | null; insufficient: boolean; coverage: number; categories: Category[];
  excluded_assets: { unverified: number; out_of_scope: number }; next_actions: NextAction[]; label: { vi: string; en: string };
  applicable?: boolean; reason?: string | null; method_version: string }

const bandTone = (b: string | null): Tone => (b === 'urgent' ? 'bad' : b === 'needs_work' ? 'wait' : b ? 'ok' : 'neutral');

export function PosturePanel({ assetId }: { assetId?: string }) {
  const { t, tx, lang } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const { mode } = useUiMode();
  const q = useQuery<Posture>(can(org, 'posture.read') ? `/orgs/${org.orgId}/posture${assetId ? `/assets/${assetId}` : ''}` : null);
  if (!can(org, 'posture.read')) return null;
  return (
    <Frame title={t('pos.title')} sub={t('pos.notProof')} actions={<ModeToggle />}>
      <Loadable q={q} rows={4}>
        {(p) => {
          if (assetId && p.applicable === false) return <Notice>{t('pos.na', { reason: p.reason ?? '' })}</Notice>;
          const cats = p.categories.filter((c) => c.status !== 'NOT_APPLICABLE');
          return (
            <div className="stack">
              <div className="row" style={{ display: 'flex', gap: 16, alignItems: 'baseline', flexWrap: 'wrap' }}>
                {p.aggregate === null ? <Notice tone="warn">{t('pos.insufficient')}</Notice> : (
                  <>
                    <span className="strip-value" style={{ fontSize: 32 }}>{Math.round(p.aggregate)}<small className="faint">/100</small></span>
                    <Pill tone={bandTone(p.band)}>{tx('pos.band', p.band)}</Pill>
                  </>
                )}
                <span className="faint small">{t('pos.coverage', { p: Math.round(p.coverage * 100) })}</span>
              </div>
              <p className="faint small">{lang === 'vi' ? p.label.vi : p.label.en}</p>
              {p.excluded_assets.unverified || p.excluded_assets.out_of_scope
                ? <p className="faint small">{t('pos.excluded', { u: p.excluded_assets.unverified, o: p.excluded_assets.out_of_scope })}</p> : null}
              <ul className="list">
                {cats.map((c) => (
                  <li key={c.key} className="list-row">
                    <div className="grow min0">
                      <div className="row-title">{tx('pos.cat', c.key)}</div>
                      {mode === 'ADVANCED' ? (
                        <div className="row-sub">{t('pos.weight', { w: c.weight })}{c.coverage !== null ? ` · ${t('pos.coverage', { p: Math.round(c.coverage * 100) })}` : ''}
                          {c.gated ? ` · ${t('pos.gated')}` : ''}{c.top.length ? ` · ${c.top.map((x) => `${x.title} (−${x.penalty})`).join(', ')}` : ''}</div>
                      ) : null}
                    </div>
                    {c.status === 'ASSESSED' && c.score !== null
                      ? <Pill tone={c.score < 40 ? 'bad' : c.score < 70 ? 'wait' : 'ok'}>{Math.round(c.score)}</Pill>
                      : <Pill>{tx('pos.st', c.status)}</Pill>}
                  </li>
                ))}
              </ul>
              {p.next_actions.length ? (
                <div>
                  <h3 className="strip-label">{t('pos.next')}</h3>
                  <ul className="list">
                    {p.next_actions.slice(0, mode === 'SIMPLE' ? 3 : 8).map((a, i) => (
                      <li key={i} className="list-row">
                        {a.finding_id ? <Link to={href('findings', { finding: a.finding_id })}>{t(`pos.next.${a.kind}` as TKey, { title: a.title ?? '' })}</Link>
                          : <span>{t(`pos.next.${a.kind}` as TKey, { count: a.count ?? 0, category: a.category ? tx('pos.cat', a.category) : '' })}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          );
        }}
      </Loadable>
    </Frame>
  );
}

/* ---------------- Security news / matches / technology ---------------- */

interface Advisory { id: string; cve: string | null; title: string | null; summary: string | null; vendor: string | null; product_name: string | null; kev: boolean;
  kev_date_added: string | null; kev_ransomware: boolean; kev_action: string | null; epss: number | null; cvss: number | null; sources: string[];
  matched?: boolean; match_type?: string | null; needs_verification?: boolean; asset_count?: number; affected?: { ranges: Record<string, string>[] }[] }
interface News { days: number; relevant: Advisory[]; general: Advisory[] }
interface Match { match_id: string; asset_id: string; asset_name: string; product: string; observed_version: string | null; match_type: string; confidence: string;
  needs_verification: boolean; finding_id: string | null; finding_status: string | null; advisory: Advisory }
interface Tech { id: string; asset_id: string; asset_name: string; product: string; name: string; version: string | null; source_engine: string; source_kind: string }

function AdvisoryRow({ a, advanced }: { a: Advisory; advanced: boolean }) {
  const { t, fmtDate } = useI18n();
  return (
    <li className="list-row">
      <div className="grow min0">
        <div className="row-title">{a.cve ?? a.id} — {a.title ?? `${a.vendor ?? ''} ${a.product_name ?? ''}`}</div>
        <div className="row-sub">
          {a.kev_date_added ? fmtDate(a.kev_date_added) : ''}{a.asset_count ? ` · ${t('intel.assets', { n: a.asset_count })}` : ''}
          {advanced && a.cvss !== null ? ` · CVSS ${a.cvss}` : ''}{advanced && a.epss !== null ? ` · EPSS ${(a.epss * 100).toFixed(1)}%` : ''}
        </div>
        {a.needs_verification ? <div className="row-sub">{t('intel.needsVerify.hint')}</div> : null}
      </div>
      <span className="chips">
        {a.kev ? <Pill tone="bad">{t('intel.kev')}</Pill> : null}
        {a.kev_ransomware ? <Pill tone="bad">{t('intel.ransomware')}</Pill> : null}
        {a.matched ? (a.needs_verification ? <Pill tone="wait">{t('intel.needsVerify')}</Pill> : <Pill tone="bad">{t('intel.versionMatch')}</Pill>) : null}
      </span>
    </li>
  );
}

type IntelTab = 'news' | 'matches' | 'tech';
export function IntelPage() {
  const { t } = useI18n();
  useDocTitle('intel.title');
  const org = useOrg();
  const href = useOrgHref();
  const { mode } = useUiMode();
  const adv = mode === 'ADVANCED';
  const [tab, setTab] = useState<IntelTab>('news');
  const news = useQuery<News>(tab === 'news' ? `/orgs/${org.orgId}/intel/news` : null);
  const matches = useQuery<{ items: Match[] }>(tab === 'matches' ? `/orgs/${org.orgId}/intel/matches` : null);
  const tech = useQuery<{ items: Tech[] }>(tab === 'tech' ? `/orgs/${org.orgId}/intel/technologies` : null);
  return (
    <>
      <PageHead title={t('intel.title')} lede={t('intel.lede')} actions={<ModeToggle />} />
      <Tabs<IntelTab> value={tab} onChange={setTab} label={t('intel.title')}
        tabs={[{ value: 'news', label: t('intel.title') }, { value: 'matches', label: t('intel.matches') }, { value: 'tech', label: t('intel.tech') }]} />
      <div className="stack-lg">
        {tab === 'news' ? (
          <Loadable q={news}>
            {(n) => (
              <>
                <Frame title={t('intel.relevant')} flush>
                  {n.relevant.length ? <ul className="list">{n.relevant.map((a) => <AdvisoryRow key={a.id} a={a} advanced={adv} />)}</ul>
                    : <Empty icon="check" title={t('intel.empty', { d: n.days })} />}
                </Frame>
                <Frame title={t('intel.general')} flush>
                  {n.general.length ? <ul className="list">{n.general.map((a) => <AdvisoryRow key={a.id} a={a} advanced={adv} />)}</ul>
                    : <Empty icon="inbox" title={t('intel.empty', { d: n.days })} />}
                </Frame>
              </>
            )}
          </Loadable>
        ) : null}
        {tab === 'matches' ? (
          <Frame flush>
            <Loadable q={matches}>
              {(m) => m.items.length === 0 ? <Empty icon="search" title={t('intel.matches.empty')} /> : (
                <ul className="list">
                  {m.items.map((x) => (
                    <li key={x.match_id} className="list-row">
                      <div className="grow min0">
                        <div className="row-title">{x.advisory.cve ?? x.advisory.id} · {x.asset_name}</div>
                        <div className="row-sub">{x.product} {x.observed_version ?? t('intel.version.unknown')}
                          {adv && x.advisory.cvss !== null ? ` · CVSS ${x.advisory.cvss}` : ''}{adv && x.advisory.epss !== null ? ` · EPSS ${(x.advisory.epss * 100).toFixed(1)}%` : ''}
                          {adv ? ` · ${x.confidence}` : ''}</div>
                        {x.needs_verification ? <div className="row-sub">{t('intel.needsVerify.hint')}</div> : null}
                      </div>
                      <span className="chips">
                        {x.advisory.kev ? <Pill tone="bad">{t('intel.kev')}</Pill> : null}
                        {x.needs_verification ? <Pill tone="wait">{t('intel.needsVerify')}</Pill> : <Pill tone="bad">{t('intel.versionMatch')}</Pill>}
                        {x.finding_id ? <Link className="btn btn-ghost btn-sm" to={href('findings', { finding: x.finding_id })}>{t('task.findings')}</Link> : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Loadable>
          </Frame>
        ) : null}
        {tab === 'tech' ? (
          <Frame flush>
            <Loadable q={tech}>
              {(m) => m.items.length === 0 ? <Empty icon="search" title={t('intel.tech.empty')} /> : (
                <ul className="list">
                  {m.items.map((x) => (
                    <li key={x.id} className="list-row">
                      <div className="grow min0">
                        <div className="row-title">{x.name} {x.version ?? ''}</div>
                        <div className="row-sub"><Link to={href(`assets/${x.asset_id}`)}>{x.asset_name}</Link>{adv ? ` · ${t('intel.source', { s: `${x.source_engine} / ${x.source_kind}` })}` : ''}</div>
                      </div>
                      {x.version ? null : <Pill>{t('intel.version.unknown')}</Pill>}
                    </li>
                  ))}
                </ul>
              )}
            </Loadable>
          </Frame>
        ) : null}
      </div>
    </>
  );
}

/* ---------------- Remediation tasks ---------------- */

interface TaskRow { id: string; kind: string; title: string; status: string; asset_id: string | null; asset_name: string | null; due_at: string | null; overdue: boolean;
  assignee: { id: string; name: string | null } | null; recheck: { run_id: string; engine_id: string; result: string | null; finished_at: string | null } | null; finding_count?: number }
interface TaskDetail extends TaskRow { findings: { id: string; title: string; severity: Severity; status: string; verification_status: string; engine_id: string | null; open: boolean }[];
  notes: { id: string; author: string; body: string; at: string }[] }
interface Assignee { id: string; name: string; role: string; can_check: boolean }

const statusTone = (s: string): Tone => (s === 'DONE' ? 'ok' : s === 'RECHECK_PENDING' ? 'run' : s === 'CANCELLED' ? 'neutral' : 'wait');

export function TasksPage() {
  const { t, tx, fmtDate } = useI18n();
  useDocTitle('task.title');
  const org = useOrg();
  const q = useQuery<{ items: TaskRow[] }>(`/orgs/${org.orgId}/tasks`);
  const [open, setOpen] = useState<string | null>(null);
  const [create, setCreate] = useState<null | 'task' | 'check'>(null);
  return (
    <>
      <PageHead title={t('task.title')} lede={t('task.lede')} actions={<>
        {can(org, 'task.work') ? <Button onClick={() => setCreate('check')}>{t('task.checkReq')}</Button> : null}
        {can(org, 'task.manage') ? <Button variant="primary" icon="plus" onClick={() => setCreate('task')}>{t('task.new')}</Button> : null}
      </>} />
      <Frame flush>
        <Loadable q={q}>
          {(d) => d.items.length === 0 ? <Empty icon="check" title={t('task.empty')} /> : (
            <ul className="list">
              {d.items.map((x) => (
                <li key={x.id}>
                  <button type="button" className="list-row plain" style={{ width: '100%', textAlign: 'left' }} onClick={() => setOpen(x.id)}>
                    <div className="grow min0">
                      <div className="row-title ellipsis">{x.title}</div>
                      <div className="row-sub">{tx('task.kind', x.kind)} · {x.asset_name ?? ''} · {x.assignee?.name ?? t('task.unassigned')}
                        {x.due_at ? ` · ${t('task.due')} ${fmtDate(x.due_at)}` : ''}</div>
                    </div>
                    {x.overdue ? <Pill tone="bad">{t('task.overdue')}</Pill> : null}
                    {x.recheck?.result ? <Pill tone={x.recheck.result === 'FIXED' ? 'ok' : 'bad'}>{tx('task.res', x.recheck.result)}</Pill> : null}
                    <Pill tone={statusTone(x.status)}>{tx('task.st', x.status)}</Pill>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Loadable>
      </Frame>
      {open ? <TaskDrawer id={open} onClose={() => { setOpen(null); q.reload(); }} /> : null}
      {create ? <CreateDrawer kind={create} onClose={() => setCreate(null)} onDone={() => { setCreate(null); q.reload(); }} /> : null}
    </>
  );
}

function CreateDrawer({ kind, onClose, onDone }: { kind: 'task' | 'check'; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const people = useQuery<Assignee[]>(`/orgs/${org.orgId}/tasks/assignees`);
  const [ids, setIds] = useState('');
  const [title, setTitle] = useState('');
  const [who, setWho] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const submit = async () => {
    setBusy(true); setErr(null);
    const finding_ids = ids.split(/[\s,]+/).filter(Boolean);
    try {
      if (kind === 'task') await api(`/orgs/${org.orgId}/tasks`, { body: { finding_ids, title: title || undefined, assignee_user_id: who || undefined, note: note || undefined } });
      else await api(`/orgs/${org.orgId}/tasks/check-request`, { body: { finding_ids, analyst_user_id: who, note: note || undefined } });
      toast(t('task.created'));
      onDone();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  const options = (people.data ?? []).filter((p) => kind === 'task' || p.can_check);
  return (
    <Drawer open onClose={onClose} title={kind === 'task' ? t('task.new') : t('task.checkReq')}
      footer={<Button variant="primary" busy={busy} onClick={submit} disabled={!ids.trim() || (kind === 'check' && !who)}>{t('task.save')}</Button>}>
      <div className="stack">
        <FormError error={err} />
        <Field label={t('task.findingIds')} htmlFor="tk-ids"><input id="tk-ids" className="input mono" value={ids} onChange={(e) => setIds(e.target.value)} /></Field>
        {kind === 'task' ? <Field label={t('task.titleField')} htmlFor="tk-title" optional><input id="tk-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></Field> : null}
        <Field label={kind === 'task' ? t('task.assignee') : t('task.analyst')} htmlFor="tk-who" optional={kind === 'task'}>
          <select id="tk-who" className="select" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">{kind === 'task' ? t('task.unassigned') : '—'}</option>
            {options.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.role})</option>)}
          </select>
        </Field>
        <Field label={t('task.notes')} htmlFor="tk-note" optional><textarea id="tk-note" className="input" rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Drawer>
  );
}

function TaskDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, tx, fmtDateTime } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const href = useOrgHref();
  const { mode } = useUiMode();
  const q = useQuery<TaskDetail>(`/orgs/${org.orgId}/tasks/${id}`);
  const [note, setNote] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setErr(null);
    try { await fn(); q.reload(); } catch (e) { setErr(e); } finally { setBusy(null); }
  };
  return (
    <Drawer open onClose={onClose} wide title={q.data?.title ?? '…'} sub={q.data ? tx('task.kind', q.data.kind) : undefined}>
      <Loadable q={q}>
        {(d) => (
          <div className="stack">
            <FormError error={err} />
            <div className="chips">
              <Pill tone={statusTone(d.status)}>{tx('task.st', d.status)}</Pill>
              {d.overdue ? <Pill tone="bad">{t('task.overdue')}</Pill> : null}
              <span className="faint small">{t('task.assignee')}: {d.assignee?.name ?? t('task.unassigned')}{d.due_at ? ` · ${t('task.due')} ${fmtDateTime(d.due_at)}` : ''}</span>
            </div>
            {d.recheck ? (
              <Notice tone={d.recheck.result === 'FIXED' ? 'ok' : d.recheck.result ? 'warn' : 'neutral'}>
                {t('task.recheck.result')}: {d.recheck.result ? tx('task.res', d.recheck.result) : tx('task.st', 'RECHECK_PENDING')}
                {mode === 'ADVANCED' ? <> · <Link to={href(`scans/${d.recheck.run_id}`)}>{d.recheck.engine_id}</Link></> : null}
              </Notice>
            ) : null}
            <Frame title={t('task.findings')} flush>
              <ul className="list">
                {d.findings.map((f) => (
                  <li key={f.id}>
                    <Link className="list-row plain" to={href('findings', { finding: f.id })}>
                      <SevChip sev={f.severity} />
                      <div className="grow min0"><div className="row-title ellipsis">{f.title}</div>
                        {mode === 'ADVANCED' ? <div className="row-sub mono">{f.engine_id ?? '—'} · {f.verification_status}</div> : null}</div>
                      <Pill tone={f.open ? 'wait' : 'ok'}>{tx('status', f.status)}</Pill>
                    </Link>
                  </li>
                ))}
              </ul>
            </Frame>
            {can(org, 'scan.run') && !['DONE', 'CANCELLED', 'RECHECK_PENDING'].includes(d.status) ? (
              <div className="stack">
                <label className="small"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> {t('task.recheck.consent')}</label>
                <Button variant="primary" icon="refresh" busy={busy === 'recheck'} onClick={() => run('recheck', async () => {
                  const profiles = consent ? await api<{ consent: { text_version: string } }>(`/orgs/${org.orgId}/scan-profiles`).catch(() => null) : null;
                  await api(`/orgs/${org.orgId}/tasks/${id}/recheck`, { body: consent && profiles ? { consent: { accepted: true, text_version: profiles.consent.text_version } } : {} });
                  toast(t('task.recheck.queued'));
                })}>{t('task.recheck')}</Button>
              </div>
            ) : null}
            <Frame title={t('task.notes')}>
              <ul className="list">{d.notes.map((n) => <li key={n.id} className="list-row"><div className="grow"><div>{n.body}</div><div className="row-sub faint">{fmtDateTime(n.at)}</div></div></li>)}</ul>
              {can(org, 'task.work') ? (
                <div className="stack">
                  <textarea className="input" rows={2} aria-label={t('task.addNote')} value={note} onChange={(e) => setNote(e.target.value)} />
                  <div className="chips">
                    <Button size="sm" busy={busy === 'note'} disabled={!note.trim()} onClick={() => run('note', async () => {
                      await api(`/orgs/${org.orgId}/tasks/${id}`, { method: 'PATCH', body: { note } }); setNote('');
                    })}>{t('task.addNote')}</Button>
                    {d.status === 'OPEN' ? <Button size="sm" busy={busy === 'ip'} onClick={() => run('ip', () => api(`/orgs/${org.orgId}/tasks/${id}`, { method: 'PATCH', body: { status: 'IN_PROGRESS' } }))}>{tx('task.st', 'IN_PROGRESS')}</Button> : null}
                    {can(org, 'task.manage') && d.status !== 'DONE' ? <Button size="sm" busy={busy === 'done'} onClick={() => run('done', () => api(`/orgs/${org.orgId}/tasks/${id}`, { method: 'PATCH', body: { status: 'DONE' } }))}>{tx('task.st', 'DONE')}</Button> : null}
                  </div>
                </div>
              ) : null}
            </Frame>
          </div>
        )}
      </Loadable>
    </Drawer>
  );
}
