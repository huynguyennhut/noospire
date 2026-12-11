import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useSession } from '../lib/session';
import { useI18n, fieldErrors } from '../i18n';
import { Button, F, FormError, Notice, Skeleton } from '../components/ui';
import { ThemeLangControls } from '../components/Shell';
import { OAuthButtons, OAuthErrorNotice } from './Identity';

export function AuthLayout({ children, wide }: { children: ReactNode; wide?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="auth">
      <aside className="auth-side">
        <div className="wordmark"><img src="/brand/logo-white-emblem.png" alt="" className="brand-mark" width="30" height="25" /><span>NOOSPIRE</span></div>
        <div>
          <p className="auth-claim">{t('login.side.claim')}</p>
          <p className="muted">{t('login.side.body')}</p>
        </div>
      </aside>
      <main className="auth-main" id="main">
        <div className="auth-tools"><ThemeLangControls /></div>
        <div className={'auth-form' + (wide ? ' auth-form-wide' : '')}>{children}</div>
      </main>
    </div>
  );
}

function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

export function LoginPage() {
  const { t, errorText } = useI18n();
  const { me, refresh } = useSession();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { document.title = `${t('login.title')} · Noospire Dash`; }, [t]);

  if (me && !params.get('expired')) return <Navigate to={safeNext(params.get('next'))} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api('/auth/login', { body: { email: email.trim(), password }, quiet401: true });
      await refresh();
      navigate(safeNext(params.get('next')), { replace: true });
    } catch (ex) {
      if (ex instanceof ApiError && (ex.status === 401 || ex.status === 400 || ex.status === 422)) setErr(t('login.failed'));
      else setErr(errorText(ex));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <h1>{t('login.title')}</h1>
      <p className="lede">{t('login.lede')}</p>
      {params.get('expired') ? <Notice tone="warn" icon="clock">{t('login.expired')}</Notice> : null}
      <OAuthErrorNotice />
      <form onSubmit={submit} className="stack" noValidate>
        <F label={t('login.email')}>{(id) => <input id={id} className="input" type="text" inputMode="email" autoCapitalize="none" spellCheck={false} autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} data-autofocus autoFocus />}</F>
        <F label={t('login.password')}>{(id) => <input id={id} className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}</F>
        {err ? <Notice tone="bad" icon="alert"><span role="alert">{err}</span></Notice> : null}
        <Button type="submit" variant="primary" busy={busy} disabled={!email || !password}>{t('login.submit')}</Button>
        <p className="small auth-alt"><Link to="/forgot-password">{t('id.forgot.link')}</Link></p>
      </form>
      <OAuthButtons next={safeNext(params.get('next'))} />
      <p className="muted small auth-alt">{t('login.noAccount')} <Link to="/signup">{t('login.signupLink')}</Link></p>
    </AuthLayout>
  );
}

export function InvitePage() {
  const { token = '' } = useParams();
  const { t } = useI18n();
  const { me, loading, refresh } = useSession();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const body = me ? { token } : { token, name: name.trim(), password };
      const res = await api<{ org_id: string }>('/auth/invites/accept', { body, quiet401: true });
      await refresh();
      navigate(res?.org_id ? `/o/${res.org_id}/overview` : '/', { replace: true });
    } catch (ex) {
      setErr(ex);
    } finally {
      setBusy(false);
    }
  };

  const fe = fieldErrors(err);
  const invalid = err instanceof ApiError && (err.status === 404 || err.status === 410);
  const exists = err instanceof ApiError && err.code === 'account_exists';
  const mismatch = err instanceof ApiError && err.code === 'invite_email_mismatch';

  return (
    <AuthLayout>
      <h1>{t('invite.title')}</h1>
      {loading ? <Skeleton rows={3} /> : (
        <>
          <p className="lede">{me ? t('invite.lede.signedIn', { email: me.user.email }) : t('invite.lede')}</p>
          <form onSubmit={submit} className="stack" noValidate>
            {!me ? (
              <>
                <F label={t('invite.name')} error={fe.name}>{(id) => <input id={id} className="input" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} />}</F>
                <F label={t('invite.password')} error={fe.password}>{(id) => <input id={id} className="input" type="password" autoComplete="new-password" minLength={10} required value={password} onChange={(e) => setPassword(e.target.value)} />}</F>
              </>
            ) : null}
            {invalid ? <Notice tone="bad" icon="alert"><span role="alert">{t('invite.invalid')}</span></Notice>
              : exists ? <Notice tone="warn" icon="alert"><span role="alert">{t('invite.accountExists')} <Link to={`/login?next=${encodeURIComponent(`/invite/${token}`)}`}>{t('invite.signIn')}</Link></span></Notice>
              : mismatch ? <Notice tone="bad" icon="alert"><span role="alert">{t('invite.emailMismatch')}</span></Notice>
              : <FormError error={err} />}
            <Button type="submit" variant="primary" busy={busy} disabled={!me && (!name.trim() || password.length < 10)}>
              {me ? t('invite.join') : t('invite.submit')}
            </Button>
          </form>
        </>
      )}
    </AuthLayout>
  );
}

