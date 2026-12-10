import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button, Empty, ErrorState, Field, FormError, Frame, Loadable, PageHead, Pager, Pill, Segmented, Skeleton, useDocTitle, useToast } from '../components/ui';
import { Guard, ReasonDialog, type ReasonRequest } from '../components/admin';
import { useI18n } from '../i18n';
import { api, asList, qs, useQuery, type Page } from '../lib/api';
import { useSession } from '../lib/session';
import type { AdminRole, PlatformAdminRow, UserRow } from '../lib/types';

const SIZE = 25;

function AdminsFrame({ onChanged }: { onChanged: () => void }) {
  const { t, tx, fmtDate } = useI18n();
  const { admin, canMutate } = useSession();
  const dis = !canMutate;
  const toast = useToast();
  const q = useQuery<Page<PlatformAdminRow> | PlatformAdminRow[]>('/admin/users/admins');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AdminRole>('SUPPORT');
  const [err, setErr] = useState<unknown>(null);
  const [req, setReq] = useState<ReasonRequest | null>(null);
  const eid = useId(), rid = useId();

  const grant = (e: FormEvent) => {
    e.preventDefault();
    const em = email.trim().toLowerCase();
    if (!em) return;
    setErr(null);
    setReq({
      title: t('user.grant') + ` · ${em}`,
      body: `${t('user.grantRole')}: ${tx('arole', role)}`,
      mode: 'note',
      confirmLabel: t('user.grant'),
      run: async (reason) => {
        try {
          await api('/admin/users/admins', { body: { email: em, role, ...(reason ? { reason } : {}) } });
        } catch (x) { setErr(x); throw x; }
        toast(t('user.granted', { role: tx('arole', role), email: em }));
        setEmail('');
        q.reload(); onChanged();
      },
    });
  };

  const revoke = (a: PlatformAdminRow) => setReq({
    title: `${t('user.revokeAdmin')} · ${a.name}`,
    body: `${a.email} · ${tx('arole', a.role)}`,
    mode: 'note',
    danger: true,
    confirmLabel: t('user.revokeAdmin'),
    run: async (reason) => {
      await api(`/admin/users/admins/${encodeURIComponent(a.user_id)}`, { method: 'DELETE', body: reason ? { reason } : {} });
      toast(t('user.revokedAdmin', { name: a.name }));
      q.reload(); onChanged();
    },
  });

  return (
    <Frame title={t('user.admins')} sub={t('user.adminsSub')} flush>
      <Loadable q={q} rows={3}>
        {(d) => {
          const items = asList(d);
          return items.length === 0 ? <Empty icon="shield" title={t('user.adminsEmpty')} /> : (
            <ul className="list">
              {items.map((a) => (
                <li key={a.user_id} className="list-row">
                  <div className="min0 grow">
                    <div className="row-title">{a.name}{a.user_id === admin?.id ? <span className="faint small"> ({t('common.you')})</span> : null}</div>
                    <div className="row-sub">
                      <span className="break">{a.email}</span>
                      {a.created_at ? <span>{t('user.since', { t: fmtDate(a.created_at) })}</span> : null}
                    </div>
                  </div>
                  <span className="tag mono">{tx('arole', a.role)}</span>
                  {a.disabled_at ? <Pill tone="bad">{t('user.disabled')}</Pill> : null}
                  {a.user_id !== admin?.id ? (
                    <Guard>{(dis) => <Button size="sm" variant="ghost" icon="x" disabled={dis} onClick={() => revoke(a)}>{t('user.revokeAdmin')}</Button>}</Guard>
                  ) : null}
                </li>
              ))}
            </ul>
          );
        }}
      </Loadable>
      {(
          <form className="grant-form" onSubmit={grant} noValidate>
            <Field label={t('user.grantEmail')} htmlFor={eid}>
              <input id={eid} className="input" type="email" autoComplete="off" value={email} disabled={dis} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            <Field label={t('user.grantRole')} htmlFor={rid}>
              <select id={rid} className="select" value={role} disabled={dis} onChange={(e) => setRole(e.target.value as AdminRole)}>
                <option value="SUPPORT">SUPPORT</option>
                <option value="SUPERADMIN">SUPERADMIN</option>
              </select>
            </Field>
            <Button type="submit" variant="primary" icon="plus" disabled={dis || !email.trim()} title={dis ? t('app.readonlyHint') : undefined}>{t('user.grant')}</Button>
            {dis ? <p className="small faint" style={{ gridColumn: '1 / -1' }}>{t('app.readonlyHint')}</p> : null}
          </form>
      )}
      {err ? <div style={{ padding: '0 18px 14px' }}><FormError error={err} /></div> : null}
      <ReasonDialog req={req} onClose={() => setReq(null)} />
    </Frame>
  );
}

