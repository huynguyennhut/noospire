import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, asList, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n, type TKey } from '../i18n';
import type { Finding, FindingDetail, FindingEvent, FindingStatus, Member } from '../lib/types';
import { actorLabel, fromDateInput, isOpen, isOverdue, toDateInput } from '../lib/util';
import { Button, Drawer, ErrorState, F, FormError, Notice, Pill, SevChip, Skeleton, Tag, useToast, type Tone } from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { FindingAdvanced } from './Scans'; // orchestrator
import { AiExplainPanel } from './AiComponents'; // AI (S6)

const STATUS_TONE: Record<FindingStatus, Tone> = {
  NEW: 'neutral', CONFIRMED: 'wait', IN_PROGRESS: 'run', PENDING_VERIFICATION: 'run',
  RESOLVED: 'ok', FALSE_POSITIVE: 'neutral', RISK_ACCEPTED: 'neutral',
};

export function StatusPill({ status }: { status: FindingStatus }) {
  const { tx } = useI18n();
  return <Pill tone={STATUS_TONE[status] ?? 'neutral'}>{tx('status', status)}</Pill>;
}

/** Members for assignee pickers (only when the role may read members). */
export function useMembers() {
  const org = useOrg();
  const q = useQuery<Member[] | { items: Member[] }>(org.can('member.read') ? `/orgs/${org.orgId}/members` : null);
  return asList(q.data);
}

