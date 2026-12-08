import { useEffect, useId, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Empty, Frame, Loadable, PageHead, Pager, useDocTitle } from '../components/ui';
import { StatusPill } from '../components/admin';
import { useI18n } from '../i18n';
import { qs, useQuery, type Page } from '../lib/api';
import { ORG_STATUSES, PLANS, type OrgRow } from '../lib/types';

const SIZE = 25;

export function OrgsPage() {
  useDocTitle('nav.orgs');
  const { t, tx, fmtNumber, fmtRelative, fmtDateTime, fmtDate } = useI18n();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const status = params.get('status') ?? '';
  const plan = params.get('plan') ?? '';
  const qParam = params.get('q') ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const [search, setSearch] = useState(qParam);
  useEffect(() => setSearch(qParam), [qParam]);
  const sid = useId(), stid = useId(), pid = useId();

  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v); else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n);
  };

  const q = useQuery<Page<OrgRow>>('/admin/orgs' + qs({ status, plan, q: qParam, page, size: SIZE }));
  const filtered = !!(status || plan || qParam);

  return (
    <>
      <PageHead title={t('org.title')} lede={t('org.lede')} />
      <form className="toolbar" role="search" onSubmit={(e) => { e.preventDefault(); set('q', search.trim()); }}>
        <label htmlFor={sid} className="sr-only">{t('org.search')}</label>
        <input id={sid} className="input input-sm search" type="search" placeholder={t('org.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
        <label htmlFor={stid} className="sr-only">{t('org.filterStatus')}</label>
        <select id={stid} className="select select-sm" value={status} onChange={(e) => set('status', e.target.value)}>
          <option value="">{t('common.all')}</option>
          {ORG_STATUSES.map((s) => <option key={s} value={s}>{tx('status', s)}</option>)}
        </select>
        <label htmlFor={pid} className="sr-only">{t('org.filterPlan')}</label>
        <select id={pid} className="select select-sm" value={plan} onChange={(e) => set('plan', e.target.value)}>
          <option value="">{t('org.allPlans')}</option>
          {PLANS.map((p) => <option key={p} value={p}>{tx('plan', p)}</option>)}
        </select>
        <Button size="sm" type="submit" icon="search">{t('common.search')}</Button>
        {filtered ? <Button size="sm" variant="ghost" onClick={() => setParams(new URLSearchParams())}>{t('common.clear')}</Button> : null}
      </form>

      <Frame flush>
        <Loadable q={q} rows={8}>
          {(d) => d.items.length === 0 ? (
            <Empty icon="building" title={t('org.empty')} body={filtered ? t('org.emptyBody') : undefined} />
          ) : (
            <>
              <div className="table-wrap">
                <table className="table stack-sm-table">
                  <thead>
                    <tr>
                      <th scope="col">{t('common.name')}</th>
                      <th scope="col">{t('common.status')}</th>
                      <th scope="col">{t('org.plan')}</th>
                      <th scope="col" className="r">{t('org.members')}</th>
                      <th scope="col" className="r">{t('org.assets')}</th>
                      <th scope="col" className="r">{t('org.openFindings')}</th>
                      <th scope="col">{t('org.lastImport')}</th>
                      <th scope="col" className="r">{t('org.sourcesError')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.items.map((o) => (
                      <tr key={o.id} className="clickable" onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) navigate(`/orgs/${encodeURIComponent(o.id)}`); }}>
                        <td>
                          <Link to={`/orgs/${encodeURIComponent(o.id)}`} className="row-title">{o.name}</Link>
                          <div className="row-sub">
                            <span className="mono">{o.slug}</span>
                            {o.industry ? <span>{o.industry}</span> : null}
                            {o.is_demo ? <span className="tag">{t('org.demo')}</span> : null}
                            <span title={fmtDateTime(o.created_at)}>{fmtDate(o.created_at)}</span>
                          </div>
                        </td>
                        <td data-label={t('common.status')}><StatusPill status={o.status} /></td>
                        <td data-label={t('org.plan')}>{tx('plan', o.plan)}</td>
                        <td data-label={t('org.members')} className="r num">{fmtNumber(o.members)}</td>
                        <td data-label={t('org.assets')} className="r num">{fmtNumber(o.assets)}</td>
                        <td data-label={t('org.openFindings')} className="r num">{fmtNumber(o.open_findings)}</td>
                        <td data-label={t('org.lastImport')}><span title={fmtDateTime(o.last_import_at)}>{fmtRelative(o.last_import_at)}</span></td>
                        <td data-label={t('org.sourcesError')} className={'r num' + (o.sources_error ? ' overdue' : '')}>{fmtNumber(o.sources_error ?? 0)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager page={d.page ?? page} size={d.size ?? SIZE} total={d.total ?? d.items.length} onPage={(p) => set('page', String(p))} />
            </>
          )}
        </Loadable>
      </Frame>
    </>
  );
}