export function UsersPage() {
  useDocTitle('nav.users');
  const { t, tx, fmtRelative, fmtDateTime, fmtDate } = useI18n();
  const { admin } = useSession();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const qParam = params.get('q') ?? '';
  const disabled = (params.get('disabled') ?? '') as '' | 'true' | 'false';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const [search, setSearch] = useState(qParam);
  useEffect(() => setSearch(qParam), [qParam]);
  const [req, setReq] = useState<ReasonRequest | null>(null);
  const sid = useId();

  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v); else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n);
  };
  const q = useQuery<Page<UserRow>>('/admin/users' + qs({ q: qParam, disabled, page, size: SIZE }));

  const action = (kind: 'disable' | 'enable' | 'revoke' | 'verifyEmail', u: UserRow) => setReq({
    title: t(`user.${kind}Title`, { name: u.name }),
    body: t(`user.${kind}Body`),
    mode: kind === 'disable' || kind === 'verifyEmail' ? 'reason' : 'note',
    danger: kind === 'disable' || kind === 'revoke',
    confirmLabel: t(`user.${kind}`),
    run: async (reason) => {
      const path = kind === 'revoke' ? 'revoke-sessions' : kind === 'verifyEmail' ? 'verify-email' : kind;
      await api(`/admin/users/${encodeURIComponent(u.id)}/${path}`, { body: reason ? { reason } : {} });
      toast(t(`user.done.${kind}`, { name: u.name }));
      q.reload();
    },
  });

  return (
    <>
      <PageHead title={t('user.title')} lede={t('user.lede')} />
      <div className="stack-lg">
        <div>
          <form className="toolbar" role="search" onSubmit={(e) => { e.preventDefault(); set('q', search.trim()); }}>
            <label htmlFor={sid} className="sr-only">{t('user.search')}</label>
            <input id={sid} className="input input-sm search" type="search" placeholder={t('user.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
            <Button size="sm" type="submit" icon="search">{t('common.search')}</Button>
            <Segmented
              label={t('user.filter')}
              value={disabled}
              onChange={(v) => set('disabled', v)}
              options={[{ value: '', label: t('common.all') }, { value: 'false', label: t('user.active') }, { value: 'true', label: t('user.disabled') }]}
            />
          </form>
          <Frame flush>
            {q.data === undefined && q.error ? <ErrorState error={q.error} onRetry={q.reload} /> : q.data === undefined ? <Skeleton rows={8} /> : q.data.items.length === 0 ? (
              <Empty icon="users" title={t('user.empty')} body={t('user.emptyBody')} />
            ) : (
              <>
                <div className="table-wrap">
                  <table className="table stack-sm-table">
                    <thead><tr>
                      <th scope="col">{t('common.name')}</th>
                      <th scope="col">{t('user.orgs')}</th>
                      <th scope="col">{t('common.status')}</th>
                      <th scope="col">{t('user.lastSeen')}</th>
                      <th scope="col" className="r">{t('common.actions')}</th>
                    </tr></thead>
                    <tbody>
                      {q.data.items.map((u) => {
                        const self = u.id === admin?.id;
                        return (
                          <tr key={u.id}>
                            <td>
                              <div className="row-title">{u.name}{self ? <span className="faint small"> ({t('common.you')})</span> : null}</div>
                              <div className="row-sub">
                                <span className="break">{u.email}</span>
                                <span title={fmtDateTime(u.created_at)}>{fmtDate(u.created_at)}</span>
                                {u.platform_role ? <span className="tag mono">{tx('arole', u.platform_role)}</span> : u.is_platform_admin ? <span className="tag">{t('user.platformAdmin')}</span> : null}
                              </div>
                            </td>
                            <td data-label={t('user.orgs')}>
                              {u.orgs?.length ? (
                                <div className="stack-sm" style={{ gap: 2 }}>
                                  {u.orgs.map((o) => (
                                    <span key={o.id} className="small"><Link to={`/orgs/${encodeURIComponent(o.id)}`}>{o.name}</Link> <span className="faint">· {tx('role', o.role)}</span></span>
                                  ))}
                                </div>
                              ) : <span className="faint">—</span>}
                            </td>
                            <td data-label={t('common.status')}>
                              {u.disabled_at ? <Pill tone="bad">{t('user.disabled')}</Pill> : <Pill tone="ok">{t('user.active')}</Pill>}
                              {u.email_unverified ? <> <Pill tone="wait">{t('user.emailUnverified')}</Pill></> : null}
                            </td>
                            <td data-label={t('user.lastSeen')}><span title={fmtDateTime(u.last_seen_at)}>{fmtRelative(u.last_seen_at)}</span></td>
                            <td className="r">
                              {self ? <span className="faint small">—</span> : (
                                <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                                  {u.disabled_at
                                    ? <Guard>{(dis) => <Button size="sm" icon="check" disabled={dis} onClick={() => action('enable', u)}>{t('user.enable')}</Button>}</Guard>
                                    : <Guard>{(dis) => <Button size="sm" variant="danger" icon="lock" disabled={dis} onClick={() => action('disable', u)}>{t('user.disable')}</Button>}</Guard>}
                                  {u.email_unverified ? <Guard>{(dis) => <Button size="sm" icon="check" disabled={dis} onClick={() => action('verifyEmail', u)}>{t('user.verifyEmail')}</Button>}</Guard> : null}
                                  <Guard>{(dis) => <Button size="sm" variant="ghost" icon="logout" disabled={dis} onClick={() => action('revoke', u)}>{t('user.revoke')}</Button>}</Guard>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Pager page={q.data.page ?? page} size={q.data.size ?? SIZE} total={q.data.total ?? q.data.items.length} onPage={(p) => set('page', String(p))} />
              </>
            )}
          </Frame>
        </div>
        <AdminsFrame onChanged={q.reload} />
      </div>
      <ReasonDialog req={req} onClose={() => setReq(null)} />
    </>
  );
}
