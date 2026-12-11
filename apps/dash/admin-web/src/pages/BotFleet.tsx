// 0015: platform view of the Telegram bot NoosPire provides — every organization's secret-key state, linked chats,
// automation (auto-scan interval, news) and today's scan quota use, plus webhook / bot health and the command-menu
// registration. Keys are issued per org here (shown once) or on the org page; tenants only ever use our bot.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, useQuery } from '../lib/api';
import { useI18n } from '../i18n';
import { Button, ConfirmButton, Frame, Loadable, Notice, PageHead, Pill, useDocTitle, useToast, type Tone } from '../components/ui';
import { Guard } from '../components/admin';
import { BotBroadcastFrame, BotRequestsFrame, BotUsersFrame } from './BotOps';
import { BotKeysDialog, type KeyView } from './BotKeys';

type State = 'NONE' | 'ISSUED' | 'ACTIVE' | 'REVOKED';
interface Row {
  id: string; name: string; status: string; plan: string; chats: number; last_seen_at: string | null; scan_enabled: number | null; interval_hours: number | null;
  profile_id: string | null; next_scan_at: string | null; last_status: string | null; news_enabled: number | null; scans_today: number; max_scans_per_day: number;
  last_batch_status: string | null; requests_24h: number;
  access: { state: State; key_prefix: string | null; issued_at: string | null; activated_at: string | null; counts: { total: number; active: number; issued: number }; keys: KeyView[] };
}
interface Overview {
  items: Row[]; totals: { orgs: number; active: number; issued: number; chats: number; automated: number };
  hosted?: boolean;
  webhook: { configured: boolean; url_host: string | null; pending_update_count: number; last_error_date: string | null; last_error_message: string | null } | null;
  bot: { username: string | null; name: string | null } | null; token_configured: boolean;
}
const TONE: Record<State, Tone> = { NONE: 'neutral', ISSUED: 'wait', ACTIVE: 'ok', REVOKED: 'bad' };

