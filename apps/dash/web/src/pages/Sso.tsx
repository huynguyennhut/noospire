// Unified sign-in (0014): one account for the dash and the platform admin plane.
// /sso#code=… — a one-time code minted by the admin plane; exchanged once for a dash session.
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useSession } from '../lib/session';
import { useI18n } from '../i18n';
import { Button, Notice, Skeleton } from '../components/ui';

/** Opens the admin plane signed in as the current user (admin MFA still applies there). */
export async function openAdminPlane(): Promise<void> {
  try {
    const r = await api<{ url: string }>('/auth/sso/admin', { body: {} });
    window.location.assign(r.url);
  } catch (e) {
    window.alert(e instanceof ApiError ? e.message : String(e));
  }
}

export function SsoPage() {
  const { t } = useI18n();
  const { refresh } = useSession();
  const navigate = useNavigate();
  const [err, setErr] = useState<string | null>(null);
  const once = useRef(false);
  useEffect(() => {
    if (once.current) return;
    once.current = true;
    const code = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('code') ?? '';
    history.replaceState(null, '', window.location.pathname); // never keep the code in history
    api('/auth/sso/consume', { body: { code }, quiet401: true })
      .then(async () => { await refresh(); navigate('/', { replace: true }); })
      .catch(() => setErr(t('sso.failed')));
  }, [navigate, refresh, t]);
  return (
    <main className="center-page">
      {err ? (
        <div className="stack">
          <Notice tone="bad" icon="alert">{err}</Notice>
          <Button variant="primary" onClick={() => navigate('/login', { replace: true })}>{t('sso.toLogin')}</Button>
        </div>
      ) : <Skeleton rows={3} />}
    </main>
  );
}
