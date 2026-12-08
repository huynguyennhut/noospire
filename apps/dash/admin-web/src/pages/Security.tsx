// OWNER: identity (round 3). Admin account security: password change, TOTP status + new recovery
// codes, passkeys (add / remove). Sensitive actions go through the step-up dialog automatically.
import { useId, useState, type FormEvent } from 'react';
import { Button, ConfirmButton, Empty, Field, Frame, Loadable, Notice, PageHead, Pill, useDocTitle, useToast } from '../components/ui';
import { useI18n } from '../i18n';
import { useSession } from '../lib/session';
import { api, ApiError, useQuery } from '../lib/api';
import { passkeySupported, registerPasskey } from '../lib/passkey';
import { RecoveryCodes } from './Mfa';

interface Passkey { id: string; name: string | null; created_at: string; last_used_at: string | null }

function PasswordForm() {
  const { t, errorText } = useI18n();
  const toast = useToast();
  const [cur, setCur] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const a = useId(), b = useId(), c = useId();
  const short = pw.length > 0 && pw.length < 12;
  const mismatch = pw2.length > 0 && pw !== pw2;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api('/auth/password/change', { body: { current: cur, new: pw } });
      setCur(''); setPw(''); setPw2(''); toast(t('sec.pw.saved'));
    } catch (x) { setErr(x); } finally { setBusy(false); }
  };
  return (
    <form className="stack" onSubmit={submit} noValidate>
      <Field label={t('sec.pw.current')} htmlFor={a} error={err instanceof ApiError && err.code === 'invalid_password' ? t('err.invalid_password') : undefined}>
        <input id={a} className="input" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
      </Field>
      <div className="form-grid">
        <Field label={t('sec.pw.new')} help={t('sec.pw.new.help')} htmlFor={b} error={short ? t('sec.pw.short') : undefined}>
          <input id={b} className="input" type="password" autoComplete="new-password" minLength={12} value={pw} onChange={(e) => setPw(e.target.value)} />
        </Field>
        <Field label={t('sec.pw.new2')} htmlFor={c} error={mismatch ? t('sec.pw.mismatch') : undefined}>
          <input id={c} className="input" type="password" autoComplete="new-password" minLength={12} value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </Field>
      </div>
      {err && !(err instanceof ApiError && err.code === 'invalid_password') ? <Notice tone="bad" icon="alert"><span role="alert">{errorText(err)}</span></Notice> : null}
      <div><Button type="submit" variant="primary" busy={busy} disabled={!cur || pw.length < 12 || pw !== pw2}>{t('sec.pw.submit')}</Button></div>
    </form>
  );
}

export function SecurityPage() {
  useDocTitle('sec.title');
  const { t, errorText, fmtDateTime, fmtRelative } = useI18n();
  const { mfa, refresh } = useSession();
  const toast = useToast();
  const pk = useQuery<{ items: Passkey[] }>('/auth/passkeys');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [pkName, setPkName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const nid = useId();

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null);
    try { await fn(); } catch (x) { setErr(x); } finally { setBusy(null); }
  };
  const regen = () => run('regen', async () => {
    const r = await api<{ recovery_codes: string[] }>('/auth/mfa/recovery-codes', { body: {} });
    setCodes(r.recovery_codes); await refresh();
  });
  const addPk = () => run('add', async () => { await registerPasskey(pkName); setPkName(''); toast(t('sec.pk.added')); pk.reload(); await refresh(); });
  const removePk = (id: string) => run(`rm:${id}`, async () => { await api(`/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast(t('sec.pk.removed')); pk.reload(); await refresh(); });

  return (
    <>
      <PageHead title={t('sec.title')} lede={t('sec.lede')} />
      {err ? <Notice tone="bad" icon="alert"><span role="alert">{errorText(err)}</span></Notice> : null}
      <div className="stack-lg">
        <Frame title={t('sec.totp.title')} actions={mfa ? <Pill tone={mfa.totp_enabled ? 'ok' : 'bad'}>{mfa.totp_enabled ? t('sec.totp.on') : t('sec.totp.off')}</Pill> : null}>
          {codes ? <RecoveryCodes codes={codes} onDone={() => setCodes(null)} /> : (
            <div className="stack">
              {mfa?.totp_enabled ? <p className="muted">{t('sec.totp.recoveryLeft', { n: mfa.recovery_codes_left })}</p> : null}
              {mfa?.optional ? <Notice tone="warn" icon="info">{t('mfa.optionalNote')}</Notice> : null}
              {mfa?.totp_enabled ? (
                <div className="btn-row">
                  <ConfirmButton icon="refresh" busy={busy === 'regen'} onConfirm={regen}>{t('sec.totp.regen')}</ConfirmButton>
                  <span className="small faint">{t('sec.totp.regenNote')}</span>
                </div>
              ) : <a className="btn btn-primary" href="/mfa">{t('mfa.enroll.title')}</a>}
            </div>
          )}
        </Frame>

        <Frame title={t('sec.pk.title')} sub={t('sec.pk.lede')}>
          <div className="stack">
            <Loadable q={pk} rows={2}>
              {(d) => d.items.length === 0 ? <Empty icon="key" title={t('sec.pk.empty')} /> : (
                <ul className="pk-list">
                  {d.items.map((p) => (
                    <li key={p.id}>
                      <div className="grow min0">
                        <strong>{p.name || 'Passkey'}</strong>
                        <div className="small faint">{t('common.created')}: {fmtDateTime(p.created_at)} · {t('sec.pk.lastUsed')}: {fmtRelative(p.last_used_at)}</div>
                      </div>
                      <ConfirmButton icon="x" busy={busy === `rm:${p.id}`} onConfirm={() => void removePk(p.id)}>{t('sec.pk.remove')}</ConfirmButton>
                    </li>
                  ))}
                </ul>
              )}
            </Loadable>
            {passkeySupported() ? (
              <div className="pk-add">
                <Field label={t('sec.pk.name')} htmlFor={nid}>
                  <input id={nid} className="input input-sm" maxLength={60} placeholder={t('sec.pk.namePh')} value={pkName} onChange={(e) => setPkName(e.target.value)} />
                </Field>
                <Button icon="plus" busy={busy === 'add'} onClick={addPk}>{t('sec.pk.add')}</Button>
              </div>
            ) : <Notice tone="neutral" icon="info">{t('err.passkey_unsupported')}</Notice>}
          </div>
        </Frame>

        <Frame title={t('sec.pw.title')}><PasswordForm /></Frame>
      </div>
    </>
  );
}
