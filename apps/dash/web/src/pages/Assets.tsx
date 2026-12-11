import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError, asList, qs, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n, fieldErrors } from '../i18n';
import {
  ENVIRONMENTS, EXPOSURES,
  type Action, type Asset, type AssetDetail, type AssetGroup, type Page,
} from '../lib/types';
import { critLevels, importCounts, tagList } from '../lib/util';
import {
  Button, ConfirmButton, Drawer, Empty, F, FormError, Frame, Loadable, Notice, PageHead, Pager, Pill,
  SevCells, SevChip, Tag, useDocTitle, useToast,
} from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { StatusPill } from './findingBits';
import { RunAssessmentButton } from './Scans'; // orchestrator
import { ALL_ASSET_TYPES, AskVerifyButton, canAskVerify, EndpointsPanel, OwnershipPanel, ScopeDecision, ScopePill, VerificationPill, type OwnershipAssetInfo } from './Ownership';
import { PosturePanel } from './Intel'; // intel agent (S4)

export function useCritText() {
  const org = useOrg();
  const { tx } = useI18n();
  return (key: string) => org.critLabel(key) || tx('crit', key);
}

// ---------- Create / edit drawer ----------

interface AssetFormState {
  project_id: string; name: string; type: string; identifier: string; environment: string;
  owner: string; criticality: string; exposure: string; tags: string; group_id: string;
}

function emptyForm(projectId: string): AssetFormState {
  return { project_id: projectId, name: '', type: 'WEB', identifier: '', environment: 'production', owner: '', criticality: 'MEDIUM', exposure: 'INTERNET', tags: '', group_id: '' };
}

