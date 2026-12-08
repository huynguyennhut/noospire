// Admin session (who am I, which role) plus the deployment environment from /api/health.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError, setCsrf } from './api';
import type { AdminUser } from './types';

export type EnvName = 'DEMO' | 'STAGING' | 'PRODUCTION' | string;

/** identity (round 3): MFA state of the current admin session (from /api/auth/me). */
export interface MfaState { verified: boolean; totp_enabled: boolean; enroll_required: boolean; passkeys: number; recovery_codes_left: number; step_up_until: string | null; optional: boolean }

interface SessionValue {
  mfa: MfaState | null;
  admin: AdminUser | null;
  loading: boolean;
  error: ApiError | null;
  env: EnvName | null;
  /** SUPERADMIN may mutate; SUPPORT is read-only. */
  canMutate: boolean;
  refresh: () => Promise<AdminUser | null>;
  login: (email: string, password: string) => Promise<AdminUser>;
  logout: () => Promise<void>;
}

const SessionCtx = createContext<SessionValue | null>(null);

type MeResponse = AdminUser | { admin: AdminUser; csrf?: string; mfa?: MfaState };
function unwrap(m: MeResponse): AdminUser {
  return 'admin' in m && m.admin ? m.admin : (m as AdminUser);
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [admin, setAdmin] = useState<AdminUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [env, setEnv] = useState<EnvName | null>(null);
  const [mfa, setMfa] = useState<MfaState | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const raw = await api<MeResponse>('/auth/me', { quiet401: true });
      const m = unwrap(raw);
      setMfa('mfa' in raw && raw.mfa ? raw.mfa : null);
      setAdmin(m); setError(null);
      return m;
    } catch (e) {
      setAdmin(null);
      setError(e instanceof ApiError && e.status !== 401 ? e : null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    api<{ env?: string }>('/health', { quiet401: true })
      .then((h) => setEnv((h?.env ?? '').toUpperCase() || null))
      .catch(() => setEnv(null));
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const r = await api<{ admin: AdminUser; csrf?: string }>('/auth/login', { body: { email, password }, quiet401: true });
    if (r.csrf) setCsrf(r.csrf);
    // identity: load the MFA state before exposing the admin, so the gate never flashes the shell.
    try { const me = await api<MeResponse>('/auth/me', { quiet401: true }); setMfa('mfa' in me && me.mfa ? me.mfa : null); } catch { setMfa(null); }
    setAdmin(r.admin); setError(null);
    return r.admin;
  }, []);

  const logout = useCallback(async () => {
    try { await api('/auth/logout', { method: 'POST', quiet401: true }); } catch { /* ignore */ }
    setCsrf(null);
    setMfa(null);
    setAdmin(null);
  }, []);

  const value = useMemo(() => ({
    mfa, admin, loading, error, env, canMutate: admin?.role === 'SUPERADMIN', refresh, login, logout,
  }), [mfa, admin, loading, error, env, refresh, login, logout]);
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(SessionCtx);
  if (!v) throw new Error('SessionProvider missing');
  return v;
}
