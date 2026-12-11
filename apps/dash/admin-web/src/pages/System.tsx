import { Link } from 'react-router-dom';
import { Button, Empty, Frame, Loadable, PageHead, Pill, useDocTitle } from '../components/ui';
import { EnvBadge } from '../components/admin';
import { DispatcherHealthFrame } from '../components/DispatcherHealth'; // S5
import { useI18n } from '../i18n';
import { useQuery } from '../lib/api';
import { idOf, nameOf, truthy, type SystemInfo } from '../lib/types';

function OrgLink({ org, id, name }: { org?: string | { id: string; name: string }; id?: string; name?: string }) {
  const oid = idOf(org) ?? id;
  const label = org ? nameOf(org) : name ?? id ?? '—';
  return oid ? <Link to={`/orgs/${encodeURIComponent(oid)}`}>{label}</Link> : <span>{label}</span>;
}

export function SystemPage() {
  useDocTitle('nav.system');
  const { t, fmtDateTime, fmtRelative, fmtNumber } = useI18n();
  const q = useQuery<SystemInfo>('/admin/system');

  return (
    <>
      <PageHead
        title={t('sys.title')}
        lede={t('sys.lede')}
        actions={<Button size="sm" icon="refresh" onClick={q.reload} busy={q.loading && !!q.data}>{t('common.refresh')}</Button>}
      />
      <Loadable q={q} rows={10}>
        {(d) => {
          const tables: [string, number][] = Array.isArray(d.d1) ? d.d1.map((r) => [r.table, r.rows]) : Object.entries(d.d1 ?? {});
          return (
            <div className="stack-lg">
              <div className="row-between">
                <span className="small faint">{t('sys.env')}</span>
                <EnvBadge env={d.env ?? null} />
              </div>

              <Frame title={t('sys.jobs')} flush>
                {d.jobs.length === 0 ? <Empty icon="clock" title={t('sys.jobsEmpty')} /> : (
                  <div className="table-wrap">
                    <table className="table stack-sm-table">
                      <thead><tr>
                        <th scope="col">{t('sys.started')}</th><th scope="col">{t('sys.job')}</th><th scope="col">{t('common.status')}</th>
                        <th scope="col" className="r">{t('sys.duration')}</th><th scope="col">{t('ov.summary')}</th>
                      </tr></thead>
                      <tbody>
                        {d.jobs.map((j) => {
                          const dur = j.finished_at ? (new Date(j.finished_at).getTime() - new Date(j.started_at).getTime()) / 1000 : null;
                          return (
                            <tr key={j.id}>
                              <td className="nowrap small"><span title={fmtDateTime(j.started_at)}>{fmtRelative(j.started_at)}</span></td>
                              <td data-label={t('sys.job')} className="mono small">{j.job}</td>
                              <td data-label={t('common.status')}>{!j.finished_at && !truthy(j.ok) ? <Pill tone="run">…</Pill> : truthy(j.ok) ? <Pill tone="ok">{t('ov.jobOk')}</Pill> : <Pill tone="bad">{t('ov.jobFail')}</Pill>}</td>
                              <td data-label={t('sys.duration')} className="r num small">{dur === null ? '—' : `${dur.toFixed(1)} s`}</td>
                              <td data-label={t('ov.summary')} className="mono small break">{j.summary && typeof j.summary === 'object' ? JSON.stringify(j.summary) : String(j.summary ?? '—')}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Frame>

              <div className="grid-1-1">
                <Frame title={t('sys.failing')} sub={t('sys.failingSub')} flush>
                  {d.failing_imports.length === 0 ? <Empty icon="check" title={t('sys.failingEmpty')} /> : (
                    <ul className="list">
                      {d.failing_imports.map((f, i) => (
                        <li key={f.id ?? i} className="list-row">
                          <div className="min0 grow">
                            <div className="small"><OrgLink org={f.org} id={f.org_id} name={f.org_name} /> <span className="faint">· {nameOf(f.source)}</span></div>
                            {f.error ? <div className="mono small break muted">{f.error}</div> : null}
                          </div>
                          <span className="small faint nowrap" title={fmtDateTime(f.at)}>{fmtRelative(f.at)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Frame>
                <Frame title={t('sys.late')} sub={t('sys.lateSub')} flush>
                  {d.late_sources.length === 0 ? <Empty icon="check" title={t('sys.lateEmpty')} /> : (
                    <ul className="list">
                      {d.late_sources.map((l, i) => (
                        <li key={i} className="list-row">
                          <div className="min0 grow">
                            <div className="small"><OrgLink org={l.org} id={l.org_id} name={l.org_name} /> <span className="faint">· {nameOf(l.source)}</span></div>
                            <div className="row-sub">
                              <span>{t('org.lastSuccess')}: <span title={fmtDateTime(l.last_success_at)}>{fmtRelative(l.last_success_at)}</span></span>
                              {l.expected_interval_hours ? <span>{t('sys.expected')}: {t('sys.hours', { n: l.expected_interval_hours })}</span> : null}
                            </div>
                          </div>
                          <Pill tone={l.last_success_at ? 'wait' : 'neutral'}>{l.last_success_at ? t('health.LATE') : t('health.NEVER')}</Pill>
                        </li>
                      ))}
                    </ul>
                  )}
                </Frame>
              </div>

              <DispatcherHealthFrame h={d.notifications} />

              <Frame title={t('sys.tables')} flush>
                {tables.length === 0 ? <Empty icon="server" title={t('common.none')} /> : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th scope="col">{t('sys.table')}</th><th scope="col" className="r">{t('sys.rows')}</th></tr></thead>
                      <tbody>
                        {tables.map(([name, n]) => <tr key={name}><td className="mono small">{name}</td><td className="r num">{fmtNumber(n)}</td></tr>)}
                      </tbody>
                    </table>
                  </div>
                )}
              </Frame>
            </div>
          );
        }}
      </Loadable>
    </>
  );
}
