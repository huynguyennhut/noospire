import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Empty, Frame, Loadable, Notice, PageHead, Pill, SevCells, useDocTitle, useToast } from '../components/ui';
import { Guard, ReasonDialog, StatusPill, type ReasonRequest } from '../components/admin';
import { useI18n } from '../i18n';
import { api, useQuery } from '../lib/api';
import { ORG_STATUSES, parseJson, type OrgProfile, type Overview } from '../lib/types';

export function useOrgAction() {
  const { t } = useI18n();
  const toast = useToast();
  const [req, setReq] = useState<ReasonRequest | null>(null);
  const open = (kind: 'approve' | 'reject' | 'suspend' | 'reactivate', org: { id: string; name: string }, done: () => void) => {
    const needsReason = kind === 'reject' || kind === 'suspend';
    setReq({
      title: t(`org.${kind}Title`, { name: org.name }),
      body: t(`org.${kind}Body`),
      mode: needsReason ? 'reason' : 'note',
      confirmLabel: t(`org.${kind}`),
      danger: needsReason,
      run: async (text) => {
        await api(`/admin/orgs/${encodeURIComponent(org.id)}/${kind}`, { body: needsReason ? { reason: text } : text ? { note: text } : {} });
        toast(t(`org.done.${kind}`, { name: org.name }));
        done();
      },
    });
  };
  const dialog = <ReasonDialog req={req} onClose={() => setReq(null)} />;
  return { open, dialog };
}

function profileLine(p: OrgProfile | string | null | undefined): string {
  const o = parseJson<OrgProfile>(p ?? null);
  if (!o) return '';
  return [o.contact_name, o.website, o.company_size].filter(Boolean).join(' · ');
}

