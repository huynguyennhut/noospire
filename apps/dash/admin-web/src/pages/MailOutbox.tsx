// OWNER: identity (round 3). Dev mail outbox (SUPERADMIN): tokens masked server-side.
import { Fragment, useId, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button, Empty, Field, Forbidden, Frame, Loadable, Notice, PageHead, Pager, Pill, useDocTitle, useToast, type Tone } from '../components/ui';
import { Link } from 'react-router-dom';
import { useI18n } from '../i18n';
import { useSession } from '../lib/session';
import { api, qs, useQuery, type Page } from '../lib/api';

interface Mail { id: string; to_email: string; template: string; subject: string; body_text: string; status: string; error: string | null; created_at: string; sent_at: string | null }
const SIZE = 25;
const TONE: Record<string, Tone> = { QUEUED: 'wait', SENT: 'ok', FAILED: 'bad', SUPPRESSED: 'neutral' };

export function MailOutboxPage() {
  useDocTitle('mail.title');
  const { t, tx, fmtDateTime, lang, errorText } = useI18n();
  const toast = useToast();
  const [resending, setResending] = useState<string | null>(null);
  const { canMutate } = useSession();
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get('page')) || 1);
  const status = params.get('status') ?? '';
  const [draft, setDraft] = useState(params.get('q') ?? '');
  const [open, setOpen] = useState<string | null>(null);
  const sid = useId(), qid = useId();
  const q = useQuery<Page<Mail> & { provider?: string }>(canMutate ? '/admin/mail-outbox' + qs({ status, q: params.get('q'), page, size: SIZE }) : null);
  if (!canMutate) return <><PageHead title={t('mail.title')} /><Frame><Forbidden /></Frame></>;
  const resend = async (id: string) => {
    setResending(id);
    try { const r = await api<{ status: string; error: string | null }>(`/admin/mail-outbox/${encodeURIComponent(id)}/resend`, { body: {} }); toast(`${r.status}${r.error ? ` — ${r.error}` : ''}`, r.status === 'FAILED' ? 'bad' : undefined); q.reload(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setResending(null); }
  };
  const setParam = (k: string, v: string) => { const n = new URLSearchParams(params); if (v) n.set(k, v); else n.delete(k); n.delete('page'); setParams(n); };

  return (
    <>
      <PageHead title={t('mail.title')} lede={t('mail.lede')} actions={<Link className="btn btn-secondary btn-sm" to="/platform">{lang === 'en' ? 'Mail settings' : 'Cấu hình mail'}</Link>} />
      <form className="filters-grid" role="search" onSubmit={(e) => { e.preventDefault(); setParam('q', draft.trim()); }}>
        <Field label={t('common.status')} htmlFor={sid}>
          <select id={sid} className="select select-sm" style={{ width: '100%' }} value={status} onChange={(e) => setParam('status', e.target.value)}>
            <option value="">{t('common.all')}</option>
            {['QUEUED', 'SENT', 'FAILED', 'SUPPRESSED'].map((s) => <option key={s} value={s}>{tx('mail.st', s)}</option>)}
          </select>
        </Field>
        <Field label={t('common.search')} htmlFor={qid}>
          <input id={qid} className="input input-sm" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={t('mail.to')} />
        </Field>
        <div className="btn-row"><Button size="sm" type="submit" icon="search">{t('common.search')}</Button></div>
      </form>
      <Frame flush>
        <Loadable q={q} rows={8}>
          {(d) => (
            <>
              {d.provider === 'outbox' ? <div className="pad-sm"><Notice tone="neutral" icon="inbox">{t('mail.providerOutbox')}</Notice></div> : d.provider ? <div className="pad-sm small faint">{t('mail.provider', { p: d.provider })}</div> : null}
              {d.items.length === 0 ? <Empty icon="inbox" title={t('mail.empty')} /> : (
                <>
                  <div className="table-wrap">
                    <table className="table stack-sm-table">
                      <thead><tr>
                        <th scope="col">{t('common.time')}</th>
                        <th scope="col">{t('mail.to')}</th>
                        <th scope="col">{t('mail.template')}</th>
                        <th scope="col">{t('mail.subject')}</th>
                        <th scope="col">{t('common.status')}</th>
                        <th scope="col"><span className="sr-only">{t('common.actions')}</span></th>
                      </tr></thead>
                      <tbody>
                        {d.items.map((m) => (
                          <Fragment key={m.id}>
                            <tr>
                              <td className="nowrap num small">{fmtDateTime(m.created_at)}</td>
                              <td data-label={t('mail.to')} className="small break">{m.to_email}</td>
                              <td data-label={t('mail.template')} className="small">{tx('mail.tpl', m.template)}</td>
                              <td data-label={t('mail.subject')} className="small">{m.subject}</td>
                              <td data-label={t('common.status')}><Pill tone={TONE[m.status] ?? 'neutral'}>{tx('mail.st', m.status)}</Pill>{m.error ? <div className="small faint break">{m.error}</div> : null}</td>
                              <td><div className="row" style={{ gap: 4 }}>
                                <Button size="sm" variant="ghost" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>{open === m.id ? t('mail.hide') : t('mail.show')}</Button>
                                {m.status === 'QUEUED' || m.status === 'FAILED' ? <Button size="sm" icon="send" busy={resending === m.id} onClick={() => void resend(m.id)}>{lang === 'en' ? 'Send' : 'Gửi'}</Button> : null}
                              </div></td>
                            </tr>
                            {open === m.id ? <tr className="mail-body-row"><td colSpan={6}><pre className="mail-body">{m.body_text}</pre></td></tr> : null}
                          </Fragment>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Pager page={d.page ?? page} size={d.size ?? SIZE} total={d.total ?? d.items.length} onPage={(p) => { const n = new URLSearchParams(params); n.set('page', String(p)); setParams(n); }} />
                </>
              )}
            </>
          )}
        </Loadable>
      </Frame>
    </>
  );
}
