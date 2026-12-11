// OWNER: monitoring/notifications (S5). In-app notification center, channel settings (rules, test, Telegram link code),
// the user's own Telegram link, and the TopBar bell.
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, ConfirmButton, CopyButton, Drawer, Empty, Field, Forbidden, Frame, Loadable, Notice, PageHead, Pager, Pill, SevChip, Switch, Tabs, Tag, useToast, type Tone } from '../components/ui';
import { Icon } from '../components/icons';
import { useOrgHref } from '../components/Shell';
import { useOrg } from '../lib/session';
import { api, qs, useQuery } from '../lib/api';
import { SEVERITIES, type Severity } from '../lib/types';
import { INTEGRATION_MANAGE, useMonT } from './monStrings';

interface Ev { id: string; kind: string; severity: Severity; title: string; title_en: string | null; body: string | null; object_type: string | null; object_id: string | null; asset_id: string | null; created_at: string; read: boolean }
interface EvPage { items: Ev[]; page: number; size: number; total: number }
type ChKind = 'EMAIL' | 'TELEGRAM' | 'WEBHOOK' | 'SLACK' | 'TEAMS' | 'DISCORD';
interface Channel {
  id: string; kind: ChKind; name: string; status: 'PENDING' | 'ACTIVE' | 'DISABLED'; host: string | null; recipients: string | string[] | null; chat_title: string | null;
  rule: { kinds: string[]; min_severity: Severity; mode: 'IMMEDIATE' | 'DIGEST'; digest_hour: number; quiet_start: number | null; quiet_end: number | null; timezone: string };
  health: { failure_count: number; last_error: string | null; last_success_at: string | null; disabled_reason: string | null };
}
interface Kinds { kinds: string[]; channel_kinds: ChKind[]; timezones: string[]; telegram: { configured: boolean; bot_username: string | null } }
interface TgCode { code: string; command: string; deep_link: string | null; expires_at: string }

const ST_TONE: Record<string, Tone> = { PENDING: 'wait', ACTIVE: 'ok', DISABLED: 'bad' };

function evLink(e: Ev, href: (p: string, extra?: Record<string, string>) => string): string | null {
  if (e.object_type === 'finding' && e.object_id) return href('findings', { finding: e.object_id });
  if (e.object_type === 'scan_run' && e.object_id) return href(`scans/${e.object_id}`);
  if (e.asset_id) return href(`assets/${e.asset_id}`);
  return null;
}

export function NotificationsPage() {
  const org = useOrg();
  const { mt } = useMonT();
  const canManage = org.can(INTEGRATION_MANAGE);
  const [tab, setTab] = useState<'inbox' | 'channels' | 'telegram'>('inbox');
  if (!org.can('finding.read')) return <Forbidden />;
  const tabs = [{ value: 'inbox' as const, label: mt('ntf.tab.inbox') }, ...(canManage ? [{ value: 'channels' as const, label: mt('ntf.tab.channels') }] : []), { value: 'telegram' as const, label: mt('ntf.tab.telegram') }];
  return (
    <div className="stack-lg">
      <PageHead title={mt('ntf.title')} lede={mt('ntf.lede')} />
      <Tabs value={tab} tabs={tabs} onChange={setTab} label={mt('ntf.title')} />
      {tab === 'inbox' ? <Inbox /> : tab === 'channels' ? <Channels /> : <><BotAccessBox /><MyTelegram /></>}
    </div>
  );
}