export function FindingsTable({ items, onOpen, members }: { items: Finding[]; onOpen: (id: string) => void; members: Member[] }) {
  const { t, fmtDate } = useI18n();
  const org = useOrg();
  const who = (f: Finding) => {
    if (!f.assignee_user_id) return <span className="faint">{t('common.unassigned')}</span>;
    if (f.assignee_user_id === org.userId) return t('common.me');
    return f.assignee?.name ?? f.assignee_name ?? members.find((m) => m.user_id === f.assignee_user_id)?.name ?? '—';
  };
  return (
    <div className="table-wrap">
      <table className="table ledger stack-sm-table">
        <thead><tr>
          <th scope="col">{t('fd.col.finding')}</th>
          <th scope="col" className="hide-sm">{t('fd.col.asset')}</th>
          <th scope="col">{t('fd.col.status')}</th>
          <th scope="col" className="hide-sm">{t('fd.col.assignee')}</th>
          <th scope="col">{t('fd.col.due')}</th>
          <th scope="col" className="r">{t('fd.col.priority')}</th>
        </tr></thead>
        <tbody>
          {items.map((f) => (
            <tr key={f.id} className="clickable" onClick={() => onOpen(f.id)}>
              <td data-label={t('fd.col.finding')}>
                <div className="title-line">
                  <SevChip sev={f.severity} />
                  <button type="button" className="link-btn row-title" onClick={(e) => { e.stopPropagation(); onOpen(f.id); }}>{f.title}</button>
                </div>
                <div className="row-sub">
                  {f.kev ? <Tag>{t('fd.kev')}</Tag> : null}
                  {f.cve ? <span className="mono">{f.cve}</span> : null}
                  {f.needs_review ? <Tag>{t('fd.needsReview')}</Tag> : null}
                  {f.location ? <span className="mono ellipsis">{f.location}</span> : null}
                </div>
              </td>
              <td data-label={t('fd.col.asset')} className="hide-sm">{f.asset?.name ?? f.asset_name ?? f.asset_id}</td>
              <td data-label={t('fd.col.status')}><StatusPill status={f.status} /></td>
              <td data-label={t('fd.col.assignee')} className="hide-sm">{who(f)}</td>
              <td data-label={t('fd.col.due')}>
                {f.due_at ? <span className={isOverdue(f) ? 'overdue' : ''}>{fmtDate(f.due_at)}{isOverdue(f) ? ` · ${t('fd.overdue')}` : ''}</span> : <span className="faint">—</span>}
              </td>
              <td data-label={t('fd.col.priority')} className="r num"><strong>{f.priority ? Math.round(f.priority.score) : '—'}</strong></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function eventText(ev: FindingEvent, t: (k: TKey, v?: Record<string, string | number>) => string, tx: (p: string, v: string | null | undefined) => string, fmtDate: (s: string | null | undefined) => string, nameOf: (id: string | null | undefined) => string) {
  const kind = tx('ev', ev.kind);
  if (ev.kind === 'STATUS') return `${kind}: ${tx('status', ev.from_value)} → ${tx('status', ev.to_value)}`;
  if (ev.kind === 'ASSIGN') return `${kind}: ${nameOf(ev.from_value)} → ${nameOf(ev.to_value)}`;
  if (ev.kind === 'DUE') return `${kind}: ${ev.from_value ? fmtDate(ev.from_value) : '—'} → ${ev.to_value ? fmtDate(ev.to_value) : '—'}`;
  if (ev.kind === 'REVIEW' && ev.to_value) return `${kind}: ${tx('review', ev.to_value)}`;
  if (ev.kind === 'EXCEPTION' && ev.to_value) return `${kind}: ${tx('status', ev.to_value)}`;
  void t;
  return kind;
}

export function FindingDrawer({ findingId, onClose, onChanged }: { findingId: string | null; onClose: () => void; onChanged: () => void }) {
  const { t, tx, reason, fmtDate, fmtDateTime, fmtRelative, errorText } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const toast = useToast();
  const members = useMembers();
  const q = useQuery<FindingDetail>(findingId ? `/orgs/${org.orgId}/findings/${findingId}` : null);
  const [note, setNote] = useState('');
  const [pending, setPending] = useState<FindingStatus | null>(null);
  const [assignee, setAssignee] = useState('');
  const [due, setDue] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);

  const f = q.data && q.data.id === findingId ? q.data : undefined;
  useEffect(() => {
    if (!f) return;
    setAssignee(f.assignee_user_id ?? '');
    setDue(toDateInput(f.due_at));
  }, [f?.id, f?.assignee_user_id, f?.due_at]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setNote(''); setPending(null); setErr(null); }, [findingId]);

  const canWrite = org.can('finding.write');
  const canWork = org.can('finding.work');
  const canVerify = org.can('finding.verify');
  const nameOf = (id: string | null | undefined) => {
    if (!id) return t('common.unassigned');
    if (id === org.userId) return t('common.me');
    return members.find((m) => m.user_id === id)?.name ?? id;
  };

  const patch = async (key: string, body: Record<string, unknown>) => {
    if (!f) return;
    setBusy(key); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/findings/${f.id}`, { method: 'PATCH', body });
      toast(t('fd.a.done'));
      setNote(''); setPending(null);
      q.reload(); onChanged();
    } catch (ex) { setErr(ex); toast(errorText(ex), 'bad'); } finally { setBusy(null); }
  };

  const withNote = (status: FindingStatus) => {
    const n = note.trim();
    return n ? { status, note: n } : { status };
  };

  const actions: { key: string; label: string; primary?: boolean; run: () => void }[] = [];
  if (f) {
    const st = f.status;
    if (canWork && (st === 'NEW' || st === 'CONFIRMED')) {
      actions.push({ key: 'take', label: t('fd.a.take'), primary: true, run: () => patch('take', { ...withNote('IN_PROGRESS'), assignee_user_id: org.userId }) });
    }
    if (canWork && st === 'IN_PROGRESS') {
      actions.push({ key: 'verify-req', label: t('fd.a.toVerify'), primary: true, run: () => patch('verify-req', withNote('PENDING_VERIFICATION')) });
    }
    if (canWrite && st === 'NEW') actions.push({ key: 'confirm', label: t('fd.a.confirm'), run: () => patch('confirm', withNote('CONFIRMED')) });
    if (canWrite && canVerify && st === 'PENDING_VERIFICATION') {
      actions.push({ key: 'resolve', label: t('fd.a.verify'), primary: true, run: () => patch('resolve', withNote('RESOLVED')) });
    }
    if (canWrite && isOpen(f)) {
      actions.push({ key: 'fp', label: t('fd.a.falsePositive'), run: () => setPending('FALSE_POSITIVE') });
      actions.push({ key: 'ra', label: t('fd.a.accept'), run: () => setPending('RISK_ACCEPTED') });
    }
    if (canWrite && !isOpen(f)) actions.push({ key: 'reopen', label: t('fd.a.reopen'), run: () => patch('reopen', withNote('CONFIRMED')) });
  }
  const noteOk = note.trim().length >= 8;

  return (
    <Drawer open={!!findingId} onClose={onClose} wide
      title={f ? f.title : t('common.loading')}
      sub={f ? (
        <div className="chips">
          <SevChip sev={f.severity} />
          <StatusPill status={f.status} />
          {f.kev ? <Tag>{t('fd.kev')}</Tag> : null}
          {isOverdue(f) ? <Tag>{t('fd.overdue')}</Tag> : null}
        </div>
      ) : null}>
      {!f ? (q.error ? <ErrorState error={q.error} onRetry={q.reload} /> : <Skeleton rows={8} />) : (
        <div className="stack-lg">
          {f.exception ? <Notice tone="neutral" icon="shield">{t('fd.d.exception', { time: fmtDate(f.exception.expires_at) })} — {f.exception.reason}</Notice> : null}
          {f.needs_review ? <Notice tone="warn" icon="alert">{t('fd.d.review', { reason: tx('review', f.review_reason ?? '') })}</Notice> : null}

          {f.priority ? (
            <section className="section">
              <h3>{t('fd.d.why')} <span className="faint num">· {t('fd.d.score', { score: Math.round(f.priority.score) })}</span></h3>
              <ul className="reasons">
                {f.priority.reasons.map((r) => <li key={r}>{reason(r)}</li>)}
              </ul>
            </section>
          ) : null}

          <section className="section">
            <dl className="facts">
              <dt>{t('fd.d.asset')}</dt>
              <dd>{f.asset ? <Link to={href(`assets/${f.asset.id}`)}>{f.asset.name}</Link> : f.asset_name ?? f.asset_id}</dd>
              {f.location ? <><dt>{t('fd.d.location')}</dt><dd className="mono break">{f.location}</dd></> : null}
              {f.rule_id ? <><dt>{t('fd.d.rule')}</dt><dd className="mono break">{f.rule_id}</dd></> : null}
              {f.source ? <><dt>{t('fd.d.source')}</dt><dd>{f.source.name} <span className="tag">{tx('src.kind', f.source.kind)}</span></dd></> : null}
              <dt>{t('fd.d.firstSeen')}</dt><dd>{fmtDateTime(f.first_seen_at)}</dd>
              <dt>{t('fd.d.lastSeen')}</dt><dd>{fmtDateTime(f.last_seen_at)}</dd>
            </dl>
          </section>

          {f.cve || f.kev || f.cvss ? (
            <section className="section">
              <h3>{t('fd.d.intel')}</h3>
              <div className="chips">
                {f.cve ? <span className="mono">{f.cve}</span> : null}
                {f.cvss ? <Tag>{t('fd.d.cvss', { v: f.cvss })}</Tag> : null}
                {f.kev ? <Tag>{t('fd.kev')}</Tag> : null}
              </div>
              {f.kev ? <p className="small">{t('fd.d.kev')}</p> : null}
              <p className="faint small">
                {f.intel_source ? t('fd.d.intelSource', { source: f.intel_source, time: f.intel_updated_at ? fmtDateTime(f.intel_updated_at) : '—' }) : t('fd.d.intelNoSource')}
              </p>
            </section>
          ) : null}

          <section className="section">
            <h3>{t('fd.d.evidence')}</h3>
            {f.evidence ? <pre className="code evidence">{f.evidence}</pre> : <p className="faint">{t('fd.d.evidence.none')}</p>}
          </section>
          <section className="section">
            <h3>{t('fd.d.recommendation')}</h3>
            {f.recommendation ? <p className="prose">{f.recommendation}</p> : <p className="faint">{t('fd.d.recommendation.none')}</p>}
          </section>
          <FindingAdvanced finding={f} />
          <AiExplainPanel findingId={f.id} />
          <section className="section">
            <h3>{t('fd.d.bugReport')}</h3>
            <p className="faint">{t('fd.d.bugReport.sub')}</p>
            <div className="row" style={{ gap: 8 }}>
              <a className="btn btn-secondary btn-sm" href={`/api/orgs/${org.orgId}/findings/${f.id}/bug-report?format=pdf`} download>PDF</a>
              <a className="btn btn-ghost btn-sm" href={`/api/orgs/${org.orgId}/findings/${f.id}/bug-report?format=md`} download>Markdown</a>
            </div>
          </section>

          <section className="section">
            <h3>{t('fd.d.workflow')}</h3>
            {actions.length === 0 && !canWrite ? <p className="faint">{t('fd.d.readOnly')}</p> : (
              <div className="stack">
                <F label={pending ? t('fd.d.reason') : t('fd.d.note')} optional={!pending} error={pending && note && !noteOk ? t('fd.a.needNote') : undefined}>
                  {(id) => <textarea id={id} className="textarea" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />}
                </F>
                {pending ? (
                  <div className="btn-row">
                    <Button variant="primary" busy={busy === 'pending'} disabled={!noteOk} onClick={() => patch('pending', { status: pending, note: note.trim() })}>
                      {pending === 'FALSE_POSITIVE' ? t('fd.a.falsePositive') : t('fd.a.accept')}
                    </Button>
                    <Button variant="ghost" onClick={() => setPending(null)}>{t('common.cancel')}</Button>
                  </div>
                ) : (
                  <div className="btn-row">
                    {actions.map((a) => (
                      <Button key={a.key} variant={a.primary ? 'primary' : 'secondary'} busy={busy === a.key} disabled={!!busy && busy !== a.key} onClick={a.run}>{a.label}</Button>
                    ))}
                    {org.can('exception.manage') && isOpen(f) ? (
                      <Link className="btn btn-ghost" to={href('findings/exceptions', { new: '1', asset: f.asset_id, scope: 'FINDING', value: f.id })}>{t('fd.d.createException')}</Link>
                    ) : null}
                  </div>
                )}
                {canWrite ? (
                  <div className="form-grid">
                    <F label={t('fd.d.assignee')}>{(id) => (
                      <select id={id} className="select" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
                        <option value="">{t('common.unassigned')}</option>
                        {members.length ? members.map((m) => <option key={m.user_id} value={m.user_id}>{m.name}{m.user_id === org.userId ? ` (${t('common.me')})` : ''}</option>)
                          : <option value={org.userId}>{t('common.me')}</option>}
                        {assignee && !members.some((m) => m.user_id === assignee) && assignee !== org.userId ? <option value={assignee}>{f.assignee?.name ?? f.assignee_name ?? assignee}</option> : null}
                      </select>
                    )}</F>
                    <F label={t('fd.d.due')}>{(id) => <input id={id} type="date" className="input" value={due} onChange={(e) => setDue(e.target.value)} />}</F>
                    <div className="field field-end">
                      <Button busy={busy === 'assign'}
                        disabled={assignee === (f.assignee_user_id ?? '') && due === toDateInput(f.due_at)}
                        onClick={() => {
                          const body: Record<string, unknown> = {};
                          if (assignee !== (f.assignee_user_id ?? '')) body.assignee_user_id = assignee || null;
                          if (due !== toDateInput(f.due_at)) body.due_at = fromDateInput(due);
                          void patch('assign', body);
                        }}>{t('fd.d.saveAssign')}</Button>
                    </div>
                  </div>
                ) : (
                  <p className="small muted">{t('fd.d.assignee')}: {nameOf(f.assignee_user_id)} · {t('fd.d.due')}: {f.due_at ? fmtDate(f.due_at) : '—'}</p>
                )}
                <FormError error={err} />
              </div>
            )}
          </section>

          <section className="section">
            <h3>{t('fd.d.history')}</h3>
            {(f.events ?? []).length === 0 ? <p className="faint">{t('fd.d.history.empty')}</p> : (
              <ol className="timeline">
                {[...(f.events ?? [])].sort((a, b) => b.at.localeCompare(a.at)).map((ev) => (
                  <li key={ev.id}>
                    <div className="tl-main">{eventText(ev, t, tx, fmtDate, nameOf)}</div>
                    {ev.note ? <div className="tl-note">“{ev.note}”</div> : null}
                    <div className="tl-meta faint">
                      {ev.actor === 'system' ? t('ev.system') : ev.actor_name ?? actorLabel(ev.actor, ev.actor_label)} · <time dateTime={ev.at} title={fmtDateTime(ev.at)}>{fmtRelative(ev.at)}</time>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