export function OverviewPage() {
  useDocTitle('nav.overview');
  const { t, tx, fmtNumber, fmtRelative, fmtDateTime } = useI18n();
  const q = useQuery<Overview>('/admin/overview');
  const act = useOrgAction();

  return (
    <>
      <PageHead
        title={t('ov.title')}
        lede={t('ov.lede')}
        actions={<Button size="sm" icon="refresh" onClick={q.reload} busy={q.loading && !!q.data}>{t('common.refresh')}</Button>}
      />
      <Loadable q={q} rows={8}>
        {(d) => {
          const jobsAt = d.jobs?.last_run_at ?? null;
          const stale = !jobsAt || Date.now() - new Date(jobsAt).getTime() > 2 * 3600_000;
          return (
            <div className="stack-lg">
              {d.ops ? <OpsStripView o={d.ops} /> : null}
              <div className="strip" role="group" aria-label={t('ov.title')}>
                <div className="strip-item strip-wide">
                  <span className="strip-label">{t('ov.orgs')}</span>
                  <Link className="strip-value" to="/orgs">{fmtNumber(d.orgs.total)}</Link>
                  <div className="kpi-split">
                    {ORG_STATUSES.map((s) => (
                      <Link key={s} to={`/orgs?status=${s}`} className="plain">
                        {tx('status', s)} <b className={s === 'PENDING' && (d.orgs.by_status[s] ?? 0) > 0 ? 'bad' : ''}>{fmtNumber(d.orgs.by_status[s] ?? 0)}</b>
                      </Link>
                    ))}
                  </div>
                </div>
                <div className="strip-item">
                  <span className="strip-label">{t('ov.users')}</span>
                  <Link className="strip-value" to="/users">{fmtNumber(d.users.total)}</Link>
                  <span className="kpi-sub">{t('ov.usersDisabled', { n: fmtNumber(d.users.disabled) })}</span>
                </div>
                <div className="strip-item">
                  <span className="strip-label">{t('ov.assets')}</span>
                  <span className="strip-value">{fmtNumber(d.assets_total)}</span>
                </div>
                <div className="strip-item">
                  <span className="strip-label">{t('ov.reports7d')}</span>
                  <span className="strip-value">{fmtNumber(d.reports_last_7d)}</span>
                </div>
              </div>

              <div className="strip">
                <div className="strip-item strip-wide">
                  <span className="strip-label">{t('ov.findings')}</span>
                  <SevCells counts={d.findings_open_by_severity} large />
                </div>
                <div className="strip-item">
                  <span className="strip-label">{t('ov.imports')}</span>
                  <span className={'strip-value' + (d.imports.last_24h.failed ? ' hot' : '')}>
                    {fmtNumber(d.imports.last_24h.succeeded + d.imports.last_24h.failed)}
                  </span>
                  <span className="kpi-sub">{t('ov.imports24')}: {t('ov.okFailed', { ok: fmtNumber(d.imports.last_24h.succeeded), failed: fmtNumber(d.imports.last_24h.failed) })}</span>
                  <span className="kpi-sub">{t('ov.imports7d')}: {t('ov.okFailed', { ok: fmtNumber(d.imports.last_7d.succeeded), failed: fmtNumber(d.imports.last_7d.failed) })}</span>
                </div>
                <div className="strip-item">
                  <span className="strip-label">{t('ov.sources')}</span>
                  <Link className={'strip-value' + (d.sources.error ? ' hot' : '')} to="/system">{fmtNumber(d.sources.error + d.sources.stale + d.sources.never)}</Link>
                  <span className="kpi-sub">{t('ov.sourcesLine', { never: d.sources.never, error: d.sources.error, stale: d.sources.stale })}</span>
                </div>
              </div>

              <div className="grid-2-1">
                <Frame title={t('ov.queue')} sub={t('ov.queueSub')} flush>
                  {d.pending_queue.length === 0 ? (
                    <Empty icon="check" title={t('ov.queueEmpty')} body={t('ov.queueEmptyBody')} />
                  ) : (
                    <ul className="list">
                      {d.pending_queue.map((o) => (
                        <li key={o.id} className="list-row">
                          <div className="min0 grow">
                            <Link to={`/orgs/${encodeURIComponent(o.id)}`} className="row-title">{o.name}</Link>
                            <div className="row-sub">
                              <StatusPill status="PENDING" />
                              <span title={fmtDateTime(o.created_at)}>{fmtRelative(o.created_at)}</span>
                              {profileLine(o.profile) ? <span className="break">{profileLine(o.profile)}</span> : null}
                            </div>
                          </div>
                          <div className="queue-actions">
                            <Guard>{(dis) => <Button size="sm" variant="primary" icon="check" disabled={dis} onClick={() => act.open('approve', o, q.reload)}>{t('org.approve')}</Button>}</Guard>
                            <Guard>{(dis) => <Button size="sm" variant="danger" icon="x" disabled={dis} onClick={() => act.open('reject', o, q.reload)}>{t('org.reject')}</Button>}</Guard>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </Frame>

                <Frame title={t('ov.scheduler')} sub={t('ov.schedulerSub')} actions={<Link to="/system" className="small">{t('common.viewAll')}</Link>}>
                  <div className="stack">
                    <dl className="facts">
                      <dt>{t('ov.lastRun')}</dt>
                      <dd>{jobsAt ? <span title={fmtDateTime(jobsAt)}>{fmtRelative(jobsAt)}</span> : <span className="faint">{t('ov.jobNever')}</span>}</dd>
                      <dt>{t('ov.result')}</dt>
                      <dd>
                        {d.jobs?.ok === null || d.jobs?.ok === undefined
                          ? <Pill>{t('ov.jobNever')}</Pill>
                          : d.jobs.ok ? <Pill tone="ok">{t('ov.jobOk')}</Pill> : <Pill tone="bad">{t('ov.jobFail')}</Pill>}
                      </dd>
                      {d.jobs?.summary && typeof d.jobs.summary === 'object' && Object.keys(d.jobs.summary as object).length ? (
                        <>
                          <dt>{t('ov.summary')}</dt>
                          <dd><pre className="code">{JSON.stringify(d.jobs.summary, null, 2)}</pre></dd>
                        </>
                      ) : null}
                    </dl>
                    {stale ? <Notice tone="warn" icon="clock">{t('ov.schedulerStale')}</Notice> : null}
                  </div>
                </Frame>
              </div>
              <p className="small faint">{t('ov.generated', { t: fmtDateTime(d.generated_at) })}</p>
            </div>
          );
        }}
      </Loadable>
      {act.dialog}
    </>
  );
}

/* 0017 — operations strip: what needs attention across scans, bot, mail, AI and the manual-verification queue. */
function OpsStripView({ o }: { o: import('../lib/types').OpsStrip }) {
  const { lang, fmtNumber, fmtRelative } = useI18n();
  const vi = lang !== 'en';
  const ms = (v: number | null | undefined) => (v == null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`);
  const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
  const failedScans = (o.scans_24h.FAILED ?? 0) + (o.scans_24h.TIMED_OUT ?? 0);
  return (
    <div className="strip" role="group" aria-label={vi ? 'Vận hành' : 'Operations'}>
      <div className="strip-item">
        <span className="strip-label">{vi ? 'Yêu cầu xác minh' : 'Verification requests'}</span>
        <Link className={'strip-value' + (o.ownership_requests_pending ? ' bad' : '')} to="/requests">{fmtNumber(o.ownership_requests_pending)}</Link>
        <span className="kpi-sub">{vi ? 'đang chờ duyệt' : 'pending review'}</span>
      </div>
      <div className="strip-item">
        <span className="strip-label">{vi ? 'Lượt quét 24h' : 'Scans 24h'}</span>
        <span className="strip-value">{fmtNumber(sum(o.scans_24h))}</span>
        <span className="kpi-sub">{vi ? 'thành công' : 'succeeded'} {fmtNumber(o.scans_24h.SUCCEEDED ?? 0)}{failedScans ? <> · <b className="bad">{fmtNumber(failedScans)} {vi ? 'lỗi' : 'failed'}</b></> : null}</span>
      </div>
      <div className="strip-item">
        <span className="strip-label">{vi ? 'Tự động quét' : 'Auto-scan'}</span>
        <span className="strip-value">{fmtNumber(o.automation?.orgs ?? 0)}</span>
        <span className="kpi-sub">{o.automation?.next_scan_at ? `${vi ? 'lần tới' : 'next'} ${fmtRelative(o.automation.next_scan_at)}` : '—'}</span>
      </div>
      <div className="strip-item">
        <span className="strip-label">{vi ? 'Bot (24h)' : 'Bot (24h)'}</span>
        <Link className="strip-value" to="/bot">{fmtNumber(o.bot.n)}</Link>
        <span className="kpi-sub">p50 {ms(o.bot.p50_ms)} · p95 <span className={(o.bot.p95_ms ?? 0) > 3000 ? 'bad' : ''}>{ms(o.bot.p95_ms)}</span>{o.bot.errors ? <> · <b className="bad">{o.bot.errors} {vi ? 'lỗi' : 'errors'}</b></> : null}</span>
      </div>
      <div className="strip-item">
        <span className="strip-label">{vi ? 'Mail 7 ngày' : 'Mail 7d'}</span>
        <Link className="strip-value" to="/mail-outbox">{fmtNumber(sum(o.mail_7d))}</Link>
        <span className="kpi-sub">{vi ? 'đã gửi' : 'sent'} {fmtNumber(o.mail_7d.SENT ?? 0)} · {vi ? 'chờ' : 'queued'} {fmtNumber(o.mail_7d.QUEUED ?? 0)}{o.mail_7d.FAILED ? <> · <b className="bad">{fmtNumber(o.mail_7d.FAILED)} {vi ? 'lỗi' : 'failed'}</b></> : null}</span>
      </div>
      <div className="strip-item">
        <span className="strip-label">{vi ? 'AI tháng này' : 'AI this month'}</span>
        <Link className="strip-value" to="/platform">{fmtNumber(o.ai_month?.calls ?? 0)}</Link>
        <span className="kpi-sub">{fmtNumber(o.ai_month?.tokens ?? 0)} tokens{o.ai_month?.failed ? <> · <b className="bad">{o.ai_month.failed} {vi ? 'lỗi' : 'failed'}</b></> : null}</span>
      </div>
    </div>
  );
}
