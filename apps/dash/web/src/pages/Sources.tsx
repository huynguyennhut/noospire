import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError, asList, newIdempotencyKey, qs, useQuery, type Query } from '../lib/api';
import { Link } from 'react-router-dom';
import { useOrg } from '../lib/session';
import { useI18n, fieldErrors } from '../i18n';
import { SEVERITIES, type Asset, type ImportResult, type ImportRow, type Page, type Source, type SourceHealth } from '../lib/types';
import { actorLabel, fromDateInput, importCounts } from '../lib/util';
import {
  Button, ConfirmButton, CopyButton, Drawer, Empty, F, FormError, Forbidden, Frame, Loadable, Notice, PageHead, Pager,
  Pill, SecretOnce, Segmented, Switch, Tabs, Tag, useDocTitle, useToast, type Tone,
} from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { useMembers } from './findingBits';

type Tab = 'sources' | 'imports' | 'upload' | 'manual' | 'api';
const HEALTH_TONE: Record<SourceHealth, Tone> = { NEVER: 'neutral', OK: 'ok', LATE: 'wait', ERROR: 'bad' };

export function SourcesPage() {
  useDocTitle('nav.sources');
  const { t } = useI18n();
  const org = useOrg();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'sources';
  const setTab = (v: Tab) => { const n = new URLSearchParams(params); if (v === 'sources') n.delete('tab'); else n.set('tab', v); n.delete('page'); setParams(n); };
  const allowed = org.can('source.read');
  const [showArchived, setShowArchived] = useState(false);
  const sourcesQ = useQuery<Source[] | { items: Source[] }>(allowed ? `/orgs/${org.orgId}/sources${showArchived ? '?archived=1' : ''}` : null);
  const allSources = asList(sourcesQ.data);
  // Archived sources take no data: never offer them as an upload/manual target.
  const sources = allSources.filter((s) => !s.archived_at);
  const [creating, setCreating] = useState(false);

  const tabs: { value: Tab; label: string }[] = [
    { value: 'sources', label: t('src.tab.sources') },
    { value: 'imports', label: t('src.tab.imports') },
  ];
  if (org.can('ingest.write')) tabs.push({ value: 'upload', label: t('src.tab.upload') });
  if (org.can('finding.write')) tabs.push({ value: 'manual', label: t('src.tab.manual') });
  tabs.push({ value: 'api', label: t('src.tab.api') });

  return (
    <>
      <PageHead title={t('src.title')} lede={t('src.lede')}
        actions={org.can('source.manage') ? <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>{t('src.add')}</Button> : null} />
      {!allowed ? <Forbidden /> : <>
      <Tabs label={t('src.title')} value={tab} tabs={tabs} onChange={setTab} />
      <div role="tabpanel" className="tabpanel">
        {tab === 'sources' ? (
          <>
            {org.can('source.manage') ? <div className="toolbar"><Switch label={t('src.showArchived')} checked={showArchived} onChange={setShowArchived} /></div> : null}
            <SourceList q={sourcesQ} onCreate={() => setCreating(true)} />
          </>
        ) : null}
        {tab === 'imports' ? <ImportHistory sources={allSources} /> : null}
        {tab === 'upload' ? (org.can('ingest.write') ? <UploadForm sources={sources} /> : <Forbidden />) : null}
        {tab === 'manual' ? (org.can('finding.write') ? <ManualFindingForm sources={sources} /> : <Forbidden />) : null}
        {tab === 'api' ? <ApiHelp /> : null}
      </div>
      </>}
      <SourceCreateDrawer open={creating} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); sourcesQ.reload(); }} />
    </>
  );
}