export function BotFleetPage() {
  useDocTitle('nav.bot');
  const { t, lang, fmtNumber, fmtRelative, fmtDateTime } = useI18n();
  const toast = useToast();
  const q = useQuery<Overview>('/admin/bot/overview');
  const [busy, setBusy] = useState<string | null>(null);
  const [keysFor, setKeysFor] = useState<string | null>(null);
  const setup = async () => {
    setBusy('setup');
    try { const r = await api<{ commands_vi: number }>('/admin/bot/telegram/setup', { body: {} }); toast(t('fleet.setupDone', { n: r.commands_vi })); }
    catch (e) { toast(String((e as Error).message), 'bad'); } finally { setBusy(null); }
  };

  return (
    <>
      <PageHead title={t('fleet.title')} lede={t('fleet.lede')}
        actions={<div className="row" style={{ gap: 8 }}>
          <Button size="sm" icon="refresh" onClick={q.reload} busy={q.loading && !!q.data}>{t('common.refresh')}</Button>
          <Guard>{(dis) => <Button size="sm" icon="send" busy={busy === 'setup'} disabled={dis} onClick={() => void setup()}>{t('fleet.setup')}</Button>}</Guard>
        </div>} />
      <Loadable q={q} rows={8}>
        {(d) => (
          <div className="stack-lg">
            <div className="strip" role="group" aria-label={t('fleet.title')}>
              <div className="strip-item"><span className="strip-label">{t('fleet.bot')}</span>
                <span className="strip-value">{d.bot?.username ? `@${d.bot.username}` : '—'}</span>
                <span className="kpi-sub">{d.token_configured ? t('fleet.tokenOk') : t('fleet.tokenMissing')}</span></div>
              <div className="strip-item"><span className="strip-label">{t('fleet.webhook')}</span>
                <span className="strip-value">{d.webhook?.configured ? <Pill tone={d.webhook.last_error_message ? 'wait' : 'ok'}>{d.webhook.url_host}</Pill> : d.hosted ? <Pill tone="ok">{t('fleet.hosted')}</Pill> : <Pill tone="bad">{t('fleet.noWebhook')}</Pill>}</span>
                <span className="kpi-sub">{t('fleet.pending', { n: d.webhook?.pending_update_count ?? 0 })}</span></div>
              <div className="strip-item"><span className="strip-label">{t('fleet.activeOrgs')}</span>
                <span className="strip-value">{fmtNumber(d.totals.active)}</span><span className="kpi-sub">{t('fleet.issuedWaiting', { n: d.totals.issued })}</span></div>
              <div className="strip-item"><span className="strip-label">{t('fleet.chats')}</span><span className="strip-value">{fmtNumber(d.totals.chats)}</span>
                <span className="kpi-sub">{t('fleet.automated', { n: d.totals.automated })}</span></div>
            </div>
            {d.webhook?.last_error_message ? <Notice tone="warn" icon="alert">{t('fleet.webhookError')}: {d.webhook.last_error_message} ({fmtDateTime(d.webhook.last_error_date)})</Notice> : null}
            <Frame title={t('fleet.orgs')} sub={t('fleet.orgsSub')} flush>
              <div className="table-wrap">
                <table className="table stack-sm-table">
                  <thead><tr>
                    <th scope="col">{t('common.name')}</th><th scope="col">{t('fleet.key')}</th><th scope="col" className="r">{t('fleet.chats')}</th>
                    <th scope="col">{t('fleet.auto')}</th><th scope="col" className="r">{t('fleet.quota')}</th><th scope="col">{t('fleet.actions')}</th>
                  </tr></thead>
                  <tbody>
                    {d.items.map((o) => (
                      <tr key={o.id}>
                        <td><Link className="row-title" to={`/orgs/${encodeURIComponent(o.id)}`}>{o.name}</Link>
                          <div className="row-sub"><span>{o.plan}</span><span>{o.status}</span>{o.last_seen_at ? <span>{t('fleet.lastSeen')} {fmtRelative(o.last_seen_at)}</span> : null}</div></td>
                        <td data-label={t('fleet.key')}><Pill tone={TONE[o.access.state]}>{t(`bot.state.${o.access.state}` as never)}</Pill>
                          <div className="row-sub">{o.access.counts.active} / {o.access.counts.total} key{o.requests_24h ? <span> · {fmtNumber(o.requests_24h)} req/24h</span> : null}</div></td>
                        <td data-label={t('fleet.chats')} className="r num">{fmtNumber(o.chats)}</td>
                        <td data-label={t('fleet.auto')}>
                          {o.scan_enabled ? <Pill tone="ok">{o.interval_hours === 168 ? t('fleet.weekly') : t('fleet.every', { h: o.interval_hours ?? 0 })} · {o.profile_id}</Pill> : <Pill>{t('fleet.off')}</Pill>}
                          {o.news_enabled ? <span className="tag">{t('fleet.news')}</span> : null}
                          {o.last_status && o.last_status !== 'STARTED' ? <div className="row-sub overdue">{o.last_status}</div> : null}
                        </td>
                        <td data-label={t('fleet.quota')} className={'r num' + (o.scans_today >= o.max_scans_per_day ? ' overdue' : '')}>{fmtNumber(o.scans_today)} / {fmtNumber(o.max_scans_per_day)}</td>
                        <td data-label={t('fleet.actions')}>
                          <Button size="sm" icon="key" onClick={() => setKeysFor(o.id)}>{lang === 'en' ? 'Manage keys' : 'Quản lý key'}</Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Frame>
            <BotUsersFrame />
            <BotRequestsFrame orgs={d.items.map((o) => ({ id: o.id, name: o.name }))} />
            <BotBroadcastFrame orgs={d.items.filter((o) => o.status === 'ACTIVE').map((o) => ({ id: o.id, name: o.name, active: o.access.state === 'ACTIVE' }))} />
            <BotKeysDialog org={d.items.find((o) => o.id === keysFor) ?? null} keys={d.items.find((o) => o.id === keysFor)?.access.keys ?? []}
              onClose={() => setKeysFor(null)} onChanged={q.reload} />
            <Frame title={t('fleet.howTitle')}>
              <ol className="stack" style={{ paddingLeft: 18, margin: 0 }}>
                <li>{t('fleet.how1')}</li><li>{t('fleet.how2')}</li><li>{t('fleet.how3')}</li><li>{t('fleet.how4')}</li>
              </ol>
            </Frame>
          </div>
        )}
      </Loadable>
    </>
  );
}