/** `/` → first org, or a create-organization screen when the user has none. */
export function HomePage() {
  const { t } = useI18n();
  const { me, refresh } = useSession();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [industry, setIndustry] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  if (!me) return null;
  let last = '';
  try { last = localStorage.getItem('nd.lastOrg') ?? ''; } catch { /* ignore */ }
  // Remembered org first, then an active one (pending/suspended orgs still open their own screen).
  const target = me.orgs.find((o) => o.id === last) ?? me.orgs.find((o) => !o.status || o.status === 'ACTIVE') ?? me.orgs[0];
  if (target) return <Navigate to={`/o/${target.id}/overview`} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const org = await api<{ id: string }>('/orgs', { body: { name: name.trim(), industry: industry.trim() || undefined } });
      await refresh();
      navigate(`/o/${org.id}/overview`, { replace: true });
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  return (
    <AuthLayout>
      <h1>{t('noorg.title')}</h1>
      <p className="lede">{t('noorg.body')}</p>
      <form onSubmit={submit} className="stack">
        <F label={t('noorg.name')}>{(id) => <input id={id} className="input" required value={name} onChange={(e) => setName(e.target.value)} />}</F>
        <F label={t('noorg.industry')} optional>{(id) => <input id={id} className="input" value={industry} onChange={(e) => setIndustry(e.target.value)} />}</F>
        <FormError error={err} />
        <Button type="submit" variant="primary" busy={busy} disabled={!name.trim()}>{t('noorg.create')}</Button>
      </form>
    </AuthLayout>
  );
}

const INDUSTRIES = ['education', 'finance', 'healthcare', 'retail', 'technology', 'government', 'manufacturing', 'other'] as const;
const SIZES = ['1-10', '11-50', '51-200', '201-1000', '1000+'] as const;

