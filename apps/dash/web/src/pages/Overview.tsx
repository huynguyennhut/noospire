import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { qs, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n } from '../i18n';
import { ENVIRONMENTS, type Overview, type FreshState } from '../lib/types';
import { Empty, Frame, Loadable, Notice, PageHead, Pill, Segmented, SevCells, useDocTitle, type Tone } from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { OpsCharts, OpsNews, OpsTop, useOps } from './OverviewOps';
import { PosturePanel } from './Intel'; // intel agent (S4)

const FRESH_TONE: Record<FreshState, Tone> = { never: 'neutral', fresh: 'ok', stale: 'wait', error: 'bad' };

function TrendChart({ trend, days }: { trend: Overview['trend']; days: number }) {
  const { t, fmtDate } = useI18n();
  const W = 640, H = 180, PL = 32, PR = 8, PT = 10, PB = 24;
  const max = Math.max(1, ...trend.map((d) => Math.max(d.new, d.resolved)));
  const totalNew = trend.reduce((a, d) => a + d.new, 0);
  const totalRes = trend.reduce((a, d) => a + d.resolved, 0);
  const x = (i: number) => PL + (trend.length <= 1 ? 0 : (i * (W - PL - PR)) / (trend.length - 1));
  const y = (v: number) => PT + (H - PT - PB) * (1 - v / max);
  const path = (k: 'new' | 'resolved') => trend.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[k]).toFixed(1)}`).join(' ');
  if (!trend.length || (totalNew === 0 && totalRes === 0)) {
    return <p className="muted pad">{t('ov.trend.empty')}</p>;
  }
  return (
    <div className="chart">
      <div className="legend" aria-hidden="true">
        <span><i className="sw sw-solid" />{t('ov.trend.new')}</span>
        <span><i className="sw sw-dash" />{t('ov.trend.resolved')}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('ov.trend.aria', { days, new: totalNew, resolved: totalRes })} className="trend-svg">
        {[...new Set([0, Math.round(max / 2), max])].map((v) => (
          <g key={v}>
            <line x1={PL} x2={W - PR} y1={y(v)} y2={y(v)} className="grid" />
            <text x={PL - 6} y={y(v) + 4} textAnchor="end" className="axis">{v}</text>
          </g>
        ))}
        <text x={PL} y={H - 6} className="axis">{fmtDate(trend[0].day)}</text>
        <text x={W - PR} y={H - 6} textAnchor="end" className="axis">{fmtDate(trend[trend.length - 1].day)}</text>
        <path d={path('resolved')} className="line line-dash" />
        <path d={path('new')} className="line line-solid" />
      </svg>
      <details className="more">
        <summary>{t('ov.trend.table')}</summary>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">{t('ov.trend.day')}</th><th scope="col" className="r">{t('ov.trend.new')}</th><th scope="col" className="r">{t('ov.trend.resolved')}</th></tr></thead>
            <tbody>
              {trend.map((d) => <tr key={d.day}><td>{fmtDate(d.day)}</td><td className="r num">{d.new}</td><td className="r num">{d.resolved}</td></tr>)}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

export function OverviewPage() {
  useDocTitle('nav.overview');
  const { t, tx, fmtNumber, fmtRelative, fmtDateTime } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const [env, setEnv] = useState('');
  const [range, setRange] = useState<'7' | '30' | '90'>('30');
  // Round "from" to the day so the query key is stable across renders.
  const from = useMemo(() => {
    const d = new Date(); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - Number(range) + 1);
    return d.toISOString();
  }, [range]);
  const q = useQuery<Overview>(`/orgs/${org.orgId}/overview${qs({ project_id: org.projectId, environment: env, from })}`);
  const ops = useOps(Number(range));
  useEffect(() => { try { localStorage.setItem('nd.lastOrg', org.orgId); } catch { /* ignore */ } }, [org.orgId]);

  return (
    <>
      <PageHead
        title={t('ov.title')}
        lede={t('ov.lede')}
        actions={
          <div className="filters">
            <label className="sr-only" htmlFor="ov-env">{t('ov.environment')}</label>
            <select id="ov-env" className="select select-sm" value={env} onChange={(e) => setEnv(e.target.value)}>
              <option value="">{t('ov.environment')}: {t('common.all')}</option>
              {ENVIRONMENTS.map((e) => <option key={e} value={e}>{tx('env', e)}</option>)}
            </select>
            <Segmented label={t('ov.range')} value={range} onChange={setRange}
              options={[{ value: '7', label: t('ov.range.7') }, { value: '30', label: t('ov.range.30') }, { value: '90', label: t('ov.range.90') }]} />
          </div>
        }
      />
      <Loadable q={q} rows={8}>
        {(d) => (
          <div className="stack-lg">
            {d.assets.total === 0 && org.can('asset.write') ? (
              <Frame>
                <Empty icon="shield" title={t('onb.cta.title')} body={t('onb.cta.body')}
                  action={<Link className="btn btn-primary" to={href('onboarding')}>{t('onb.cta.button')}</Link>} />
              </Frame>
            ) : null}
            <OpsTop q={ops} />
            <PosturePanel />
            <div className="strip" role="list">
              <div className="strip-item" role="listitem">
                <span className="strip-label">{t('ov.assets')}</span>
                <Link className="strip-value" to={href('assets')}>{fmtNumber(d.assets.total)}</Link>
              </div>
              <div className="strip-item strip-wide" role="listitem">
                <span className="strip-label">{t('ov.open')}</span>
                <Link to={href('findings')} className="plain"><SevCells counts={d.findings.open_by_severity} /></Link>
              </div>
              <div className="strip-item" role="listitem">
                <span className="strip-label">{t('ov.overdue')}</span>
                <Link className={'strip-value' + (d.findings.overdue ? ' hot' : '')} to={href('findings', { overdue: '1' })}>{fmtNumber(d.findings.overdue)}</Link>
              </div>
              <div className="strip-item" role="listitem">
                <span className="strip-label">{t('ov.needsReview')}</span>
                <Link className="strip-value" to={href('findings/review')}>{fmtNumber(d.findings.needs_review)}</Link>
              </div>
            </div>

            <OpsCharts q={ops} />

            <div className="grid-2-1">
              <Frame title={t('ov.trend')} sub={t('ov.trend.sub')}>
                <TrendChart trend={d.trend} days={Number(range)} />
              </Frame>
              <Frame title={t('ov.coverage')}>
                {d.coverage.assets_total === 0 ? (
                  <Notice tone="neutral" icon="info">{t('ov.coverage.none')} <Link to={href('assets')}>{t('ov.coverage.link')}</Link></Notice>
                ) : d.coverage.assets_without_data > 0 ? (
                  <div className="stack-sm">
                    <p className="big-num num">{d.coverage.assets_without_data}<span className="faint"> / {d.coverage.assets_total}</span></p>
                    <Notice tone="warn" icon="alert">{t('ov.coverage.body', { n: d.coverage.assets_without_data, total: d.coverage.assets_total })}</Notice>
                    <Link to={href('assets')}>{t('ov.coverage.link')}</Link>
                  </div>
                ) : (
                  <Notice tone="ok" icon="check">{t('ov.coverage.ok')}</Notice>
                )}
              </Frame>
            </div>

            <OpsNews q={ops} />

            <Frame title={t('ov.sources')} sub={t('ov.sources.sub')} flush
              actions={<Link className="btn btn-ghost btn-sm" to={href('sources')}>{t('nav.sources')}</Link>}>
              {d.sources.length === 0 ? (
                <Empty icon="sources" title={t('state.empty')} body={t('ov.sources.empty')} />
              ) : (
                <ul className="list">
                  {d.sources.map((s) => (
                    <li key={s.id} className="list-row">
                      <Pill tone={FRESH_TONE[s.state] ?? 'neutral'}>{tx('fresh', s.state)}</Pill>
                      <div className="grow min0">
                        <div className="row-title">{s.name} <span className="tag">{tx('src.kind', s.kind)}</span></div>
                        <div className="row-sub">
                          {s.state === 'never'
                            ? t('fresh.never')
                            : t('ov.lastSuccess', { time: s.last_success_at ? fmtRelative(s.last_success_at) : t('common.never') })}
                          {s.state === 'error' && s.last_error_at ? <> · {t('ov.lastError', { time: fmtRelative(s.last_error_at) })}</> : null}
                          {s.expected_interval_hours ? <> · {t('ov.expected', { h: s.expected_interval_hours })}</> : null}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Frame>
            <p className="faint small">{t('ov.generated', { time: fmtDateTime(d.generated_at) })}</p>
          </div>
        )}
      </Loadable>
    </>
  );
}
