// Unified sign-in (0014): /sso#code=… minted by the dash for a platform admin → admin session, then the usual MFA step.
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError, setCsrf } from '../lib/api';
import { useSession } from '../lib/session';
import { useI18n } from '../i18n';
import { Button, Notice, Skeleton } from '../components/ui';

/** Opens the tenant dash signed in as the same user. */
export async function openDashPlane(): Promise<void> {
  try {
    const r = await api<{ url: string }>('/auth/sso/dash', { body: {} });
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
    history.replaceState(null, '', window.location.pathname);
    api<{ csrf?: string; mfa_required?: boolean; mfa_enroll_required?: boolean; mfa_optional?: boolean }>('/auth/sso', { body: { code }, quiet401: true, noStepUp: true })
      .then(async (r) => {
        if (r.csrf) setCsrf(r.csrf);
        await refresh();
        navigate(!r.mfa_optional && (r.mfa_required || r.mfa_enroll_required) ? '/mfa' : '/', { replace: true });
      })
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
