import { useEffect, useId, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Notice, Field } from '../components/ui';
import { EnvBadge } from '../components/admin';
import { Icon } from '../components/icons';
import { ThemeLangControls } from '../components/Shell';
import { useI18n } from '../i18n';
import { useSession } from '../lib/session';
import { ApiError } from '../lib/api';
import { passkeyLogin, passkeySupported } from '../lib/passkey';

function safeNext(n: string | null): string {
  return n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/login') ? n : '/';
}

export function LoginPage() {
  const { t, errorText } = useI18n();
  const { admin, login, env, refresh } = useSession();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [pkBusy, setPkBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const eid = useId();
  const pid = useId();
  const next = safeNext(params.get('next'));
  useEffect(() => { document.title = `${t('login.title')} · Noospire`; }, [t]);

  if (admin) return <Navigate to={next} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await login(email.trim(), password);
      navigate(next, { replace: true });
    } catch (x) {
      setErr(x instanceof ApiError && (x.status === 401 || x.status === 400) ? t('login.failed') : errorText(x));
    } finally {
      setBusy(false);
    }
  };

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
          <p className="auth-claim">{t('login.sideTitle')}</p>
          <p className="muted">{t('login.sideBody')}</p>
        </div>
        <p className="small faint">{t('login.sideNote')}</p>
      </aside>
      <main className="auth-main">
        <div className="auth-tools"><EnvBadge env={env} compact /><ThemeLangControls /></div>
        <form className="auth-form" onSubmit={submit} noValidate>
          <h1>{t('login.title')}</h1>
          <p className="lede">{t('login.lede')}</p>
          <p className="small faint">{t('sso.sameAccount')}</p>
          {params.get('expired') ? <Notice tone="warn" icon="clock">{t('login.expired')}</Notice> : null}
          <Field label={t('login.email')} htmlFor={eid}>
            <input id={eid} className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          </Field>
          <Field label={t('login.password')} htmlFor={pid}>
            <input id={pid} className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <div aria-live="assertive">{err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}</div>
          <Button type="submit" variant="primary" busy={busy} disabled={!email || !password}>{t('login.submit')}</Button>
          {passkeySupported() ? (
            <Button icon="key" busy={pkBusy} onClick={async () => {
              setPkBusy(true); setErr(null);
              try { await passkeyLogin(); await refresh(); navigate(next, { replace: true }); }
              catch (x) { setErr(errorText(x)); } finally { setPkBusy(false); }
            }}>{t('login.passkey')}</Button>
          ) : null}
        </form>
      </main>
    </div>
  );
}