/** Public self-serve registration. The org starts PENDING; the user lands on the waiting screen. */
export function SignupPage() {
  const { t, errorText } = useI18n();
  const { me, refresh } = useSession();
  const navigate = useNavigate();
  const [ws, setWs] = useState<'PERSONAL' | 'BUSINESS' | 'AGENCY'>('BUSINESS');
  const personal = ws === 'PERSONAL';
  const [f, setF] = useState({
    org_name: '', industry: '', website: '', company_size: '', use_case: '',
    contact_name: '', contact_phone: '', name: '', email: '', password: '', password2: '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { document.title = `${t('signup.title')} · Noospire Dash`; }, [t]);
  if (me) return <Navigate to="/" replace />;

  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const short = f.password.length > 0 && f.password.length < 12;
  const mismatch = f.password2.length > 0 && f.password !== f.password2;
  const valid = (personal || f.org_name.trim().length >= 2) && f.name.trim() && /\S+@\S+\.\S+/.test(f.email) && f.password.length >= 12 && f.password === f.password2;
  const fe = fieldErrors(err);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    setBusy(true); setErr(null);
    const website = f.website.trim();
    try {
      const res = await api<{ org_id: string }>('/auth/signup', { quiet401: true, body: personal ? {
        workspace_type: ws,
        org_name: f.org_name.trim() || undefined,
        name: f.name.trim(),
        email: f.email.trim(),
        password: f.password,
      } : {
        workspace_type: ws,
        org_name: f.org_name.trim(),
        industry: f.industry || undefined,
        name: f.name.trim(),
        email: f.email.trim(),
        password: f.password,
        profile: {
          contact_name: f.contact_name.trim() || undefined,
          contact_phone: f.contact_phone.trim() || undefined,
          website: website ? (/^https?:\/\//i.test(website) ? website : `https://${website}`) : undefined,
          company_size: f.company_size || undefined,
          use_case: f.use_case.trim() || undefined,
        },
      } });
      await refresh();
      navigate(`/o/${res.org_id}/overview`, { replace: true });
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  const apiErr = err instanceof ApiError ? err : null;
  const notice = !apiErr ? (err ? errorText(err) : null)
    : apiErr.code === 'account_exists' ? null
    : apiErr.status === 404 ? t('signup.disabled')
    : apiErr.status === 429 ? t('signup.rateLimited')
    : errorText(apiErr);

  return (
    <AuthLayout wide>
      <h1>{t('signup.title')}</h1>
      <p className="lede">{t('signup.lede')}</p>
      <form onSubmit={submit} className="stack-lg" noValidate>
        <fieldset className="fieldset stack">
          <legend>{t('id.ws.label')}</legend>
          <div className="ws-choices" role="radiogroup" aria-label={t('id.ws.label')}>
            {(['PERSONAL', 'BUSINESS', 'AGENCY'] as const).map((w) => (
              <label key={w} className={'ws-choice' + (ws === w ? ' selected' : '')}>
                <input type="radio" name="workspace_type" value={w} checked={ws === w} onChange={() => setWs(w)} />
                <span><strong>{t(`id.ws.${w}`)}</strong><small className="muted">{t(`id.ws.${w}.help`)}</small></span>
              </label>
            ))}
          </div>
          {personal ? <F label={t('id.ws.personalName')} optional error={fe.org_name}>{(id) => <input id={id} className="input" maxLength={100} value={f.org_name} onChange={set('org_name')} />}</F> : null}
        </fieldset>
        {!personal ? <>
        <fieldset className="fieldset stack">
          <legend>{t('signup.section.company')}</legend>
          <F label={t('signup.company')} error={fe.org_name}>{(id) => <input id={id} className="input" autoComplete="organization" required minLength={2} maxLength={100} value={f.org_name} onChange={set('org_name')} />}</F>
          <div className="form-grid">
            <F label={t('signup.industry')} optional error={fe.industry}>{(id) => (
              <select id={id} className="select" value={f.industry} onChange={set('industry')}>
                <option value="">—</option>
                {INDUSTRIES.map((x) => <option key={x} value={x}>{t(`signup.ind.${x}`)}</option>)}
              </select>
            )}</F>
            <F label={t('signup.size')} optional error={fe['profile.company_size']}>{(id) => (
              <select id={id} className="select" value={f.company_size} onChange={set('company_size')}>
                <option value="">—</option>
                {SIZES.map((x) => <option key={x} value={x}>{t(`signup.size.${x}`)}</option>)}
              </select>
            )}</F>
          </div>
          <F label={t('signup.website')} optional help={t('signup.website.help')} error={fe['profile.website']}>{(id) => <input id={id} className="input" type="url" inputMode="url" autoComplete="url" placeholder="https://" maxLength={200} value={f.website} onChange={set('website')} />}</F>
          <F label={t('signup.useCase')} optional help={t('signup.useCase.help')} error={fe['profile.use_case']}>{(id) => <textarea id={id} className="textarea" rows={3} maxLength={1000} value={f.use_case} onChange={set('use_case')} />}</F>
        </fieldset>
        <fieldset className="fieldset stack">
          <legend>{t('signup.section.contact')}</legend>
          <div className="form-grid">
            <F label={t('signup.contactName')} optional error={fe['profile.contact_name']}>{(id) => <input id={id} className="input" autoComplete="name" maxLength={100} value={f.contact_name} onChange={set('contact_name')} />}</F>
            <F label={t('signup.contactPhone')} optional error={fe['profile.contact_phone']}>{(id) => <input id={id} className="input" type="tel" autoComplete="tel" maxLength={40} value={f.contact_phone} onChange={set('contact_phone')} />}</F>
          </div>
        </fieldset>
        </> : null}
        <fieldset className="fieldset stack">
          <legend>{t('signup.section.account')}</legend>
          <div className="form-grid">
            <F label={t('signup.name')} error={fe.name}>{(id) => <input id={id} className="input" autoComplete="name" required maxLength={100} value={f.name} onChange={set('name')} />}</F>
            <F label={t('signup.email')} help={t('signup.email.help')} error={fe.email}>{(id) => <input id={id} className="input" type="email" autoComplete="email" required maxLength={254} value={f.email} onChange={set('email')} />}</F>
          </div>
          <div className="form-grid">
            <F label={t('signup.password')} help={t('signup.password.help')} error={fe.password || (short ? t('signup.tooShort') : undefined)}>{(id) => (
              <input id={id} className="input" type="password" autoComplete="new-password" required minLength={12} value={f.password} onChange={set('password')} />
            )}</F>
            <F label={t('signup.password2')} error={mismatch ? t('signup.mismatch') : undefined}>{(id) => (
              <input id={id} className="input" type="password" autoComplete="new-password" required minLength={12} value={f.password2} onChange={set('password2')} />
            )}</F>
          </div>
        </fieldset>
        <Notice tone="neutral" icon="clock">{t('signup.note')} {t('id.signup.verifyNote')}</Notice>
        {apiErr?.code === 'account_exists' ? (
          <Notice tone="warn" icon="alert"><span role="alert">{t('err.account_exists')} <Link to="/login">{t('signup.signIn')}</Link></span></Notice>
        ) : notice ? <Notice tone="bad" icon="alert"><span role="alert">{notice}</span></Notice> : null}
        <Button type="submit" variant="primary" busy={busy} disabled={!valid}>{t('signup.submit')}</Button>
      </form>
      <OAuthButtons />
      <p className="muted small auth-alt">{t('signup.haveAccount')} <Link to="/login">{t('signup.signIn')}</Link></p>
    </AuthLayout>
  );
}