export function AssetDrawer({ open, asset, onClose, onSaved }:
  { open: boolean; asset: Asset | null; onClose: () => void; onSaved: (a: Asset) => void }) {
  const { t, tx } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const critText = useCritText();
  const { lang } = useI18n();
  const [ask, setAsk] = useState(false);
  const groupsQ = useQuery<AssetGroup[] | { items: AssetGroup[] }>(open ? `/orgs/${org.orgId}/projects/groups` : null);
  const [f, setF] = useState<AssetFormState>(emptyForm(org.projectId || org.projects[0]?.id || ''));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  useEffect(() => {
    if (!open) return;
    setErr(null); setAsk(false);
    setF(asset ? {
      project_id: asset.project_id, name: asset.name, type: asset.type, identifier: asset.identifier, environment: asset.environment,
      owner: asset.owner ?? '', criticality: asset.criticality, exposure: asset.exposure, tags: tagList(asset.tags).join(', '), group_id: asset.group_id ?? '',
    } : emptyForm(org.projectId || org.projects[0]?.id || ''));
  }, [open, asset, org.projectId, org.projects]);

  const set = (k: keyof AssetFormState) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));
  const fe = fieldErrors(err);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    const body = {
      ...(asset ? {} : { project_id: f.project_id }),
      name: f.name.trim(), type: f.type, identifier: f.identifier.trim(), environment: f.environment,
      owner: f.owner.trim() || null, criticality: f.criticality, exposure: f.exposure,
      tags: f.tags.split(',').map((s) => s.trim()).filter(Boolean), group_id: f.group_id || null,
    };
    try {
      const saved = asset
        ? await api<Asset>(`/orgs/${org.orgId}/assets/${asset.id}`, { method: 'PATCH', body })
        : await api<Asset>(`/orgs/${org.orgId}/assets`, { body });
      if (ask && !asset && canAskVerify(f.type)) await api(`/orgs/${org.orgId}/ownership/manual-requests`, { body: { asset_id: saved.id } }).catch(() => toast(lang === 'en' ? 'Saved, but the verification request was not sent' : 'Đã lưu nhưng chưa gửi được yêu cầu xác minh', 'bad'));
      toast(asset ? t('as.updated') : t('as.created'));
      onSaved(saved);
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  return (
    <Drawer open={open} onClose={onClose} title={asset ? t('as.form.edit') : t('as.form.create')}
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" type="submit" form="asset-form" busy={busy}>{t('common.save')}</Button></>}>
      <form id="asset-form" className="stack" onSubmit={submit}>
        {!asset ? (
          <F label={t('as.f.project')} error={fe.project_id}>{(id) => (
            <select id={id} className="select" required value={f.project_id} onChange={set('project_id')}>
              {org.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}</F>
        ) : null}
        <F label={t('as.f.name')} error={fe.name}>{(id) => <input id={id} className="input" required value={f.name} onChange={set('name')} data-autofocus />}</F>
        <div className="form-grid">
          <F label={t('as.f.type')} error={fe.type}>{(id) => (
            <select id={id} className="select" value={f.type} onChange={set('type')}>{ALL_ASSET_TYPES.map((x) => <option key={x} value={x}>{tx('atype', x)}</option>)}</select>
          )}</F>
          <F label={t('as.f.environment')} error={fe.environment}>{(id) => (
            <select id={id} className="select" value={f.environment} onChange={set('environment')}>{ENVIRONMENTS.map((x) => <option key={x} value={x}>{tx('env', x)}</option>)}</select>
          )}</F>
        </div>
        <F label={t('as.f.identifier')} help={t('as.f.identifier.help')} error={fe.identifier}>{(id) => <input id={id} className="input mono" required value={f.identifier} onChange={set('identifier')} />}</F>
        <div className="form-grid">
          <F label={t('as.f.criticality')} error={fe.criticality}>{(id) => (
            <select id={id} className="select" value={f.criticality} onChange={set('criticality')}>
              {critLevels(org.me.org.settings).map((l) => <option key={l.key} value={l.key}>{critText(l.key)}</option>)}
            </select>
          )}</F>
          <F label={t('as.f.exposure')} error={fe.exposure}>{(id) => (
            <select id={id} className="select" value={f.exposure} onChange={set('exposure')}>{EXPOSURES.map((x) => <option key={x} value={x}>{tx('exp', x)}</option>)}</select>
          )}</F>
        </div>
        <F label={t('as.f.owner')} optional error={fe.owner}>{(id) => <input id={id} className="input" value={f.owner} onChange={set('owner')} />}</F>
        <F label={t('as.f.group')} optional error={fe.group_id}>{(id) => (
          <select id={id} className="select" value={f.group_id} onChange={set('group_id')}>
            <option value="">{t('common.none')}</option>
            {asList(groupsQ.data).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        )}</F>
        <F label={t('as.f.tags')} help={t('as.f.tags.help')} optional error={fe.tags}>{(id) => <input id={id} className="input" value={f.tags} onChange={set('tags')} />}</F>
        {!asset && org.can('ownership.manage' as Action) && canAskVerify(f.type) ? (
          <label className="row-between" style={{ justifyContent: 'flex-start', alignItems: 'flex-start', gap: 8 }}>
            <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} />
            <span>{lang === 'en' ? 'Ask NoosPire to verify it. A NoosPire admin reviews the request; scanning starts only after approval.' : 'Nhờ NoosPire xác minh. Admin NoosPire sẽ đánh giá; chỉ quét được sau khi duyệt.'}</span>
          </label>
        ) : null}
        <FormError error={err} />
      </form>
    </Drawer>
  );
}

// ---------- CSV import ----------

const CSV_HEADER = 'project_key,name,type,identifier,environment,owner,criticality,exposure,tags';

function CsvDrawer({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const org = useOrg();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [res, setRes] = useState<{ created: number; updated: number; errors: { row: number; message: string }[] } | null>(null);
  useEffect(() => { if (open) { setRes(null); setErr(null); } }, [open]);

  const template = `data:text/csv;charset=utf-8,${encodeURIComponent(CSV_HEADER + '\n' + `${org.projects[0]?.key ?? 'default'},Website chính,WEB,https://example.org,production,Nhóm web,HIGH,INTERNET,public;web\n`)}`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null); setRes(null);
    try {
      const r = await api<{ created: number; updated: number; errors: { row: number; message: string }[] }>(
        `/orgs/${org.orgId}/assets/import`, { raw: text, contentType: 'text/csv' });
      setRes(r);
      onDone();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  return (
    <Drawer open={open} onClose={onClose} title={t('as.csv.title')} wide
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.close')}</Button><Button variant="primary" type="submit" form="csv-form" busy={busy} disabled={!text.trim()} icon="upload">{t('as.csv.submit')}</Button></>}>
      <form id="csv-form" className="stack" onSubmit={submit}>
        <p className="muted">{t('as.csv.help')}</p>
        <pre className="code">{CSV_HEADER}</pre>
        <a href={template} download="noospire-assets.csv">{t('as.csv.template')}</a>
        <F label={t('as.csv.file')}>{(id) => (
          <input id={id} type="file" accept=".csv,text/csv" className="input-file" onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            if (file.size > 1024 * 1024) { setErr(new ApiError(413, 'too_large', 'too large')); return; }
            setText(await file.text());
          }} />
        )}</F>
        <F label={t('as.csv.paste')}>{(id) => <textarea id={id} className="textarea mono" rows={8} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />}</F>
        <FormError error={err} />
        {res ? (
          <div className="stack-sm" aria-live="polite">
            <p><strong>{t('as.csv.result', { created: res.created, updated: res.updated, errors: res.errors.length })}</strong></p>
            {res.errors.length ? (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th scope="col">{t('as.csv.row')}</th><th scope="col">{t('as.csv.message')}</th></tr></thead>
                  <tbody>{res.errors.map((er, i) => <tr key={i}><td className="num">{er.row}</td><td>{er.message}</td></tr>)}</tbody>
                </table>
              </div>
            ) : null}
          </div>
        ) : null}
      </form>
    </Drawer>
  );
}

// ---------- List ----------

export function AssetsPage() {
  useDocTitle('nav.assets');
  const { t, tx } = useI18n();
  const org = useOrg();
  const navigate = useNavigate();
  const href = useOrgHref();
  const critText = useCritText();
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const page = Number(get('page') || 1);
  const [search, setSearch] = useState(get('q'));
  const [drawer, setDrawer] = useState<'create' | 'csv' | null>(null);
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

  const q = useQuery<Page<Asset>>(`/orgs/${org.orgId}/assets${qs({
    q: get('q'), project_id: org.projectId, type: get('type'), environment: get('environment'),
    criticality: get('criticality'), exposure: get('exposure'), scope_status: get('scope_status'), verification_status: get('verification_status'), page, size: 25,
  })}`);
  const reqQ = useQuery<{ items: { asset_id: string; status: string }[] }>(`/orgs/${org.orgId}/ownership/manual-requests`);
  const pendingVerify = new Set((reqQ.data?.items ?? []).filter((x) => x.status === 'PENDING').map((x) => x.asset_id));
  const canVerify = org.can('ownership.manage' as Action) && !org.readOnly;
  const filtered = ['q', 'type', 'environment', 'criticality', 'exposure', 'scope_status', 'verification_status'].some((k) => get(k));
  const canWrite = org.can('asset.write');

  return (
    <>
      <PageHead title={t('as.title')} lede={t('as.lede')} actions={canWrite ? (
        <>
          <Link className="btn btn-ghost" to={href('assets/scope')}>{t('scope.link')}</Link>
          <Button icon="upload" onClick={() => setDrawer('csv')}>{t('as.import')}</Button>
          <Button icon="plus" onClick={() => setDrawer('create')}>{t('as.add')}</Button>
          <Link className="btn btn-primary" to={href('onboarding')}>{t('onb.cta.button')}</Link>
        </>
      ) : null} />
      <div className="toolbar">
        <div className="search">
          <label className="sr-only" htmlFor="as-q">{t('common.search')}</label>
          <input id="as-q" className="input input-sm" type="search" placeholder={t('as.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <select className="select select-sm" aria-label={t('as.col.type')} value={get('type')} onChange={(e) => setParam('type', e.target.value)}>
          <option value="">{t('as.col.type')}: {t('common.all')}</option>
          {ALL_ASSET_TYPES.map((x) => <option key={x} value={x}>{tx('atype', x)}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('as.col.env')} value={get('environment')} onChange={(e) => setParam('environment', e.target.value)}>
          <option value="">{t('as.col.env')}: {t('common.all')}</option>
          {ENVIRONMENTS.map((x) => <option key={x} value={x}>{tx('env', x)}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('as.col.crit')} value={get('criticality')} onChange={(e) => setParam('criticality', e.target.value)}>
          <option value="">{t('as.col.crit')}: {t('common.all')}</option>
          {critLevels(org.me.org.settings).map((l) => <option key={l.key} value={l.key}>{critText(l.key)}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('as.col.exposure')} value={get('exposure')} onChange={(e) => setParam('exposure', e.target.value)}>
          <option value="">{t('as.col.exposure')}: {t('common.all')}</option>
          {EXPOSURES.map((x) => <option key={x} value={x}>{tx('exp', x)}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('own.status')} value={get('verification_status')} onChange={(e) => setParam('verification_status', e.target.value)}>
          <option value="">{t('own.status')}: {t('common.all')}</option>
          {['VERIFIED', 'INHERITED', 'PENDING', 'FAILED', 'UNVERIFIED'].map((x) => <option key={x} value={x}>{tx('own.st', x)}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('scope.title')} value={get('scope_status')} onChange={(e) => setParam('scope_status', e.target.value)}>
          <option value="">{t('scope.title')}: {t('common.all')}</option>
          {['IN_SCOPE', 'PENDING_APPROVAL', 'OUT_OF_SCOPE'].map((x) => <option key={x} value={x}>{tx('scope.st', x)}</option>)}
        </select>
        {filtered ? <Button variant="ghost" size="sm" onClick={() => { setSearch(''); const n = new URLSearchParams(); if (org.projectId) n.set('project', org.projectId); setParams(n); }}>{t('common.clear')}</Button> : null}
      </div>
      <Frame flush>
        <Loadable q={q} rows={8}>
          {(d) => d.items.length === 0 ? (
            filtered ? <Empty icon="search" title={t('as.empty.filtered')} /> : (
              <Empty icon="assets" title={t('as.empty.title')} body={t('as.empty.body')}
                action={canWrite ? <Button variant="primary" icon="plus" onClick={() => setDrawer('create')}>{t('as.add')}</Button> : null} />
            )
          ) : (
            <>
              <div className="table-wrap">
                <table className="table ledger stack-sm-table">
                  <thead><tr>
                    <th scope="col">{t('as.col.name')}</th>
                    <th scope="col">{t('as.col.type')}</th>
                    <th scope="col" className="hide-sm">{t('as.col.env')}</th>
                    <th scope="col">{t('as.col.crit')}</th>
                    <th scope="col" className="hide-sm">{t('as.col.exposure')}</th>
                    <th scope="col">{t('as.col.open')}</th>
                  </tr></thead>
                  <tbody>
                    {d.items.map((a) => (
                      <tr key={a.id} className="clickable" onClick={() => navigate(href(`assets/${a.id}`))}>
                        <td data-label={t('as.col.name')}>
                          <Link to={href(`assets/${a.id}`)} className="row-title plain" onClick={(e) => e.stopPropagation()}>{a.name}</Link>
                          <div className="row-sub mono ellipsis">{a.identifier}</div>
                          {(() => {
                            const o = a as typeof a & { verification_status?: string; scope_status?: string };
                            return o.verification_status && o.verification_status !== 'UNVERIFIED' || (o.scope_status && o.scope_status !== 'IN_SCOPE') ? (
                              <div className="row-gap small">
                                {o.verification_status && o.verification_status !== 'UNVERIFIED' ? <VerificationPill status={o.verification_status} /> : null}
                                {o.scope_status && o.scope_status !== 'IN_SCOPE' ? <ScopePill status={o.scope_status} /> : null}
                              </div>
                            ) : null;
                          })()}
                          {canVerify && canAskVerify(a.type, (a as typeof a & { verification_status?: string }).verification_status)
                            ? <div style={{ marginTop: 6 }}><AskVerifyButton assetId={a.id} pending={pendingVerify.has(a.id)} onSent={reqQ.reload} /></div> : null}
                        </td>
                        <td data-label={t('as.col.type')}>{tx('atype', a.type)}</td>
                        <td data-label={t('as.col.env')} className="hide-sm">{tx('env', a.environment)}</td>
                        <td data-label={t('as.col.crit')}>{critText(a.criticality)}</td>
                        <td data-label={t('as.col.exposure')} className="hide-sm">{tx('exp', a.exposure)}</td>
                        <td data-label={t('as.col.open')}><SevCells counts={a.open_counts} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager page={d.page} size={d.size} total={d.total} onPage={(p) => setParam('page', String(p))} />
            </>
          )}
        </Loadable>
      </Frame>
      <AssetDrawer open={drawer === 'create'} asset={null} onClose={() => setDrawer(null)}
        onSaved={(a) => { setDrawer(null); q.reload(); if (a?.id) navigate(href(`assets/${a.id}`)); }} />
      <CsvDrawer open={drawer === 'csv'} onClose={() => setDrawer(null)} onDone={q.reload} />
    </>
  );
}

// ---------- Detail ----------

export function AssetDetailPage() {
  useDocTitle('nav.assets');
  const { assetId = '' } = useParams();
  const { t, tx, fmtRelative, fmtDate, fmtDateTime, errorText } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const navigate = useNavigate();
  const toast = useToast();
  const critText = useCritText();
  const q = useQuery<AssetDetail>(`/orgs/${org.orgId}/assets/${assetId}`);
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);

  const archive = async () => {
    setBusy(true);
    try {
      await api(`/orgs/${org.orgId}/assets/${assetId}/archive`, { method: 'POST' });
      toast(t('as.archived'));
      navigate(href('assets'));
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };

  return (
    <>
      <p className="crumb"><Link to={href('assets')}>← {t('as.title')}</Link></p>
      <Loadable q={q} rows={8}>
        {(a) => {
          const findings = a.open_findings ?? [];
          const imports = a.imports ?? [];
          const exceptions = a.exceptions ?? [];
          const counts = findings.reduce<Record<string, number>>((m, f) => { m[f.severity] = (m[f.severity] ?? 0) + 1; return m; }, {});
          return (
            <>
              <PageHead
                title={a.name}
                lede={a.identifier}
                actions={<>
                  <RunAssessmentButton asset={a as unknown as { id: string; verification_status?: string; scope_status?: string }} />
                  {org.can('asset.write') ? (
                  <>
                    <ConfirmButton icon="x" onConfirm={archive} busy={busy}>{t('as.archive')}</ConfirmButton>
                    <Button icon="settings" onClick={() => setEdit(true)}>{t('common.edit')}</Button>
                  </>
                ) : null}</>}
              />
              <div className="stack-lg">
                <div className="strip strip-grid">
                  <div className="strip-item"><span className="strip-label">{t('as.f.project')}</span><span>{a.project_name ?? org.projectName(a.project_id)}</span></div>
                  <div className="strip-item"><span className="strip-label">{t('as.f.type')}</span><span>{tx('atype', a.type)}</span></div>
                  <div className="strip-item"><span className="strip-label">{t('as.f.environment')}</span><span>{tx('env', a.environment)}</span></div>
                  <div className="strip-item"><span className="strip-label">{t('as.f.criticality')}</span><span>{critText(a.criticality)}</span></div>
                  <div className="strip-item"><span className="strip-label">{t('as.f.exposure')}</span><span>{tx('exp', a.exposure)}</span></div>
                  <div className="strip-item"><span className="strip-label">{t('as.f.owner')}</span><span>{a.owner || '—'}</span></div>
                  <div className="strip-item"><span className="strip-label">{t('own.title')}</span><span><VerificationPill status={(a as OwnershipAssetInfo).verification_status} /></span></div>
                  <div className="strip-item"><span className="strip-label">{t('scope.title')}</span><span><ScopePill status={(a as OwnershipAssetInfo).scope_status} /></span></div>
                </div>
                {tagList(a.tags).length ? <div className="tags">{tagList(a.tags).map((x) => <Tag key={x}>{x}</Tag>)}</div> : null}

                <ScopeDecision asset={a as unknown as OwnershipAssetInfo} deadDns={tagList(a.tags).includes('dead-dns')} onDecided={q.reload} />
                <OwnershipPanel asset={a as unknown as OwnershipAssetInfo} onChanged={q.reload} />
                {a.type === 'DOMAIN' && (a as { children?: Record<string, number> }).children?.PENDING_APPROVAL ? (
                  <Notice tone="warn" icon="info">
                    {t('scope.lede')} <Link to={href('assets/scope')}>{t('scope.link')} ({(a as { children?: Record<string, number> }).children!.PENDING_APPROVAL})</Link>
                  </Notice>
                ) : null}
                {a.type === 'API' ? <EndpointsPanel assetId={a.id} /> : null}
                <PosturePanel assetId={a.id} />

                <Frame title={t('as.detail.findings')} flush sub={<SevCells counts={a.open_counts ?? counts} />}
                  actions={<Link className="btn btn-ghost btn-sm" to={href('findings', { asset_id: a.id })}>{t('as.detail.viewAll')}</Link>}>
                  {findings.length === 0 ? <Empty icon="check" title={t('as.detail.findings.empty')} /> : (
                    <ul className="list">
                      {findings.map((f) => (
                        <li key={f.id}>
                          <Link className="list-row plain" to={href('findings', { finding: f.id, asset_id: a.id })}>
                            <SevChip sev={f.severity} />
                            <div className="grow min0">
                              <div className="row-title ellipsis">{f.title}</div>
                              <div className="row-sub mono ellipsis">{f.location || f.rule_id || ''}</div>
                            </div>
                            <StatusPill status={f.status} />
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                </Frame>

                <div className="grid-1-1">
                  <Frame title={t('as.detail.imports')} flush>
                    {imports.length === 0 ? <Empty icon="clock" title={t('fresh.never')} body={t('as.detail.imports.empty')} /> : (
                      <ul className="list">
                        {imports.map((r) => {
                          const c = importCounts(r);
                          return (
                            <li key={r.id ?? r.import_id} className="list-row">
                              <Pill tone={r.status === 'SUCCEEDED' ? 'ok' : r.status === 'FAILED' ? 'bad' : 'run'}>{tx('imp.st', r.status)}</Pill>
                              <div className="grow min0">
                                <div className="row-title">{r.source_name ?? r.format}</div>
                                <div className="row-sub">{t('up.result.counts', { ...c })}</div>
                              </div>
                              <time className="faint small" dateTime={r.received_at} title={fmtDateTime(r.received_at)}>{fmtRelative(r.received_at)}</time>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </Frame>
                  <Frame title={t('as.detail.exceptions')} flush>
                    {exceptions.length === 0 ? <Empty icon="shield" title={t('as.detail.exceptions.empty')} /> : (
                      <ul className="list">
                        {exceptions.map((x) => (
                          <li key={x.id} className="list-row">
                            <Tag>{tx('ex.scope', x.scope_type)}</Tag>
                            <div className="grow min0">
                              <div className="row-title mono ellipsis">{x.scope_value}</div>
                              <div className="row-sub ellipsis">{x.reason}</div>
                            </div>
                            <span className="faint small">{t('ex.col.expires')}: {fmtDate(x.expires_at)}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Frame>
                </div>
              </div>
              <AssetDrawer open={edit} asset={a} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); q.reload(); }} />
            </>
          );
        }}
      </Loadable>
    </>
  );
}
