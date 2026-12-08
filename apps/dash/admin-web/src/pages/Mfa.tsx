// OWNER: identity (round 3). Mandatory admin MFA: TOTP enrolment (QR rendered locally), verification
// with TOTP / passkey / recovery code, and the one-time recovery code display.
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Field, Notice, Skeleton } from '../components/ui';
import { EnvBadge } from '../components/admin';
import { Icon } from '../components/icons';
import { ThemeLangControls } from '../components/Shell';
import { useI18n } from '../i18n';
import { useSession } from '../lib/session';
import { api } from '../lib/api';
import { encodeQr, qrSvgPath } from '../lib/qr';
import { passkeyLogin, passkeySupported } from '../lib/passkey';

export function AdminAuthFrame({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const { env } = useSession();
  return (
    <div className="auth admin-auth">
      <aside className="auth-side">
        <div className="stack">
          <div className="wordmark" style={{ padding: 0 }}>
            <img src="/brand/logo-white-emblem.png" alt="" className="brand-mark" width="30" height="25" />
            <span>NOOSPIRE</span>
          </div>
          <div className="plane-card">
            <div className="plane-label"><Icon name="shield" />{t('app.plane')}</div>
            <EnvBadge env={env} />
          </div>
        </div>
        <div>
          <p className="auth-claim">{t('mfa.title')}</p>
          <p className="muted">{t('mfa.enroll.lede')}</p>
        </div>
        <p className="small faint">{t('login.sideNote')}</p>
      </aside>
      <main className="auth-main" id="main">
        <div className="auth-tools"><EnvBadge env={env} compact /><ThemeLangControls /></div>
        <div className="auth-form">{children}</div>
      </main>
    </div>
  );
}

export function QrCode({ text, label }: { text: string; label: string }) {
  const { d, size } = useMemo(() => qrSvgPath(encodeQr(text)), [text]);
  return (
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} width="208" height="208" role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(new Blob([`NoosPire admin recovery codes\n\n${text}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'noospire-admin-recovery-codes.txt'; a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="stack">
      <h2 className="h3">{t('mfa.recovery.title')}</h2>
      <Notice tone="warn" icon="key">{t('mfa.recovery.lede')}</Notice>
      <ol className="recovery-grid mono" aria-label={t('mfa.recovery.title')}>
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ol>
      <div className="btn-row">
        <Button size="sm" icon={copied ? 'check' : 'copy'} onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied(true); } catch { /* selectable */ } }}>{t('mfa.recovery.copyAll')}</Button>
        <Button size="sm" icon="download" onClick={download}>{t('mfa.recovery.download')}</Button>
      </div>
      <Button variant="primary" onClick={onDone}>{t('mfa.recovery.saved')}</Button>
    </div>
  );
}

function safeNext(n: string | null): string {
  return n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/login') && !n.startsWith('/mfa') ? n : '/';
}

export function MfaPage() {
  const { t, errorText } = useI18n();
  const { admin, mfa, loading, refresh, logout } = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const [setup, setSetup] = useState<{ otpauth_uri: string; secret: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const cid = useId();
  useEffect(() => { document.title = `${t('mfa.title')} · Noospire`; }, [t]);

  if (loading && !admin) return <main className="center-page"><Skeleton rows={4} /></main>;
  if (!admin) return <Navigate to="/login" replace />;
  if (mfa && (mfa.verified || mfa.optional) && !codes && !setup) return <Navigate to={next} replace />;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null);
    try { await fn(); } catch (e) { setErr(e); } finally { setBusy(null); }
  };
  const finish = async () => { await refresh(); navigate(next, { replace: true }); };

  const startSetup = () => run('setup', async () => { setSetup(await api<{ otpauth_uri: string; secret: string }>('/auth/mfa/totp/setup', { body: {} })); setCode(''); });
  const confirm = (e: FormEvent) => { e.preventDefault(); void run('confirm', async () => {
    const r = await api<{ recovery_codes: string[] }>('/auth/mfa/totp/confirm', { body: { code: code.trim() } });
    setCodes(r.recovery_codes); setSetup(null);
  }); };
  const verify = (e: FormEvent) => { e.preventDefault(); void run('verify', async () => {
    const r = await api<{ recovery_codes_left: number | null }>('/auth/mfa/verify', { body: useRecovery ? { recovery_code: code.trim() } : { code: code.trim() } });
    if (useRecovery && r.recovery_codes_left !== null) { setNotice(t('mfa.verify.recoveryLeft', { n: r.recovery_codes_left })); await refresh(); return; }
    await finish();
  }); };
  const withPasskey = () => run('passkey', async () => { await passkeyLogin(); await finish(); });
  const signOut = async () => { await logout(); navigate('/login', { replace: true }); };

  const errBox = err ? <Notice tone="bad" icon="alert"><span role="alert">{errorText(err)}</span></Notice> : null;
  const enrolling = !!codes || !!setup || mfa?.enroll_required;

  return (
    <AdminAuthFrame>
      {codes ? (
        <>
          <h1>{t('mfa.recovery.title')}</h1>
          <RecoveryCodes codes={codes} onDone={() => void finish()} />
        </>
      ) : enrolling ? (
        <>
          <h1>{t('mfa.enroll.title')}</h1>
          <p className="lede">{t('mfa.enroll.lede')}</p>
          {!setup ? (
            <>
              {errBox}
              <Button variant="primary" icon="key" busy={busy === 'setup'} onClick={startSetup}>{t('mfa.enroll.start')}</Button>
            </>
          ) : (
            <form className="stack" onSubmit={confirm} noValidate>
              <div className="qr-wrap"><QrCode text={setup.otpauth_uri} label={t('mfa.enroll.qrAlt')} /></div>
              <details className="manual-key">
                <summary>{t('mfa.enroll.manual')}</summary>
                <div className="copy-row">
                  <input className="input mono" readOnly value={setup.secret.replace(/(.{4})/g, '$1 ').trim()} aria-label={t('mfa.enroll.secret')} onFocus={(e) => e.currentTarget.select()} />
                  <Button size="sm" icon="copy" onClick={() => void navigator.clipboard?.writeText(setup.secret)}>{t('mfa.recovery.copyAll')}</Button>
                </div>
              </details>
              <Field label={t('mfa.code')} help={t('mfa.code.help')} htmlFor={cid}>
                <input id={cid} className="input mono otp-input" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
              </Field>
              {errBox}
              <Button type="submit" variant="primary" busy={busy === 'confirm'} disabled={code.length !== 6}>{t('mfa.enroll.confirm')}</Button>
            </form>
          )}
        </>
      ) : (
        <>
          <h1>{t('mfa.verify.title')}</h1>
          <p className="lede">{t('mfa.verify.lede')}</p>
          {notice ? (
            <>
              <Notice tone="warn" icon="key"><span role="status">{notice}</span></Notice>
              <Button variant="primary" onClick={() => void finish()}>{t('common.next')}</Button>
            </>
          ) : (
            <form className="stack" onSubmit={verify} noValidate>
              <Field label={useRecovery ? t('mfa.verify.recovery') : t('mfa.code')} help={useRecovery ? undefined : t('mfa.code.help')} htmlFor={cid}>
                {useRecovery
                  ? <input id={cid} className="input mono" autoComplete="off" maxLength={40} value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
                  : <input id={cid} className="input mono otp-input" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />}
              </Field>
              {errBox}
              <Button type="submit" variant="primary" busy={busy === 'verify'} disabled={useRecovery ? code.trim().length < 8 : code.length !== 6}>{t('mfa.verify.submit')}</Button>
              <div className="btn-row">
                {mfa && mfa.passkeys > 0 && passkeySupported() ? <Button icon="key" busy={busy === 'passkey'} onClick={withPasskey}>{t('mfa.passkey.use')}</Button> : null}
                <Button variant="ghost" onClick={() => { setUseRecovery((x) => !x); setCode(''); setErr(null); }}>{useRecovery ? t('mfa.verify.useTotp') : t('mfa.verify.useRecovery')}</Button>
              </div>
            </form>
          )}
        </>
      )}
      <p className="small auth-alt"><button type="button" className="linklike" onClick={signOut}>{t('mfa.signOut')}</button></p>
    </AdminAuthFrame>
  );
}