function SourceList({ q, onCreate }: { q: Query<Source[] | { items: Source[] }>; onCreate: () => void }) {
  const { t, tx, fmtRelative, fmtDateTime } = useI18n();
  const org = useOrg();
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <Frame flush>
      <Loadable q={q} rows={5}>
        {(d) => {
          const items = asList(d);
          if (!items.length) {
            return <Empty icon="sources" title={t('src.empty.title')} body={t('src.empty.body')}
              action={org.can('source.manage') ? <Button variant="primary" icon="plus" onClick={onCreate}>{t('src.add')}</Button> : null} />;
          }
          const current = items.find((s) => s.id === openId) ?? null;
          return (
            <>
              <div className="table-wrap">
                <table className="table ledger stack-sm-table">
                  <thead><tr>
                    <th scope="col">{t('src.f.name')}</th>
                    <th scope="col">{t('common.status')}</th>
                    <th scope="col">{t('src.lastSuccess')}</th>
                    <th scope="col" className="hide-sm">{t('src.f.interval')}</th>
                    <th scope="col" className="hide-sm">{t('src.tokens')}</th>
                  </tr></thead>
                  <tbody>
                    {items.map((s) => (
                      <tr key={s.id} className="clickable" onClick={() => setOpenId(s.id)}>
                        <td data-label={t('src.f.name')}>
                          <button type="button" className="link-btn row-title" onClick={(e) => { e.stopPropagation(); setOpenId(s.id); }}>{s.name}</button>
                          <div className="row-sub"><Tag>{tx('src.kind', s.kind)}</Tag> {s.archived_at ? <Tag>{t('src.archived')}</Tag> : null} {s.project_id ? org.projectName(s.project_id) : null}</div>
                        </td>
                        <td data-label={t('common.status')}>
                          <Pill tone={HEALTH_TONE[s.health]}>{tx('src.health', s.health)}</Pill>
                          {s.health === 'ERROR' && s.last_error ? <div className="row-sub ellipsis" title={s.last_error}>{s.last_error}</div> : null}
                        </td>
                        <td data-label={t('src.lastSuccess')}>
                          {s.last_success_at ? <time dateTime={s.last_success_at} title={fmtDateTime(s.last_success_at)}>{fmtRelative(s.last_success_at)}</time> : <span className="faint">{t('common.never')}</span>}
                        </td>
                        <td data-label={t('src.f.interval')} className="hide-sm">{s.expected_interval_hours ? t('src.interval', { h: s.expected_interval_hours }) : <span className="faint">{t('src.interval.none')}</span>}</td>
                        <td data-label={t('src.tokens')} className="hide-sm num">{(s.tokens ?? []).filter((k) => !k.revoked_at).length}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <SourceDrawer source={current} onClose={() => setOpenId(null)} onChanged={q.reload} />
            </>
          );
        }}
      </Loadable>
    </Frame>
  );
}

function SourceCreateDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const { t, tx } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const [f, setF] = useState({ name: '', kind: 'SARIF', project_id: '', interval: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { if (open) { setF({ name: '', kind: 'SARIF', project_id: org.projectId, interval: '24' }); setErr(null); } }, [open, org.projectId]);
  const fe = fieldErrors(err);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/sources`, { body: {
        name: f.name.trim(), kind: f.kind, project_id: f.project_id || undefined,
        expected_interval_hours: f.interval ? Number(f.interval) : undefined,
      } });
      toast(t('src.created'));
      onCreated();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  return (
    <Drawer open={open} onClose={onClose} title={t('src.add')}
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button><Button variant="primary" type="submit" form="src-form" busy={busy} disabled={!f.name.trim()}>{t('common.create')}</Button></>}>
      <form id="src-form" className="stack" onSubmit={submit}>
        <F label={t('src.f.name')} error={fe.name}>{(id) => <input id={id} className="input" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} data-autofocus />}</F>
        <F label={t('src.kind')} error={fe.kind}>{(id) => (
          <select id={id} className="select" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            {(['SARIF', 'JSON', 'MANUAL'] as const).map((k) => <option key={k} value={k}>{tx('src.kind', k)}</option>)}
          </select>
        )}</F>
        <F label={t('src.f.project')} optional error={fe.project_id}>{(id) => (
          <select id={id} className="select" value={f.project_id} onChange={(e) => setF({ ...f, project_id: e.target.value })}>
            <option value="">{t('top.allProjects')}</option>
            {org.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}</F>
        <F label={t('src.f.interval')} help={t('src.f.interval.help')} optional error={fe.expected_interval_hours}>{(id) => (
          <input id={id} className="input" type="number" min={1} max={8760} inputMode="numeric" value={f.interval} onChange={(e) => setF({ ...f, interval: e.target.value })} />
        )}</F>
        <FormError error={err} />
      </form>
    </Drawer>
  );
}

function SourceDrawer({ source, onClose, onChanged }: { source: Source | null; onClose: () => void; onChanged: () => void }) {
  const { t, tx, fmtRelative, fmtDateTime, errorText } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const canManage = org.can('source.manage');
  const [secret, setSecret] = useState<string | null>(null);
  const [projIds, setProjIds] = useState<string[]>([]);
  const [interval, setIntervalH] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);

  useEffect(() => {
    setSecret(null); setErr(null);
    setProjIds(source?.project_id ? [source.project_id] : org.projectId ? [org.projectId] : org.projects.slice(0, 1).map((p) => p.id));
    setIntervalH(source?.expected_interval_hours ? String(source.expected_interval_hours) : '');
    setName(source?.name ?? '');
  }, [source?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null);
    try { await fn(); onChanged(); } catch (ex) { setErr(ex); toast(errorText(ex), 'bad'); } finally { setBusy(null); }
  };
  if (!source) return <Drawer open={false} onClose={onClose} title="">{null}</Drawer>;
  const editFe = fieldErrors(err);
  const base = `/orgs/${org.orgId}/sources/${source.id}`;
  const tokens = source.tokens ?? [];

  return (
    <Drawer open onClose={onClose} wide title={source.name}
      sub={<div className="chips"><Tag>{tx('src.kind', source.kind)}</Tag><Pill tone={HEALTH_TONE[source.health]}>{tx('src.health', source.health)}</Pill></div>}>
      <div className="stack-lg">
        <dl className="facts">
          <dt>{t('src.lastSuccess')}</dt><dd>{source.last_success_at ? fmtDateTime(source.last_success_at) : t('common.never')}</dd>
          <dt>{t('src.lastError')}</dt><dd>{source.last_error_at ? <>{fmtDateTime(source.last_error_at)}{source.last_error ? <div className="mono small break">{source.last_error}</div> : null}</> : '—'}</dd>
          <dt>{t('src.f.project')}</dt><dd>{source.project_id ? org.projectName(source.project_id) : t('top.allProjects')}</dd>
        </dl>

        {canManage ? (
          <section className="section">
            <h3>{t('src.edit')}</h3>
            <form className="stack" onSubmit={(e) => {
              e.preventDefault();
              void run('edit', async () => {
                await api(base, { method: 'PATCH', body: { name: name.trim(), expected_interval_hours: interval ? Number(interval) : null } });
                toast(t('common.saved'));
              });
            }}>
              <div className="form-grid">
                <F label={t('src.f.name')} error={editFe.name}>{(id) => (
                  <input id={id} className="input" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
                )}</F>
                <F label={t('src.f.interval')} help={t('src.f.interval.help')} error={editFe.expected_interval_hours}>{(id) => (
                  <input id={id} className="input" type="number" min={1} max={8760} value={interval} onChange={(e) => setIntervalH(e.target.value)} />
                )}</F>
              </div>
              <div className="btn-row">
                <Button type="submit" busy={busy === 'edit'}
                  disabled={!name.trim() || (name.trim() === source.name && interval === (source.expected_interval_hours ? String(source.expected_interval_hours) : ''))}>
                  {t('common.save')}
                </Button>
                {source.archived_at
                  ? <Button icon="refresh" busy={busy === 'arch'} onClick={() => run('arch', async () => {
                      await api(base, { method: 'PATCH', body: { archived: false } });
                      toast(t('src.restoredToast'));
                    })}>{t('src.unarchive')}</Button>
                  : <ConfirmButton busy={busy === 'arch'} onConfirm={() => run('arch', async () => {
                      await api(base, { method: 'PATCH', body: { archived: true } });
                      toast(t('src.archivedToast'));
                    })}>{t('src.archive')}</ConfirmButton>}
              </div>
              <p className="faint small">{t('src.archive.help')}</p>
            </form>
          </section>
        ) : null}

        <section className="section">
          <h3>{t('src.tokens')}</h3>
          {secret ? (
            <SecretOnce title={t('src.token.once.title')} warning={t('src.token.once.warn')} value={secret} doneLabel={t('src.token.done')} onDone={() => setSecret(null)} />
          ) : null}
          {tokens.length === 0 ? <p className="faint">{t('src.tokens.empty')}</p> : (
            <ul className="list list-boxed">
              {tokens.map((k) => (
                <li key={k.id} className="list-row">
                  <span className="mono">nst_{k.prefix}_…</span>
                  <div className="grow min0 row-sub">
                    {k.project_ids.map((p) => org.projectName(p)).join(', ')}
                    {' · '}{t('src.token.lastUsed')}: {k.last_used_at ? fmtRelative(k.last_used_at) : t('common.never')}
                  </div>
                  {k.revoked_at ? <Pill>{t('src.token.revoked')}</Pill> : canManage ? (
                    <div className="btn-row">
                      <ConfirmButton icon="refresh" busy={busy === 'rot' + k.id} onConfirm={() => run('rot' + k.id, async () => {
                        const r = await api<{ token: string }>(`${base}/tokens/${k.id}/rotate`, { method: 'POST' });
                        setSecret(r.token);
                      })}>{t('src.token.rotate')}</ConfirmButton>
                      <ConfirmButton icon="x" busy={busy === 'rev' + k.id} onConfirm={() => run('rev' + k.id, async () => {
                        await api(`${base}/tokens/${k.id}/revoke`, { method: 'POST' });
                        toast(t('src.token.revokedToast'));
                      })}>{t('src.token.revoke')}</ConfirmButton>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {canManage && !source.archived_at ? (
            <fieldset className="fieldset">
              <legend>{t('src.token.projects')}</legend>
              <div className="checks">
                {org.projects.map((p) => (
                  <label key={p.id} className="check">
                    <input type="checkbox" checked={projIds.includes(p.id)}
                      onChange={(e) => setProjIds((xs) => e.target.checked ? [...xs, p.id] : xs.filter((x) => x !== p.id))} />
                    <span>{p.name} <span className="mono faint">{p.key}</span></span>
                  </label>
                ))}
              </div>
              {projIds.length === 0 ? <p className="field-error">{t('src.token.needProject')}</p> : null}
              <div>
                <Button variant="primary" icon="key" busy={busy === 'create'} disabled={projIds.length === 0}
                  onClick={() => run('create', async () => {
                    const r = await api<{ token: string }>(`${base}/tokens`, { body: { project_ids: projIds } });
                    setSecret(r.token);
                  })}>{t('src.token.create')}</Button>
              </div>
            </fieldset>
          ) : null}
          <FormError error={err} />
        </section>
      </div>
    </Drawer>
  );
}

function ImportHistory({ sources }: { sources: Source[] }) {
  const { t, tx, fmtDateTime, fmtBytes } = useI18n();
  const org = useOrg();
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const setParam = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v); else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  const page = Number(get('page') || 1);
  const q = useQuery<Page<ImportRow>>(`/orgs/${org.orgId}/imports${qs({ source_id: get('source_id'), status: get('status'), page, size: 25 })}`);
  const srcName = (r: ImportRow) => r.source?.name ?? r.source_name ?? sources.find((s) => s.id === r.source_id)?.name ?? r.source_id;
  return (
    <>
      <div className="toolbar">
        <select className="select select-sm" aria-label={t('imp.col.source')} value={get('source_id')} onChange={(e) => setParam('source_id', e.target.value)}>
          <option value="">{t('imp.col.source')}: {t('common.all')}</option>
          {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <select className="select select-sm" aria-label={t('imp.col.status')} value={get('status')} onChange={(e) => setParam('status', e.target.value)}>
          <option value="">{t('imp.col.status')}: {t('common.all')}</option>
          {(['SUCCEEDED', 'FAILED', 'PROCESSING'] as const).map((s) => <option key={s} value={s}>{tx('imp.st', s)}</option>)}
        </select>
      </div>
      <Frame flush>
        <Loadable q={q} rows={6}>
          {(d) => d.items.length === 0 ? <Empty icon="clock" title={t('imp.empty')} /> : (
            <>
              <div className="table-wrap">
                <table className="table stack-sm-table">
                  <thead><tr>
                    <th scope="col">{t('imp.col.time')}</th>
                    <th scope="col">{t('imp.col.source')}</th>
                    <th scope="col" className="hide-sm">{t('imp.col.format')}</th>
                    <th scope="col">{t('imp.col.status')}</th>
                    <th scope="col">{t('imp.col.counts')}</th>
                    <th scope="col" className="hide-sm">{t('imp.col.actor')}</th>
                  </tr></thead>
                  <tbody>
                    {d.items.map((r) => {
                      const c = importCounts(r);
                      return (
                        <tr key={r.id ?? r.import_id}>
                          <td data-label={t('imp.col.time')}><time dateTime={r.received_at}>{fmtDateTime(r.received_at)}</time></td>
                          <td data-label={t('imp.col.source')}>{srcName(r)}</td>
                          <td data-label={t('imp.col.format')} className="hide-sm"><Tag>{tx('imp.fmt', r.format)}</Tag>{r.bytes ? <span className="faint small"> {fmtBytes(r.bytes)}</span> : null}</td>
                          <td data-label={t('imp.col.status')}>
                            <Pill tone={r.status === 'SUCCEEDED' ? 'ok' : r.status === 'FAILED' ? 'bad' : 'run'}>{tx('imp.st', r.status)}</Pill>
                            {r.error ? <div className="row-sub mono break">{r.error}</div> : null}
                          </td>
                          <td data-label={t('imp.col.counts')} className="num">{c.new} / {c.updated} / {c.unchanged} / {c.skipped}</td>
                          <td data-label={t('imp.col.actor')} className="hide-sm mono small">{r.actor ? actorLabel(r.actor, r.actor_label) : '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <Pager page={d.page} size={d.size} total={d.total} onPage={(p) => setParam('page', String(p))} />
            </>
          )}
        </Loadable>
      </Frame>
    </>
  );
}

function useAssetOptions(enabled: boolean) {
  const org = useOrg();
  const q = useQuery<Page<Asset>>(enabled ? `/orgs/${org.orgId}/assets${qs({ project_id: org.projectId, size: 100 })}` : null);
  return q.data?.items ?? [];
}

function UploadForm({ sources }: { sources: Source[] }) {
  const { t, errorText } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const assets = useAssetOptions(true);
  const [format, setFormat] = useState<'SARIF' | 'JSON'>('SARIF');
  const [sourceId, setSourceId] = useState('');
  const [assetId, setAssetId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [res, setRes] = useState<ImportResult | null>(null);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const usable = sources.filter((s) => s.kind !== 'MANUAL');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null); setRes(null); setLocalErr(null);
    if (!sourceId) return setLocalErr(t('up.needSource'));
    if (format === 'SARIF' && !assetId) return setLocalErr(t('up.needAsset'));
    if (!file) return setLocalErr(t('up.needFile'));
    setBusy(true);
    try {
      const path = format === 'SARIF'
        ? `/orgs/${org.orgId}/imports/sarif${qs({ source_id: sourceId, asset_id: assetId })}`
        : `/orgs/${org.orgId}/imports/json${qs({ source_id: sourceId })}`;
      const r = await api<ImportResult>(path, { raw: file, contentType: 'application/json', headers: { 'Idempotency-Key': key } });
      setRes(r);
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  return (
    <div className="grid-2-1">
      <Frame title={t('up.title')} sub={t('up.lede')}>
        <form className="stack" onSubmit={submit}>
          <Segmented label={t('up.format')} value={format} onChange={(v) => { setFormat(v); setRes(null); }}
            options={[{ value: 'SARIF', label: 'SARIF 2.1.0' }, { value: 'JSON', label: 'JSON (noospire.findings/v1)' }]} />
          <div className="form-grid">
            <F label={t('up.source')}>{(id) => (
              <select id={id} className="select" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
                <option value="">—</option>
                {usable.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}</F>
            <F label={t('up.asset')} help={t('up.asset.help')} optional={format === 'JSON'}>{(id) => (
              <select id={id} className="select" value={assetId} onChange={(e) => setAssetId(e.target.value)} disabled={format === 'JSON'}>
                <option value="">—</option>
                {assets.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.identifier}</option>)}
              </select>
            )}</F>
          </div>
          <F label={t('up.file')}>{(id) => (
            <input id={id} type="file" className="input-file" accept=".sarif,.json,application/json"
              onChange={(e) => { setFile(e.target.files?.[0] ?? null); setKey(newIdempotencyKey()); setRes(null); setErr(null); }} />
          )}</F>
          <F label={t('up.key')} help={t('up.key.help')}>{(id) => <input id={id} className="input mono" readOnly value={key} />}</F>
          {localErr ? <Notice tone="bad" icon="alert"><span role="alert">{localErr}</span></Notice> : null}
          {err ? <Notice tone="bad" icon="alert"><span role="alert"><strong>{t('up.failed')}.</strong> {err instanceof ApiError && err.status === 413 && err.code === 'too_large' ? t('err.too_large.plan', { mb: Math.min(5, org.me.limits?.max_import_mb ?? 5) }) : errorText(err)}{(err as { message?: string }).message ? <span className="mono small break"> {(err as { message: string }).message}</span> : null}</span></Notice> : null}
          <div><Button type="submit" variant="primary" icon="upload" busy={busy}>{t('up.submit')}</Button></div>
        </form>
      </Frame>
      <Frame title={t('up.result')}>
        <div aria-live="polite">
          {res ? (
            <div className="stack-sm">
              <Pill tone={res.status === 'SUCCEEDED' ? 'ok' : res.status === 'FAILED' ? 'bad' : 'run'}>{res.status}</Pill>
              <p className="num">{t('up.result.counts', { ...res.counts })}</p>
              <p className="faint small mono">{res.import_id}</p>
              <Link to={href('sources', { tab: 'imports' })}>{t('src.tab.imports')}</Link>
            </div>
          ) : <p className="faint">—</p>}
        </div>
      </Frame>
    </div>
  );
}

function ManualFindingForm({ sources }: { sources: Source[] }) {
  const { t, tx } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const toast = useToast();
  const members = useMembers();
  const assets = useAssetOptions(true);
  const blank = { source_id: '', asset_id: '', title: '', severity: 'MEDIUM', rule_id: '', location: '', cve: '', evidence: '', recommendation: '', assignee_user_id: '', due: '' };
  const [f, setF] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null);
  const fe = fieldErrors(err);
  const set = (k: keyof typeof blank) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    const opt = (v: string) => (v.trim() ? v.trim() : undefined);
    try {
      const r = await api<{ id: string; title: string }>(`/orgs/${org.orgId}/imports/manual`, { body: {
        source_id: opt(f.source_id), asset_id: f.asset_id, title: f.title.trim(), severity: f.severity,
        rule_id: opt(f.rule_id), location: opt(f.location), cve: opt(f.cve), evidence: opt(f.evidence),
        recommendation: opt(f.recommendation), assignee_user_id: opt(f.assignee_user_id), due_at: f.due ? fromDateInput(f.due) : undefined,
      } });
      toast(t('mf.created'));
      setCreated(r);
      setF(blank);
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  return (
    <Frame title={t('mf.title')} sub={t('mf.lede')}>
      <form className="stack form-narrow" onSubmit={submit}>
        {created ? <Notice tone="ok" icon="check">{t('mf.created')}: <Link to={href('findings', { finding: created.id })}>{created.title}</Link></Notice> : null}
        <div className="form-grid">
          <F label={t('fd.d.asset')} error={fe.asset_id}>{(id) => (
            <select id={id} className="select" required value={f.asset_id} onChange={set('asset_id')}>
              <option value="">—</option>
              {assets.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.identifier}</option>)}
            </select>
          )}</F>
          <F label={t('up.source')} optional error={fe.source_id}>{(id) => (
            <select id={id} className="select" value={f.source_id} onChange={set('source_id')}>
              <option value="">{t('src.kind.MANUAL')}</option>
              {sources.filter((s) => s.kind === 'MANUAL').map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}</F>
        </div>
        <F label={t('mf.f.title')} error={fe.title}>{(id) => <input id={id} className="input" required value={f.title} onChange={set('title')} />}</F>
        <div className="form-grid">
          <F label={t('sev.label')} error={fe.severity}>{(id) => (
            <select id={id} className="select" value={f.severity} onChange={set('severity')}>{SEVERITIES.map((s) => <option key={s} value={s}>{tx('sev', s)}</option>)}</select>
          )}</F>
          <F label={t('mf.f.cve')} optional error={fe.cve}>{(id) => <input id={id} className="input mono" placeholder="CVE-2026-0000" value={f.cve} onChange={set('cve')} />}</F>
        </div>
        <div className="form-grid">
          <F label={t('mf.f.ruleId')} optional error={fe.rule_id}>{(id) => <input id={id} className="input mono" value={f.rule_id} onChange={set('rule_id')} />}</F>
          <F label={t('mf.f.location')} optional error={fe.location}>{(id) => <input id={id} className="input mono" value={f.location} onChange={set('location')} />}</F>
        </div>
        <F label={t('mf.f.evidence')} help={t('mf.f.evidence.help')} optional error={fe.evidence}>{(id) => <textarea id={id} className="textarea mono" rows={4} value={f.evidence} onChange={set('evidence')} />}</F>
        <F label={t('mf.f.recommendation')} optional error={fe.recommendation}>{(id) => <textarea id={id} className="textarea" rows={3} value={f.recommendation} onChange={set('recommendation')} />}</F>
        <div className="form-grid">
          <F label={t('mf.f.assignee')} optional error={fe.assignee_user_id}>{(id) => (
            <select id={id} className="select" value={f.assignee_user_id} onChange={set('assignee_user_id')}>
              <option value="">{t('common.unassigned')}</option>
              {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
            </select>
          )}</F>
          <F label={t('mf.f.due')} optional error={fe.due_at}>{(id) => <input id={id} type="date" className="input" value={f.due} onChange={set('due')} />}</F>
        </div>
        <FormError error={err} />
        <div><Button type="submit" variant="primary" icon="plus" busy={busy} disabled={!f.asset_id || !f.title.trim()}>{t('mf.submit')}</Button></div>
      </form>
    </Frame>
  );
}

function ApiHelp() {
  const { t } = useI18n();
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const json = `curl -X POST "${origin}/api/ingest/v1/findings" \\
  -H "Authorization: Bearer $NOOSPIRE_TOKEN" \\
  -H "Idempotency-Key: $(uuidgen)" \\
  -H "Content-Type: application/json" \\
  --data @- <<'EOF'
{
  "schema": "noospire.findings/v1",
  "asset": "https://app.example.org",
  "generated_at": "2026-12-08T03:00:00Z",
  "tool": { "name": "my-scanner", "version": "1.4.0" },
  "findings": [
    {
      "rule_id": "missing-hsts",
      "title": "Thiếu header Strict-Transport-Security",
      "severity": "MEDIUM",
      "location": "/",
      "recommendation": "Bật HSTS với max-age tối thiểu 6 tháng."
    }
  ]
}
EOF`;
  const sarif = `curl -X POST "${origin}/api/ingest/v1/sarif?asset=https://app.example.org" \\
  -H "Authorization: Bearer $NOOSPIRE_TOKEN" \\
  -H "Idempotency-Key: $CI_PIPELINE_ID-sarif" \\
  -H "Content-Type: application/json" \\
  --data-binary @results.sarif`;
  return (
    <Frame title={t('api.title')} sub={t('api.lede')}>
      <div className="stack">
        <p><a href="/api/ingest/v1/schema" target="_blank" rel="noreferrer">{t('api.schema')}</a> <span className="mono faint">GET /api/ingest/v1/schema</span></p>
        <div className="stack-sm">
          <div className="row-between"><h3 className="h3">{t('api.example')}</h3><CopyButton value={json} /></div>
          <pre className="code">{json}</pre>
        </div>
        <div className="stack-sm">
          <div className="row-between"><h3 className="h3">{t('api.sarif')}</h3><CopyButton value={sarif} /></div>
          <pre className="code">{sarif}</pre>
        </div>
        <Notice tone="neutral" icon="info">{t('api.note')}</Notice>
      </div>
    </Frame>
  );
}
