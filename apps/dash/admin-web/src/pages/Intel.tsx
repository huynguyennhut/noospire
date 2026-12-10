// OWNER: intel agent (S4). Feed status + "sync now" (SUPERADMIN; the API demands step-up, which the
// StepUpHost prompts for automatically). Every sync is platform-audited with the reason.
import { useState } from 'react';
import { Button, Frame, Loadable, Notice, PageHead, Pill, useDocTitle, useToast, type Tone } from '../components/ui';
import { useI18n } from '../i18n';
import { api, useQuery } from '../lib/api';
import { useSession } from '../lib/session';

interface Feed { id: string; last_attempt_at: string | null; last_success_at: string | null; last_status: string | null; last_error: string | null;
  items_total: number | null; items_changed: number | null; interval_hours: number | null }
interface Status { feeds: Feed[]; counts: Record<string, number>; nvd_configured: boolean; cron_enabled: boolean }

const tone = (s: string | null): Tone => (s === 'OK' || s === 'NOT_MODIFIED' ? 'ok' : s === 'ERROR' ? 'bad' : 'neutral');

export function IntelPage() {
  useDocTitle('nav.intel');
  const { t, fmtRelative, fmtNumber, errorText } = useI18n();
  const { canMutate } = useSession();
  const toast = useToast();
  const q = useQuery<Status>('/admin/intel');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const sync = async (feed: string) => {
    setBusy(feed);
    try { await api('/admin/intel/sync', { method: 'POST', body: { feed, reason: reason.trim() } }); toast(t('intel.synced')); q.reload(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  const ok = canMutate && reason.trim().length >= 3;
  return (
    <>
      <PageHead title={t('intel.title')} lede={t('intel.lede')}
        actions={<Button size="sm" icon="refresh" onClick={q.reload} busy={q.loading && !!q.data}>{t('common.refresh')}</Button>} />
      <Loadable q={q}>
        {(d) => (
          <div className="stack-lg">
            <div className="chips">
              <Pill tone={d.cron_enabled ? 'ok' : 'wait'}>{d.cron_enabled ? t('intel.cron.on') : t('intel.cron.off')}</Pill>
              <Pill tone={d.nvd_configured ? 'ok' : 'neutral'}>{d.nvd_configured ? t('intel.nvd.on') : t('intel.nvd.off')}</Pill>
              {Object.entries(d.counts).map(([k, v]) => <Pill key={k}>{k}: {fmtNumber(v ?? 0)}</Pill>)}
            </div>
            {canMutate ? (
              <Frame>
                <label className="field"><span>{t('intel.reason')}</span>
                  <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></label>
              </Frame>
            ) : <Notice>{t('app.readonlyHint')}</Notice>}
            <Frame flush actions={canMutate ? <Button size="sm" busy={busy === 'all'} disabled={!ok} onClick={() => sync('all')}>{t('intel.syncAll')}</Button> : null} title={t('intel.title')}>
              <ul className="list">
                {d.feeds.map((f) => (
                  <li key={f.id} className="list-row">
                    <div className="grow min0">
                      <div className="row-title">{f.id.toUpperCase()}</div>
                      <div className="row-sub">
                        {t('intel.col.last')}: {f.last_attempt_at ? fmtRelative(f.last_attempt_at) : '—'} · {t('intel.col.ok')}: {f.last_success_at ? fmtRelative(f.last_success_at) : '—'}
                        {' · '}{t('intel.col.items')}: {f.items_total ?? 0} / {f.items_changed ?? 0}
                      </div>
                      {f.last_error ? <div className="row-sub">{t('intel.col.error')}: <code>{f.last_error}</code></div> : null}
                    </div>
                    <Pill tone={tone(f.last_status)}>{f.last_status ?? '—'}</Pill>
                    {canMutate ? <Button size="sm" busy={busy === f.id} disabled={!ok} onClick={() => sync(f.id)}>{t('intel.sync')}</Button> : null}
                  </li>
                ))}
              </ul>
            </Frame>
          </div>
        )}
      </Loadable>
    </>
  );
}
