import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, asList, qs, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n, fieldErrors } from '../i18n';
import { SEVERITIES, STATUSES, type Asset, type ExceptionRow, type Finding, type Page, type ScopeType } from '../lib/types';
import { fromDateInput, toDateInput } from '../lib/util';
import {
  Button, ConfirmButton, Drawer, Empty, F, FormError, Forbidden, Frame, Loadable, PageHead, Pager, Pill, Tabs, Tag,
  useDocTitle, useToast,
} from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { FindingDrawer, FindingsTable, useMembers } from './findingBits';

type Tab = 'list' | 'exceptions' | 'review';

export function FindingsPage({ tab }: { tab: Tab }) {
  useDocTitle('nav.findings');
  const { t } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const openId = params.get('finding');
  const [tick, setTick] = useState(0);

  const setFinding = (id: string | null) => {
    const n = new URLSearchParams(params);
    if (id) n.set('finding', id); else n.delete('finding');
    setParams(n, { replace: !id });
  };

  const tabs: { value: Tab; label: string }[] = [{ value: 'list', label: t('fd.tab.list') }];
  if (org.can('exception.read')) tabs.push({ value: 'exceptions', label: t('fd.tab.exceptions') }, { value: 'review', label: t('fd.tab.review') });

  return (
    <>
      <PageHead title={t('fd.title')} lede={t('fd.lede')} />
      <Tabs label={t('fd.title')} value={tab} tabs={tabs}
        onChange={(v) => navigate(href(v === 'list' ? 'findings' : `findings/${v}`))} />
      <div role="tabpanel" className="tabpanel">
        {tab === 'list' ? <FindingList onOpen={setFinding} tick={tick} /> : null}
        {tab === 'exceptions' ? (org.can('exception.read') ? <ExceptionsTab /> : <Forbidden />) : null}
        {tab === 'review' ? (org.can('exception.read') ? <ReviewTab onOpen={setFinding} tick={tick} /> : <Forbidden />) : null}
      </div>
      <FindingDrawer findingId={openId} onClose={() => setFinding(null)} onChanged={() => setTick((n) => n + 1)} />
    </>
  );
}

