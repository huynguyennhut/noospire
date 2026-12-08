// OWNER: identity (round 3). Email verification, password forgot/reset/change, OAuth buttons and
// the unverified-email banner (PLATFORM_API.md § S1). Tokens arrive in the URL fragment (#token=…)
// so they never reach server logs; a ?token= query is accepted too.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useSession } from '../lib/session';
import { useI18n, fieldErrors, type TKey } from '../i18n';
import { Button, F, FormError, Notice, Skeleton, useToast } from '../components/ui';
import { AuthLayout } from './Auth';

function tokenFromUrl(hash: string, search: string): string {
  const h = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return (h ?? new URLSearchParams(search).get('token') ?? '').trim();
}

/** Removes the token from the address bar once read (history/screenshots). */
function scrubUrl() {
  try { window.history.replaceState(null, '', window.location.pathname); } catch { /* ignore */ }
}

/* ---------- OAuth ---------- */
interface Providers { github: boolean; google: boolean }

export function OAuthButtons({ next }: { next?: string }) {
  const { t } = useI18n();
  const [p, setP] = useState<Providers | null>(null);
  useEffect(() => {
    let live = true;
    api<Providers>('/auth/providers', { quiet401: true }).then((x) => { if (live) setP(x); }).catch(() => { if (live) setP({ github: false, google: false }); });
    return () => { live = false; };
  }, []);
  if (!p || (!p.github && !p.google)) return null;
  const q = next && next !== '/' ? `?next=${encodeURIComponent(next)}` : '';
  return (
    <div className="stack-sm oauth-block">
      <div className="oauth-or" role="separator"><span>{t('id.or')}</span></div>
      {p.github ? <a className="btn btn-secondary oauth-btn" href={`/api/auth/oauth/github/start${q}`}><GitHubMark />{t('id.oauth.github')}</a> : null}
      {p.google ? <a className="btn btn-secondary oauth-btn" href={`/api/auth/oauth/google/start${q}`}><GoogleMark />{t('id.oauth.google')}</a> : null}
    </div>
  );
}

const OAUTH_ERRORS = ['state', 'denied', 'provider_error', 'no_email', 'email_unverified', 'account_disabled', 'signup_disabled', 'provider_disabled', 'unavailable'];

export function OAuthErrorNotice() {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const code = params.get('oauth_error');
  if (!code) return null;
  const key = (OAUTH_ERRORS.includes(code) ? `id.oauth.err.${code}` : 'id.oauth.err.generic') as TKey;
  return <Notice tone="bad" icon="alert"><span role="alert">{t(key)}</span></Notice>;
}

function GitHubMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}
function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