function Inbox() {
  const org = useOrg();
  const { mt, when, lang } = useMonT();
  const href = useOrgHref();
  const [unread, setUnread] = useState(true);
  const [page, setPage] = useState(1);
  const q = useQuery<EvPage>(`/orgs/${org.orgId}/notifications${qs({ unread, page, size: 20 })}`);
  const markAll = async () => { await api(`/orgs/${org.orgId}/notifications/read-all`, { method: 'POST' }); q.reload(); };
  const mark = async (id: string) => { await api(`/orgs/${org.orgId}/notifications/read`, { body: { ids: [id] } }); q.reload(); };
  return (
    <Frame flush title={mt('ntf.tab.inbox')} actions={<>
      <div className="segmented seg-compact" role="group">
        <button type="button" aria-pressed={unread} onClick={() => { setUnread(true); setPage(1); }}>{mt('ntf.unread')}</button>
        <button type="button" aria-pressed={!unread} onClick={() => { setUnread(false); setPage(1); }}>{mt('ntf.all')}</button>
      </div>
      <Button size="sm" icon="check" onClick={markAll}>{mt('ntf.readAll')}</Button>
    </>}>
      <Loadable q={q}>
        {(d) => d.items.length === 0 ? <Empty icon="inbox" title={mt('ntf.empty')} /> : (
          <>
            <ul className="stack-sm" style={{ listStyle: 'none', margin: 0, padding: '8px 16px' }}>
              {d.items.map((e) => {
                const to = evLink(e, href);
                const title = lang === 'en' && e.title_en ? e.title_en : e.title;
                return (
                  <li key={e.id} className="row-between" style={{ opacity: e.read ? 0.7 : 1, padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
                    <div className="stack-sm" style={{ gap: 4, minWidth: 0 }}>
                      <div><SevChip sev={e.severity} /> <Tag>{e.kind}</Tag> {e.read ? null : <strong aria-label={mt('ntf.unread')}>•</strong>}</div>
                      <div>{to ? <Link to={to}>{title}</Link> : title}</div>
                      {e.body ? <div className="faint" style={{ whiteSpace: 'pre-line' }}>{e.body}</div> : null}
                      <div className="faint num">{when(e.created_at)}</div>
                    </div>
                    {!e.read ? <Button size="sm" variant="ghost" icon="check" onClick={() => mark(e.id)}>{mt('ntf.markRead')}</Button> : null}
                  </li>
                );
              })}
            </ul>
            <div style={{ padding: '0 16px 12px' }}><Pager page={d.page} size={d.size} total={d.total} onPage={setPage} /></div>
          </>
        )}
      </Loadable>
    </Frame>
  );
}

function TgCodeBox({ code, configured }: { code: TgCode; configured: boolean }) {
  const { mt } = useMonT();
  return (
    <Notice icon="key">
      <div className="stack-sm">
        <strong>{mt('tg.code.title')}</strong>
        {!configured ? <span className="field-error">{mt('tg.notConfigured')}</span> : null}
        <span>{mt('tg.code.body')}</span>
        <div className="row-between" style={{ justifyContent: 'flex-start' }}><code>{code.command}</code><CopyButton value={code.command} /></div>
        {code.deep_link ? <a className="btn btn-secondary btn-sm" href={code.deep_link} target="_blank" rel="noopener noreferrer">{mt('tg.open')}</a> : null}
      </div>
    </Notice>
  );
}

function Channels() {
  const org = useOrg();
  const { mt, when, tx, monError } = useMonT();
  const toast = useToast();
  const q = useQuery<{ items: Channel[] }>(`/orgs/${org.orgId}/notifications/channels`);
  const kq = useQuery<Kinds>(`/orgs/${org.orgId}/notifications/kinds`);
  const [edit, setEdit] = useState<Channel | 'new' | null>(null);
  const [code, setCode] = useState<TgCode | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const ro = org.readOnly;
  const test = async (c: Channel) => {
    setBusy(c.id);
    try { await api(`/orgs/${org.orgId}/notifications/channels/${c.id}/test`, { method: 'POST' }); toast(mt('ch.test.ok')); }
    catch (e) { toast(mt('ch.test.fail', { e: monError(e) })); } finally { setBusy(null); q.reload(); }
  };
  const toggle = async (c: Channel) => {
    try { await api(`/orgs/${org.orgId}/notifications/channels/${c.id}`, { method: 'PATCH', body: { enabled: c.status !== 'ACTIVE' } }); q.reload(); }
    catch (e) { toast(monError(e)); }
  };
  const del = async (c: Channel) => { await api(`/orgs/${org.orgId}/notifications/channels/${c.id}`, { method: 'DELETE' }); toast(mt('ch.deleted')); q.reload(); };
  const tgCode = async (c: Channel) => {
    try { setCode((await api<{ telegram: TgCode }>(`/orgs/${org.orgId}/notifications/channels/${c.id}/telegram-code`, { method: 'POST' })).telegram); }
    catch (e) { toast(monError(e)); }
  };
  return (
    <div className="stack">
      {code ? <TgCodeBox code={code} configured={!!kq.data?.telegram.configured} /> : null}
      <Frame flush title={mt('ntf.tab.channels')} sub={mt('ch.writeOnly')} actions={!ro ? <Button variant="primary" size="sm" icon="plus" onClick={() => setEdit('new')}>{mt('ch.add')}</Button> : null}>
        <Loadable q={q}>
          {(d) => d.items.length === 0 ? <Empty icon="inbox" title={mt('ch.empty')} body={mt('ch.empty.body')} /> : (
            <div className="table-wrap">
              <table className="table stack-sm-table">
                <thead><tr><th>{mt('ch.name')}</th><th>{mt('ch.kind')}</th><th>{mt('ch.minSev')}</th><th>{mt('ch.mode')}</th><th /></tr></thead>
                <tbody>
                  {d.items.map((c) => (
                    <tr key={c.id}>
                      <td data-label={mt('ch.name')}>
                        <strong>{c.name}</strong> <Pill tone={ST_TONE[c.status]}>{mt(`ch.st.${c.status}`)}</Pill>
                        <div className="faint">{c.host ?? c.chat_title ?? (typeof c.recipients === 'string' ? mt(`ch.rec.${c.recipients}`) : '')}</div>
                        {c.health.failure_count ? <div className="field-error">{mt('ch.failures', { n: c.health.failure_count })}{c.health.last_error ? ` · ${c.health.last_error}` : ''}</div> : null}
                        {c.health.disabled_reason === 'auto' ? <div className="field-error">{mt('ch.autoDisabled')}</div> : null}
                        {c.health.last_success_at ? <div className="faint">{mt('ch.lastOk', { t: when(c.health.last_success_at) })}</div> : null}
                      </td>
                      <td data-label={mt('ch.kind')}>{c.kind}</td>
                      <td data-label={mt('ch.minSev')}>{tx('sev', c.rule.min_severity)}+</td>
                      <td data-label={mt('ch.mode')}>{mt(`ch.mode.${c.rule.mode}`)}{c.rule.quiet_start !== null ? <div className="faint">🌙 {c.rule.quiet_start}:00–{c.rule.quiet_end}:00</div> : null}</td>
                      <td>
                        {!ro ? (
                          <div className="row-between" style={{ justifyContent: 'flex-end', flexWrap: 'wrap', gap: 6 }}>
                            {c.kind === 'TELEGRAM' && c.status === 'PENDING' ? <Button size="sm" icon="key" onClick={() => tgCode(c)}>{mt('tg.newCode')}</Button> : null}
                            {c.status !== 'PENDING' ? <Button size="sm" icon="upload" busy={busy === c.id} onClick={() => test(c)}>{mt('ch.test')}</Button> : null}
                            {c.status !== 'PENDING' ? <Button size="sm" variant="ghost" onClick={() => toggle(c)}>{c.status === 'ACTIVE' ? mt('ch.disable') : mt('ch.enable')}</Button> : null}
                            <Button size="sm" variant="ghost" icon="settings" aria-label={mt('ch.saved')} onClick={() => setEdit(c)} />
                            <ConfirmButton icon="x" onConfirm={() => del(c)}>{''}</ConfirmButton>
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Loadable>
      </Frame>
      {edit && kq.data ? <ChannelDrawer channel={edit === 'new' ? null : edit} kinds={kq.data} onClose={() => setEdit(null)}
        onSaved={(tg) => { setEdit(null); if (tg) setCode(tg); q.reload(); }} /> : null}
    </div>
  );
}

function ChannelDrawer({ channel, kinds, onClose, onSaved }: { channel: Channel | null; kinds: Kinds; onClose: () => void; onSaved: (tg?: TgCode) => void }) {
  const org = useOrg();
  const { mt, tx, monError } = useMonT();
  const toast = useToast();
  const [kind, setKind] = useState<ChKind>(channel?.kind ?? 'EMAIL');
  const [name, setName] = useState(channel?.name ?? '');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [recipients, setRecipients] = useState<string>(typeof channel?.recipients === 'string' ? channel.recipients : 'ADMINS');
  const [evKinds, setEvKinds] = useState<string[]>(channel?.rule.kinds ?? []);
  const [minSev, setMinSev] = useState<Severity>(channel?.rule.min_severity ?? 'HIGH');
  const [mode, setMode] = useState(channel?.rule.mode ?? 'IMMEDIATE');
  const [digestHour, setDigestHour] = useState(channel?.rule.digest_hour ?? 8);
  const [quiet, setQuiet] = useState(channel?.rule.quiet_start != null);
  const [qs_, setQs] = useState(channel?.rule.quiet_start ?? 22);
  const [qe, setQe] = useState(channel?.rule.quiet_end ?? 6);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const urlKind = ['WEBHOOK', 'SLACK', 'TEAMS', 'DISCORD'].includes(kind);
  const hours = Array.from({ length: 24 }, (_, h) => h);
  const save = async () => {
    setBusy(true); setErr(null);
    const body: Record<string, unknown> = {
      name, kinds: evKinds, min_severity: minSev, mode, digest_hour: digestHour,
      quiet_start: quiet ? qs_ : null, quiet_end: quiet ? qe : null,
      ...(urlKind && url ? { url } : {}), ...(kind === 'WEBHOOK' && secret ? { secret } : {}), ...(kind === 'EMAIL' ? { recipients } : {}),
    };
    try {
      if (channel) { await api(`/orgs/${org.orgId}/notifications/channels/${channel.id}`, { method: 'PATCH', body }); toast(mt('ch.saved')); onSaved(); }
      else {
        const r = await api<{ telegram?: TgCode }>(`/orgs/${org.orgId}/notifications/channels`, { body: { ...body, kind } });
        toast(mt('ch.created')); onSaved(r.telegram);
      }
    } catch (e) { setErr(monError(e)); } finally { setBusy(false); }
  };
  return (
    <Drawer open wide onClose={onClose} title={channel ? channel.name : mt('ch.add')}
      footer={<><span /><Button variant="primary" busy={busy} disabled={!name || (!channel && urlKind && !url) || (!channel && kind === 'WEBHOOK' && secret.length < 16)} onClick={save}>{mt('mon.save')}</Button></>}>
      <div className="stack">
        {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
        {!channel ? (
          <Field label={mt('ch.kind')} htmlFor="ch-kind">
            <select id="ch-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value as ChKind)} data-autofocus>
              {kinds.channel_kinds.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </Field>
        ) : null}
        {kind === 'TELEGRAM' && !kinds.telegram.configured ? <Notice tone="warn" icon="alert">{mt('tg.notConfigured')}</Notice> : null}
        <Field label={mt('ch.name')} htmlFor="ch-name"><input id="ch-name" className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>
        {urlKind ? <Field label={mt('ch.url')} htmlFor="ch-url" help={channel ? mt('ch.secret.keep') : mt('ch.writeOnly')}>
          <input id="ch-url" className="input" type="url" inputMode="url" autoComplete="off" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} />
        </Field> : null}
        {kind === 'WEBHOOK' ? <Field label={mt('ch.secret')} htmlFor="ch-secret" help={channel ? mt('ch.secret.keep') : undefined}>
          <input id="ch-secret" className="input" type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} />
        </Field> : null}
        {kind === 'EMAIL' ? <Field label={mt('ch.recipients')} htmlFor="ch-rec">
          <select id="ch-rec" className="select" value={recipients} onChange={(e) => setRecipients(e.target.value)}>
            <option value="ADMINS">{mt('ch.rec.ADMINS')}</option><option value="MEMBERS">{mt('ch.rec.MEMBERS')}</option>
          </select>
        </Field> : null}
        <Field label={mt('ch.minSev')} htmlFor="ch-sev">
          <select id="ch-sev" className="select" value={minSev} onChange={(e) => setMinSev(e.target.value as Severity)}>
            {SEVERITIES.map((s) => <option key={s} value={s}>{tx('sev', s)}+</option>)}
          </select>
        </Field>
        <fieldset className="fieldset">
          <legend>{mt('ch.kinds')}</legend>
          <label><input type="checkbox" checked={evKinds.length === 0} onChange={() => setEvKinds([])} /> {mt('ch.kinds.all')}</label>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 4 }}>
            {kinds.kinds.map((k) => (
              <label key={k} className="num"><input type="checkbox" checked={evKinds.includes(k)}
                onChange={(e) => setEvKinds((v) => (e.target.checked ? [...v, k] : v.filter((x) => x !== k)))} /> {k}</label>
            ))}
          </div>
        </fieldset>
        <Field label={mt('ch.mode')} htmlFor="ch-mode">
          <select id="ch-mode" className="select" value={mode} onChange={(e) => setMode(e.target.value as 'IMMEDIATE' | 'DIGEST')}>
            <option value="IMMEDIATE">{mt('ch.mode.IMMEDIATE')}</option><option value="DIGEST">{mt('ch.mode.DIGEST')}</option>
          </select>
        </Field>
        {mode === 'DIGEST' ? <Field label={mt('ch.digestHour')} htmlFor="ch-dh">
          <select id="ch-dh" className="select" value={digestHour} onChange={(e) => setDigestHour(Number(e.target.value))}>{hours.map((h) => <option key={h} value={h}>{h}:00</option>)}</select>
        </Field> : null}
        <Switch checked={quiet} onChange={setQuiet} label={mt('ch.quiet')} />
        {quiet ? (
          <div className="row-between" style={{ justifyContent: 'flex-start' }}>
            <select aria-label="start" className="select select-sm" value={qs_} onChange={(e) => setQs(Number(e.target.value))}>{hours.map((h) => <option key={h} value={h}>{h}:00</option>)}</select>
            <span>–</span>
            <select aria-label="end" className="select select-sm" value={qe} onChange={(e) => setQe(Number(e.target.value))}>{hours.map((h) => <option key={h} value={h}>{h}:00</option>)}</select>
            <span className="faint">Asia/Ho_Chi_Minh</span>
          </div>
        ) : null}
      </div>
    </Drawer>
  );
}

/** 0014: the interactive bot needs a secret key issued by the NoosPire platform admin; an org admin enters it here. */
interface BotAccess { state: 'NONE' | 'ISSUED' | 'ACTIVE' | 'REVOKED'; key_prefix: string | null; activated_at: string | null }
const BOT_TONE: Record<BotAccess['state'], Tone> = { NONE: 'neutral', ISSUED: 'wait', ACTIVE: 'ok', REVOKED: 'bad' };
function BotAccessBox() {
  const org = useOrg();
  const { mt, when, monError } = useMonT();
  const toast = useToast();
  const q = useQuery<{ access: BotAccess }>(`/orgs/${org.orgId}/notifications/bot-access`);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const canManage = org.can(INTEGRATION_MANAGE) && !org.readOnly;
  const activate = async () => {
    setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/notifications/bot-access/activate`, { body: { key: key.trim() } });
      setKey(''); toast(mt('bot.activated')); q.reload();
    } catch (e) { setErr(monError(e)); } finally { setBusy(false); }
  };
  return (
    <Frame title={mt('bot.title')} sub={mt('bot.lede')}>
      <Loadable q={q} rows={2}>
        {({ access: a }) => (
          <div className="stack">
            <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <Pill tone={BOT_TONE[a.state]}>{mt(`bot.state.${a.state}`)}</Pill>
              {a.state === 'ACTIVE' && a.activated_at ? <span className="faint">{mt('bot.since', { t: when(a.activated_at) })}</span> : null}
            </div>
            {a.state !== 'ACTIVE' && canManage ? (
              <form className="stack-sm" onSubmit={(e) => { e.preventDefault(); void activate(); }}>
                <Field label={mt('bot.keyLabel')} help={mt('bot.keyHelp')} htmlFor="bot-key">
                  <input id="bot-key" className="input mono" autoComplete="off" spellCheck={false} placeholder="nbk_…" value={key} onChange={(e) => setKey(e.target.value)} />
                </Field>
                {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
                <div><Button type="submit" variant="primary" icon="key" busy={busy} disabled={!key.trim()}>{mt('bot.activate')}</Button></div>
              </form>
            ) : a.state !== 'ACTIVE' ? <p className="faint">{mt('bot.askAdmin')}</p> : null}
          </div>
        )}
      </Loadable>
    </Frame>
  );
}

function MyTelegram() {
  const { mt, when, monError } = useMonT();
  const toast = useToast();
  const q = useQuery<{ items: { chat_ref: string; chat_type: string; active_org_name: string | null; last_seen_at: string | null; created_at: string }[] }>('/integrations/telegram/chats');
  const [code, setCode] = useState<TgCode | null>(null);
  const [configured, setConfigured] = useState(true);
  const create = async () => {
    try { const r = await api<{ telegram: TgCode & { configured: boolean } }>('/integrations/telegram/link-code', { method: 'POST' }); setCode(r.telegram); setConfigured(r.telegram.configured); }
    catch (e) { toast(monError(e)); }
  };
  const unlink = async (ref: string) => { await api(`/integrations/telegram/chats/${ref}`, { method: 'DELETE' }); toast(mt('tg.unlinked')); q.reload(); };
  return (
    <Frame title={mt('ntf.tab.telegram')} sub={mt('tg.me.lede')} actions={<Button variant="primary" size="sm" icon="key" onClick={create}>{mt('tg.newCode')}</Button>}>
      <div className="stack">
        {code ? <TgCodeBox code={code} configured={configured} /> : null}
        <strong>{mt('tg.chats')}</strong>
        <Loadable q={q}>
          {(d) => d.items.length === 0 ? <p className="faint">{mt('tg.chats.empty')}</p> : (
            <ul className="stack-sm" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {d.items.map((c) => (
                <li key={c.chat_ref} className="row-between">
                  <span>Telegram · {c.chat_type}{c.active_org_name ? <span className="faint"> · {mt('tg.activeOrg', { o: c.active_org_name })}</span> : null}
                    <div className="faint">{mt('tg.lastSeen', { t: when(c.last_seen_at ?? c.created_at) })}</div></span>
                  <ConfirmButton icon="x" onConfirm={() => unlink(c.chat_ref)}>{mt('tg.unlink')}</ConfirmButton>
                </li>
              ))}
            </ul>
          )}
        </Loadable>
      </div>
    </Frame>
  );
}

/** TopBar bell: unread count (polled every 60 s) + a small popover with the latest unread events. */
export function NotificationBell() {
  const org = useOrg();
  // Remount when the identity changes so unread events and pending requests cannot
  // carry over into another organization's menu.
  return org.can('finding.read') ? <NotificationBellMenu key={`${org.orgId}:${org.userId}`} /> : null;
}

function NotificationBellMenu() {
  const org = useOrg();
  const { mt, when, lang, monError } = useMonT();
  const toast = useToast();
  const href = useOrgHref();
  const navigate = useNavigate();
  const count = useQuery<{ unread: number }>(`/orgs/${org.orgId}/notifications/unread-count`);
  const n = count.data?.unread ?? 0;
  const bellLabel = count.data ? mt('ntf.bell', { n }) : mt('ntf.title');
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Ev[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const readController = useRef<AbortController | null>(null);
  const menuId = useId();
  useEffect(() => {
    const ctl = new AbortController();
    readController.current = ctl;
    const tick = () => { if (document.visibilityState === 'visible') count.reload(); };
    const h = window.setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    return () => { ctl.abort(); window.clearInterval(h); document.removeEventListener('visibilitychange', tick); };
  }, [count.reload]);
  useEffect(() => {
    if (!open) return;
    const ctl = new AbortController();
    setItems([]); setLoading(true); setFailed(false);
    void api<EvPage>(`/orgs/${org.orgId}/notifications${qs({ unread: true, size: 6 })}`, { signal: ctl.signal }).then(
      (r) => { if (!ctl.signal.aborted) { setItems(r.items); setLoading(false); } },
      () => { if (!ctl.signal.aborted) { setFailed(true); setLoading(false); } },
    );
    ref.current?.querySelector<HTMLElement>('[role="menu"]')?.focus();
    const onDoc = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setOpen(false); ref.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus(); }
    };
    document.addEventListener('pointerdown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { ctl.abort(); document.removeEventListener('pointerdown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open, org.orgId]);
  const go = async (e: Ev) => {
    setOpen(false);
    ref.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus();
    const to = evLink(e, href);
    if (to) navigate(to);
    const ctl = readController.current;
    if (org.readOnly || !ctl) return;
    try {
      await api(`/orgs/${org.orgId}/notifications/read`, { body: { ids: [e.id] }, signal: ctl.signal });
      if (!ctl.signal.aborted) count.reload();
    } catch (error) {
      if (!ctl.signal.aborted) toast(monError(error), 'bad');
    }
  };
  return (
    <div className="menu-wrap" ref={ref} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
    }}>
      <Button variant="ghost" size="sm" icon="bell" aria-haspopup="menu" aria-controls={open ? menuId : undefined} aria-expanded={open} aria-label={bellLabel} title={bellLabel} onClick={() => setOpen((o) => !o)} onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); }
      }}>
        {n > 0 ? <span className="notification-count num" aria-hidden="true">{n > 99 ? '99+' : n}</span> : null}
      </Button>
      {open ? (
        <div className="menu notification-menu" role="menu" id={menuId} tabIndex={-1} aria-label={mt('ntf.title')} onKeyDown={(event) => {
          if (event.key === 'Tab') {
            ref.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus();
            setOpen(false);
            return;
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : event.key === 'ArrowDown' ? (at + 1) % buttons.length : at < 0 ? buttons.length - 1 : (at - 1 + buttons.length) % buttons.length;
          buttons[next]?.focus();
          buttons[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }}>
          <div className="menu-head"><strong>{mt('ntf.title')}</strong></div>
          <div className="notification-list" aria-busy={loading}>
          {loading || failed || items.length === 0 ? <div className="notification-empty" role="status">{mt(loading ? 'ntf.loading' : failed ? 'ntf.failed' : 'ntf.empty')}</div> : items.map((e) => (
            <button key={e.id} className="notification-item" type="button" role="menuitem" tabIndex={-1} onClick={() => go(e)}>
              <span className="notification-meta"><SevChip sev={e.severity} /><time className="faint num" dateTime={e.created_at}>{when(e.created_at)}</time></span>
              <span className="notification-title">{lang === 'en' && e.title_en ? e.title_en : e.title}</span>
            </button>
          ))}
          </div>
          <button className="notification-footer" type="button" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); navigate(href('notifications')); }}><Icon name="inbox" />{mt('ntf.viewAll')}</button>
        </div>
      ) : null}
    </div>
  );
}