function FindingList({ onOpen, tick }: { onOpen: (id: string) => void; tick: number }) {
  const { t, tx } = useI18n();
  const org = useOrg();
  const members = useMembers();
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const [search, setSearch] = useState(get('q'));
  const setParam = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v); else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  useEffect(() => {
    const h = window.setTimeout(() => { if (search !== get('q')) setParam('q', search); }, 300);
    return () => window.clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const status = get('status') || 'open';
  const sort = get('sort') || 'priority';
  const page = Number(get('page') || 1);
  const q = useQuery<Page<Finding>>(`/orgs/${org.orgId}/findings${qs({
    status, severity: get('severity'), project_id: org.projectId, asset_id: get('asset_id'),
    assignee: get('assignee'), overdue: get('overdue'), needs_review: get('needs_review'), q: get('q'), sort, page, size: 25,
  })}`);
  useEffect(() => { if (tick) q.reload(); }, [tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const filtered = ['severity', 'assignee', 'overdue', 'needs_review', 'q', 'asset_id'].some((k) => get(k)) || status !== 'open';

  const toggle = (k: string, v: string) => (
    <label className="check">
      <input type="checkbox" checked={get(k) === v} onChange={(e) => setParam(k, e.target.checked ? v : '')} />
      <span>{k === 'assignee' ? t('fd.f.mine') : k === 'overdue' ? t('fd.f.overdue') : t('fd.f.review')}</span>
    </label>
  );

  return (
    <>
      <div className="toolbar">
        <div className="search">
          <label className="sr-only" htmlFor="fd-q">{t('common.search')}</label>
          <input id="fd-q" className="input input-sm" type="search" placeholder={t('fd.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <select className="select select-sm" aria-label={t('fd.f.status')} value={status} onChange={(e) => setParam('status', e.target.value === 'open' ? '' : e.target.value)}>
          <option value="open">{t('status.open')}</option>
          <option value="closed">{t('status.closed')}</option>
          {STATUSES.map((s) => <option key={s} value={s}>{tx('status', s)}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('fd.f.severity')} value={get('severity')} onChange={(e) => setParam('severity', e.target.value)}>
          <option value="">{t('fd.f.severity')}: {t('common.all')}</option>
          {SEVERITIES.map((s) => <option key={s} value={s}>{tx('sev', s)}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('fd.f.sort')} value={sort} onChange={(e) => setParam('sort', e.target.value === 'priority' ? '' : e.target.value)}>
          {(['priority', 'due', 'severity', 'last_seen'] as const).map((s) => <option key={s} value={s}>{t('fd.f.sort')}: {t(`fd.sort.${s}`)}</option>)}
        </select>
        {toggle('assignee', 'me')}
        {toggle('overdue', '1')}
        {toggle('needs_review', '1')}
        {get('asset_id') ? <Button size="sm" variant="secondary" icon="x" onClick={() => setParam('asset_id', '')}>{t('fd.col.asset')}: {q.data?.items[0]?.asset?.name ?? get('asset_id')}</Button> : null}
        {filtered ? <Button variant="ghost" size="sm" onClick={() => {
          setSearch('');
          const n = new URLSearchParams(); if (org.projectId) n.set('project', org.projectId); setParams(n, { replace: true });
        }}>{t('common.clear')}</Button> : null}
      </div>
      <Frame flush>
        <Loadable q={q} rows={10}>
          {(d) => d.items.length === 0
            ? <Empty icon="findings" title={t('fd.empty.title')} body={t('fd.empty.body')} />
            : (
              <>
                <FindingsTable items={d.items} onOpen={onOpen} members={members} />
                <Pager page={d.page} size={d.size} total={d.total} onPage={(p) => setParam('page', String(p))} />
              </>
            )}
        </Loadable>
      </Frame>
    </>
  );
}

function ReviewTab({ onOpen, tick }: { onOpen: (id: string) => void; tick: number }) {
  const { t } = useI18n();
  const org = useOrg();
  const members = useMembers();
  const q = useQuery<Finding[] | Page<Finding>>(`/orgs/${org.orgId}/exceptions/review-queue${qs({ project_id: org.projectId })}`);
  useEffect(() => { if (tick) q.reload(); }, [tick]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Frame title={t('ex.review.title')} sub={t('ex.review.lede')} flush>
      <Loadable q={q} rows={6}>
        {(d) => {
          const items = asList(d);
          return items.length === 0 ? <Empty icon="check" title={t('ex.review.empty')} /> : <FindingsTable items={items} onOpen={onOpen} members={members} />;
        }}
      </Loadable>
    </Frame>
  );
}

// ---------- Exceptions ----------

const EX_TONE = { ACTIVE: 'ok', EXPIRED: 'wait', REVOKED: 'neutral' } as const;

function ExceptionsTab() {
  const { t, tx, fmtDate, errorText } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const members = useMembers();
  const [params, setParams] = useSearchParams();
  const [status, setStatus] = useState('ACTIVE');
  const q = useQuery<ExceptionRow[] | Page<ExceptionRow>>(`/orgs/${org.orgId}/exceptions${qs({ status })}`);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<ExceptionRow | null>(null);
  const creating = params.get('new') === '1';
  const canManage = org.can('exception.manage');
  const closeCreate = () => {
    const n = new URLSearchParams(params);
    ['new', 'asset', 'scope', 'value'].forEach((k) => n.delete(k));
    setParams(n, { replace: true });
  };

  const revoke = async (id: string) => {
    setBusy(id);
    try {
      await api(`/orgs/${org.orgId}/exceptions/${id}/revoke`, { method: 'POST' });
      toast(t('ex.revoked'));
      q.reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  const approverName = (x: ExceptionRow) => x.approver_name ?? members.find((m) => m.user_id === x.approver_user_id)?.name ?? x.approver_user_id;

  return (
    <>
      <div className="toolbar">
        <p className="muted grow">{t('ex.lede')}</p>
        <select className="select select-sm" aria-label={t('common.status')} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t('common.status')}: {t('common.all')}</option>
          {(['ACTIVE', 'EXPIRED', 'REVOKED'] as const).map((s) => <option key={s} value={s}>{tx('ex.st', s)}</option>)}
        </select>
        {canManage ? <Button variant="primary" icon="plus" onClick={() => { const n = new URLSearchParams(params); n.set('new', '1'); setParams(n); }}>{t('ex.add')}</Button> : null}
      </div>
      <Frame flush>
        <Loadable q={q} rows={6}>
          {(d) => {
            const items = asList(d);
            if (!items.length) return <Empty icon="shield" title={t('ex.empty.title')} body={t('ex.empty.body')} />;
            return (
              <div className="table-wrap">
                <table className="table ledger stack-sm-table">
                  <thead><tr>
                    <th scope="col">{t('ex.col.asset')}</th>
                    <th scope="col">{t('ex.col.scope')}</th>
                    <th scope="col" className="hide-sm">{t('ex.col.reason')}</th>
                    <th scope="col" className="hide-sm">{t('ex.col.approver')}</th>
                    <th scope="col">{t('ex.col.expires')}</th>
                    <th scope="col">{t('common.status')}</th>
                    {canManage ? <th scope="col"><span className="sr-only">{t('common.actions')}</span></th> : null}
                  </tr></thead>
                  <tbody>
                    {items.map((x) => (
                      <tr key={x.id}>
                        <td data-label={t('ex.col.asset')}>{x.asset_name ?? x.asset_id}</td>
                        <td data-label={t('ex.col.scope')}><Tag>{tx('ex.scope', x.scope_type)}</Tag> <span className="mono break">{x.scope_value}</span></td>
                        <td data-label={t('ex.col.reason')} className="hide-sm">{x.reason}</td>
                        <td data-label={t('ex.col.approver')} className="hide-sm">{approverName(x)}</td>
                        <td data-label={t('ex.col.expires')}>{fmtDate(x.expires_at)}</td>
                        <td data-label={t('common.status')}><Pill tone={EX_TONE[x.status] ?? 'neutral'}>{tx('ex.st', x.status)}</Pill></td>
                        {canManage ? (
                          <td className="r">{x.status === 'ACTIVE' ? (
                            <div className="btn-row btn-row-end">
                              <Button size="sm" variant="ghost" onClick={() => setEditing(x)}>{t('ex.edit')}</Button>
                              <ConfirmButton onConfirm={() => revoke(x.id)} busy={busy === x.id}>{t('ex.revoke')}</ConfirmButton>
                            </div>
                          ) : null}</td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }}
        </Loadable>
      </Frame>
      {canManage ? <ExceptionDrawer open={creating} onClose={closeCreate} onCreated={() => { closeCreate(); q.reload(); }} /> : null}
      {canManage ? <ExceptionEditDrawer row={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); q.reload(); }} /> : null}
    </>
  );
}

function ExceptionDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const { t, tx } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const members = useMembers();
  const [params] = useSearchParams();
  const assetsQ = useQuery<Page<Asset>>(open ? `/orgs/${org.orgId}/assets${qs({ project_id: org.projectId, size: 100 })}` : null);
  const maxDate = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  const minDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const [f, setF] = useState({ asset_id: '', scope_type: 'PATH_PREFIX' as ScopeType, scope_value: '', reason: '', approver_user_id: '', expires: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    const scope = params.get('scope');
    setF({
      asset_id: params.get('asset') ?? '',
      scope_type: scope === 'FINDING' || scope === 'RULE' || scope === 'PATH_PREFIX' ? scope : 'PATH_PREFIX',
      scope_value: params.get('value') ?? '',
      reason: '',
      approver_user_id: org.userId,
      expires: toDateInput(new Date(Date.now() + 90 * 86400000).toISOString()),
    });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const fe = fieldErrors(err);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/exceptions`, { body: {
        asset_id: f.asset_id, scope_type: f.scope_type, scope_value: f.scope_value.trim(), reason: f.reason.trim(),
        approver_user_id: f.approver_user_id, expires_at: fromDateInput(f.expires),
      } });
      toast(t('ex.created'));
      onCreated();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  const assets = assetsQ.data?.items ?? [];
  const valid = f.asset_id && f.scope_value.trim() && f.reason.trim().length >= 10 && f.approver_user_id && f.expires;

  return (
    <Drawer open={open} onClose={onClose} title={t('ex.add')} sub={t('ex.lede')}
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" type="submit" form="ex-form" busy={busy} disabled={!valid}>{t('common.create')}</Button></>}>
      <form id="ex-form" className="stack" onSubmit={submit}>
        <F label={t('ex.f.asset')} error={fe.asset_id}>{(id) => (
          <select id={id} className="select" required value={f.asset_id} onChange={(e) => setF({ ...f, asset_id: e.target.value })} data-autofocus>
            <option value="">—</option>
            {assets.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.identifier}</option>)}
            {f.asset_id && !assets.some((a) => a.id === f.asset_id) ? <option value={f.asset_id}>{f.asset_id}</option> : null}
          </select>
        )}</F>
        <div className="form-grid">
          <F label={t('ex.f.scopeType')} error={fe.scope_type}>{(id) => (
            <select id={id} className="select" value={f.scope_type} onChange={(e) => setF({ ...f, scope_type: e.target.value as ScopeType })}>
              {(['PATH_PREFIX', 'RULE', 'FINDING'] as const).map((s) => <option key={s} value={s}>{tx('ex.scope', s)}</option>)}
            </select>
          )}</F>
          <F label={t('ex.f.scopeValue')} help={t(`ex.f.scopeValue.help.${f.scope_type}`)} error={fe.scope_value}>{(id) => (
            <input id={id} className="input mono" required value={f.scope_value} onChange={(e) => setF({ ...f, scope_value: e.target.value })} />
          )}</F>
        </div>
        <F label={t('ex.f.reason')} error={fe.reason}>{(id) => <textarea id={id} className="textarea" rows={3} minLength={10} required value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />}</F>
        <div className="form-grid">
          <F label={t('ex.f.approver')} error={fe.approver_user_id}>{(id) => (
            <select id={id} className="select" required value={f.approver_user_id} onChange={(e) => setF({ ...f, approver_user_id: e.target.value })}>
              {members.length ? members.filter((m) => m.role === 'OWNER' || m.role === 'ADMIN').map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)
                : <option value={org.userId}>{t('common.me')}</option>}
            </select>
          )}</F>
          <F label={t('ex.f.expires')} error={fe.expires_at}>{(id) => <input id={id} type="date" className="input" min={minDate} max={maxDate} required value={f.expires} onChange={(e) => setF({ ...f, expires: e.target.value })} />}</F>
        </div>
        <FormError error={err} />
      </form>
    </Drawer>
  );
}

/** PATCH /exceptions/:id — reason and expiry only (ACTIVE exceptions). */
function ExceptionEditDrawer({ row, onClose, onSaved }: { row: ExceptionRow | null; onClose: () => void; onSaved: () => void }) {
  const { t, tx } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [expires, setExpires] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const maxDate = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  const minDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  useEffect(() => {
    setErr(null);
    setReason(row?.reason ?? '');
    setExpires(row ? toDateInput(row.expires_at) : '');
  }, [row?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!row) return <Drawer open={false} onClose={onClose} title="">{null}</Drawer>;
  const fe = fieldErrors(err);
  const body: Record<string, string> = {};
  if (reason.trim() !== row.reason) body.reason = reason.trim();
  if (expires && expires !== toDateInput(row.expires_at)) body.expires_at = fromDateInput(expires) ?? '';
  const valid = reason.trim().length >= 10 && !!expires && Object.keys(body).length > 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/exceptions/${row.id}`, { method: 'PATCH', body });
      toast(t('ex.saved'));
      onSaved();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  return (
    <Drawer open onClose={onClose} title={t('ex.edit.title')} sub={t('ex.edit.sub')}
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" type="submit" form="ex-edit-form" busy={busy} disabled={!valid}>{t('common.save')}</Button></>}>
      <form id="ex-edit-form" className="stack" onSubmit={submit}>
        <dl className="facts">
          <dt>{t('ex.f.asset')}</dt><dd>{row.asset_name ?? row.asset_id}</dd>
          <dt>{t('ex.f.scopeType')}</dt><dd>{tx('ex.scope', row.scope_type)} · <span className="mono break">{row.scope_value}</span></dd>
        </dl>
        <F label={t('ex.f.reason')} error={fe.reason}>{(id) => <textarea id={id} className="textarea" rows={4} minLength={10} maxLength={2000} required value={reason} onChange={(e) => setReason(e.target.value)} data-autofocus />}</F>
        <F label={t('ex.f.expires')} error={fe.expires_at}>{(id) => <input id={id} className="input" type="date" min={minDate} max={maxDate} required value={expires} onChange={(e) => setExpires(e.target.value)} />}</F>
        <FormError error={err} />
      </form>
    </Drawer>
  );
}