/* ---------- Unverified banner ---------- */
export function UnverifiedBanner() {
  const { t, errorText } = useI18n();
  const { me } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  if (!me || me.user.email_verified !== false) return null;
  const resend = async () => {
    setBusy(true);
    try {
      await api('/auth/resend-verification', { method: 'POST' });
      setSent(true); toast(t('id.banner.sent'));
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  return (
    <div className="unverified-banner">
      <Notice tone="warn" icon="alert">
        <div className="banner-row">
          <span role="status">{t('id.banner.text', { email: me.user.email })}</span>
          {sent ? <span className="muted small">{t('id.banner.sent')}</span>
            : <Button size="sm" busy={busy} onClick={resend}>{t('id.banner.resend')}</Button>}
        </div>
      </Notice>
    </div>
  );
}

/* ---------- /verify-email ---------- */
export function VerifyEmailPage() {
  const { t, errorText } = useI18n();
  const location = useLocation();
  const { me, refresh } = useSession();
  const [state, setState] = useState<'working' | 'done' | 'error' | 'missing'>('working');
  const [err, setErr] = useState<unknown>(null);
  const once = useRef(false);
  useEffect(() => { document.title = `${t('id.verify.title')} · Noospire Dash`; }, [t]);
  useEffect(() => {
    if (once.current) return;
    once.current = true;
    const token = tokenFromUrl(location.hash, location.search);
    scrubUrl();
    if (!token) { setState('missing'); return; }
    api('/auth/verify-email', { body: { token }, quiet401: true })
      .then(async () => { setState('done'); await refresh(); })
      .catch((e) => { setErr(e); setState('error'); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <AuthLayout>
      <h1>{state === 'done' ? t('id.verify.done.title') : state === 'working' ? t('id.verify.title') : t('id.verify.failed.title')}</h1>
      {state === 'working' ? <><p className="lede">{t('id.verify.working')}</p><Skeleton rows={2} /></> : null}
      {state === 'done' ? <Notice tone="ok" icon="check"><span role="status">{t('id.verify.done.body')}</span></Notice> : null}
      {state === 'missing' ? <Notice tone="bad" icon="alert"><span role="alert">{t('id.verify.noToken')}</span></Notice> : null}
      {state === 'error' ? <Notice tone="bad" icon="alert"><span role="alert">{errorText(err)}</span></Notice> : null}
      {state !== 'working' ? (
        <div className="btn-row">
          <Link className="btn btn-primary" to={me ? '/' : '/login'}>{me ? t('id.verify.continue') : t('id.backToLogin')}</Link>
        </div>
      ) : null}
    </AuthLayout>
  );
}

/* ---------- /forgot-password ---------- */
export function ForgotPasswordPage() {
  const { t, errorText } = useI18n();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { document.title = `${t('id.forgot.title')} · Noospire Dash`; }, [t]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api('/auth/password/forgot', { body: { email: email.trim() }, quiet401: true });
      setSent(email.trim());
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  return (
    <AuthLayout>
      <h1>{sent ? t('id.forgot.sent.title') : t('id.forgot.title')}</h1>
      {sent ? (
        <>
          <Notice tone="ok" icon="check"><span role="status">{t('id.forgot.sent.body', { email: sent })}</span></Notice>
          <div className="btn-row"><Link className="btn btn-secondary" to="/login">{t('id.backToLogin')}</Link></div>
        </>
      ) : (
        <>
          <p className="lede">{t('id.forgot.lede')}</p>
          <form onSubmit={submit} className="stack" noValidate>
            <F label={t('login.email')} error={fieldErrors(err).email}>{(id) => <input id={id} className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}</F>
            {err ? <Notice tone="bad" icon="alert"><span role="alert">{errorText(err)}</span></Notice> : null}
            <Button type="submit" variant="primary" busy={busy} disabled={!/\S+@\S+\.\S+/.test(email)}>{t('id.forgot.submit')}</Button>
          </form>
          <p className="muted small auth-alt"><Link to="/login">{t('id.backToLogin')}</Link></p>
        </>
      )}
    </AuthLayout>
  );
}

/* ---------- /reset-password ---------- */
export function ResetPasswordPage() {
  const { t, errorText } = useI18n();
  const location = useLocation();
  const [token] = useState(() => tokenFromUrl(location.hash, location.search));
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const { refresh } = useSession();
  useEffect(() => { document.title = `${t('id.reset.title')} · Noospire Dash`; scrubUrl(); }, [t]);
  const short = pw.length > 0 && pw.length < 12;
  const mismatch = pw2.length > 0 && pw !== pw2;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api('/auth/password/reset', { body: { token, password: pw }, quiet401: true });
      setDone(true);
      await refresh(); // every session was revoked
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  const invalid = err instanceof ApiError && err.code === 'invalid_token';
  return (
    <AuthLayout>
      <h1>{done ? t('id.reset.done.title') : t('id.reset.title')}</h1>
      {done ? (
        <>
          <Notice tone="ok" icon="check"><span role="status">{t('id.reset.done.body')}</span></Notice>
          <div className="btn-row"><Link className="btn btn-primary" to="/login">{t('login.submit')}</Link></div>
        </>
      ) : !token ? (
        <>
          <Notice tone="bad" icon="alert"><span role="alert">{t('id.reset.noToken')}</span></Notice>
          <div className="btn-row"><Link className="btn btn-secondary" to="/forgot-password">{t('id.reset.requestNew')}</Link></div>
        </>
      ) : (
        <>
          <p className="lede">{t('id.reset.lede')}</p>
          <form onSubmit={submit} className="stack" noValidate>
            <F label={t('id.reset.password')} help={t('signup.password.help')} error={fieldErrors(err).password || (short ? t('signup.tooShort') : undefined)}>{(id) => (
              <input id={id} className="input" type="password" autoComplete="new-password" minLength={12} required value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
            )}</F>
            <F label={t('id.reset.password2')} error={mismatch ? t('signup.mismatch') : undefined}>{(id) => (
              <input id={id} className="input" type="password" autoComplete="new-password" minLength={12} required value={pw2} onChange={(e) => setPw2(e.target.value)} />
            )}</F>
            {err ? <Notice tone="bad" icon="alert"><span role="alert">{errorText(err)}{invalid ? <> <Link to="/forgot-password">{t('id.reset.requestNew')}</Link></> : null}</span></Notice> : null}
            <Button type="submit" variant="primary" busy={busy} disabled={pw.length < 12 || pw !== pw2}>{t('id.reset.submit')}</Button>
          </form>
        </>
      )}
    </AuthLayout>
  );
}

/* ---------- /account/security ---------- */
export function AccountSecurityPage() {
  const { t } = useI18n();
  const { me, refresh } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const [cur, setCur] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { document.title = `${t('id.sec.title')} · Noospire Dash`; }, [t]);
  if (!me) return null;
  const hasPassword = me.user.has_password !== false;
  const short = pw.length > 0 && pw.length < 12;
  const mismatch = pw2.length > 0 && pw !== pw2;
  const valid = (!hasPassword || cur.length > 0) && pw.length >= 12 && pw === pw2;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    setBusy(true); setErr(null);
    try {
      await api('/auth/password/change', { body: hasPassword ? { current: cur, new: pw } : { new: pw } });
      setCur(''); setPw(''); setPw2('');
      toast(t('id.sec.saved'));
      await refresh();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  const fe = fieldErrors(err);
  const wrongCurrent = err instanceof ApiError && err.code === 'invalid_password';
  return (
    <AuthLayout>
      <h1>{t('id.sec.title')}</h1>
      <p className="lede">{t('id.sec.lede')}</p>
      <dl className="facts">
        <dt>{t('id.sec.email')}</dt>
        <dd>{me.user.email} · <span className={me.user.email_verified === false ? 'tag tag-bad' : 'tag'}>{me.user.email_verified === false ? t('id.sec.unverified') : t('id.sec.verified')}</span></dd>
      </dl>
      <UnverifiedBanner />
      <form onSubmit={submit} className="stack" noValidate>
        <h2 className="h3">{hasPassword ? t('id.sec.change.title') : t('id.sec.change.titleSet')}</h2>
        {!hasPassword ? <Notice tone="neutral" icon="info">{t('id.sec.change.noPassword')}</Notice> : null}
        {hasPassword ? (
          <F label={t('id.sec.current')} error={wrongCurrent ? t('err.invalid_password') : fe.current}>{(id) => (
            <input id={id} className="input" type="password" autoComplete="current-password" required value={cur} onChange={(e) => setCur(e.target.value)} />
          )}</F>
        ) : null}
        <F label={t('id.sec.new')} help={t('id.sec.new.help')} error={fe.new || (short ? t('signup.tooShort') : undefined)}>{(id) => (
          <input id={id} className="input" type="password" autoComplete="new-password" minLength={12} required value={pw} onChange={(e) => setPw(e.target.value)} />
        )}</F>
        <F label={t('id.sec.new2')} error={mismatch ? t('signup.mismatch') : undefined}>{(id) => (
          <input id={id} className="input" type="password" autoComplete="new-password" minLength={12} required value={pw2} onChange={(e) => setPw2(e.target.value)} />
        )}</F>
        {err && !wrongCurrent ? <FormError error={err} /> : null}
        <div className="btn-row">
          <Button type="submit" variant="primary" busy={busy} disabled={!valid}>{t('id.sec.submit')}</Button>
          <Button variant="ghost" icon="back" onClick={() => navigate(-1)}>{t('id.sec.back')}</Button>
        </div>
      </form>
    </AuthLayout>
  );
}
