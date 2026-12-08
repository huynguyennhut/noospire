import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button, Empty, Field, Frame, Loadable, PageHead, Pager, useDocTitle } from '../components/ui';
import { MetaText } from '../components/admin';
import { useI18n } from '../i18n';
import { qs, useQuery, type Page } from '../lib/api';
import { PLATFORM_ACTIONS, type AuditEntry } from '../lib/types';

const SIZE = 50;
const KEYS = ['action', 'org_id', 'admin', 'from', 'to'] as const;
type Filters = Record<(typeof KEYS)[number], string>;

export function AuditPage() {
  useDocTitle('nav.audit');
  const { t, tx, fmtDateTime } = useI18n();
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get('page')) || 1);
  const applied = Object.fromEntries(KEYS.map((k) => [k, params.get(k) ?? ''])) as Filters;
  const [draft, setDraft] = useState<Filters>(applied);
  const key = KEYS.map((k) => applied[k]).join('|');
  useEffect(() => setDraft(applied), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const ids = { action: useId(), org_id: useId(), admin: useId(), from: useId(), to: useId() };

  const apply = (e?: FormEvent) => {
    e?.preventDefault();
    const n = new URLSearchParams();
    for (const k of KEYS) if (draft[k].trim()) n.set(k, draft[k].trim());
    setParams(n);
  };
  const q = useQuery<Page<AuditEntry>>('/admin/audit' + qs({ ...applied, page, size: SIZE }));
  const filtered = KEYS.some((k) => applied[k]);
  const setD = (k: keyof Filters, v: string) => setDraft((d) => ({ ...d, [k]: v }));

  return (
    <>
      <PageHead title={t('audit.title')} lede={t('audit.lede')} />
      <form className="filters-grid" onSubmit={apply} role="search">
        <Field label={t('audit.action')} htmlFor={ids.action}>
          <select id={ids.action} className="select select-sm" style={{ width: '100%' }} value={draft.action} onChange={(e) => setD('action', e.target.value)}>
            <option value="">{t('audit.allActions')}</option>
            {PLATFORM_ACTIONS.map((a) => <option key={a} value={a}>{tx('act', a)}</option>)}
          </select>
        </Field>
        <Field label={t('audit.orgId')} htmlFor={ids.org_id}>
          <input id={ids.org_id} className="input input-sm mono" value={draft.org_id} onChange={(e) => setD('org_id', e.target.value)} />
        </Field>
        <Field label={t('audit.admin')} htmlFor={ids.admin}>
          <input id={ids.admin} className="input input-sm mono" placeholder="usr_…" value={draft.admin} onChange={(e) => setD('admin', e.target.value)} />
        </Field>
        <Field label={t('common.from')} htmlFor={ids.from}>
          <input id={ids.from} className="input input-sm" type="date" value={draft.from} onChange={(e) => setD('from', e.target.value)} />
        </Field>
        <Field label={t('common.to')} htmlFor={ids.to}>
          <input id={ids.to} className="input input-sm" type="date" value={draft.to} onChange={(e) => setD('to', e.target.value)} />
        </Field>
        <div className="btn-row">
          <Button size="sm" type="submit" icon="search">{t('common.search')}</Button>
          {filtered ? <Button size="sm" variant="ghost" onClick={() => setParams(new URLSearchParams())}>{t('common.clear')}</Button> : null}
        </div>
      </form>

      <Frame flush>
        <Loadable q={q} rows={10}>
          {(d) => d.items.length === 0 ? <Empty icon="audit" title={t('audit.empty')} body={filtered ? t('audit.emptyBody') : undefined} /> : (
            <>
              <div className="table-wrap">
                <table className="table stack-sm-table">
                  <thead><tr>
                    <th scope="col">{t('common.time')}</th>
                    <th scope="col">{t('audit.action')}</th>
                    <th scope="col">{t('audit.admin')}</th>
                    <th scope="col">{t('audit.object')}</th>
                    <th scope="col">{t('audit.meta')}</th>
                  </tr></thead>
                  <tbody>
                    {d.items.map((a) => (
                      <tr key={a.id}>
                        <td className="nowrap num small">{fmtDateTime(a.at)}</td>
                        <td data-label={t('audit.action')}>
                          <div className="small"><strong>{tx('act', a.action)}</strong></div>
                          <div className="mono small faint">{a.action}</div>
                        </td>
                        <td data-label={t('audit.admin')} className="small">{a.admin_label ?? <span className="faint">{t('audit.system')}</span>}</td>
                        <td data-label={t('audit.object')} className="small">
                          {a.org_id ? <div><Link to={`/orgs/${encodeURIComponent(a.org_id)}`} className="mono">{a.org_id}</Link></div> : null}
                          {a.object_type && a.object_type !== 'org' ? <div className="mono faint break">{a.object_type}:{a.object_id}</div> : null}
                          {!a.org_id && !a.object_type ? <span className="faint">—</span> : null}
                        </td>
                        <td data-label={t('audit.meta')}><MetaText meta={a.meta} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager page={d.page ?? page} size={d.size ?? SIZE} total={d.total ?? d.items.length} onPage={(p) => { const n = new URLSearchParams(params); n.set('page', String(p)); setParams(n); }} />
            </>
          )}
        </Loadable>
      </Frame>
    </>
  );
}
