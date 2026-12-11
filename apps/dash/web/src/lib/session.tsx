// Auth session (who am I, which orgs) and the active organization context
// (role, permissions, projects, global project filter).
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError, asList, useQuery } from './api';
import type { Action, AuthMe, OrgMe, OrgStatus, Project } from './types';

/** Actions still allowed while an org is SUSPENDED (server gate: every unsafe method → 403 org_suspended). */
const READ_ONLY_ACTIONS: Action[] = ['org.read', 'member.read', 'project.read', 'asset.read', 'finding.read', 'exception.read', 'source.read', 'report.read', 'audit.read', 'intel.read', 'posture.read', 'task.read']; // + S4 reads

interface SessionValue {
  me: AuthMe | null;
  loading: boolean;
  error: ApiError | null;
  refresh: () => Promise<AuthMe | null>;
  logout: () => Promise<void>;
}

const SessionCtx = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<AuthMe | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const m = await api<AuthMe>('/auth/me', { quiet401: true });
      setMe(m); setError(null);
      return m;
    } catch (e) {
      setMe(null);
      setError(e instanceof ApiError && e.status !== 401 ? e : null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const logout = useCallback(async () => {
    try { await api('/auth/logout', { method: 'POST', quiet401: true }); } catch { /* ignore */ }
    setMe(null);
  }, []);

  const value = useMemo(() => ({ me, loading, error, refresh, logout }), [me, loading, error, refresh, logout]);
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(SessionCtx);
  if (!v) throw new Error('SessionProvider missing');
  return v;
}

// ---------- Organization context ----------

export interface OrgValue {
  orgId: string;
  me: OrgMe;
  userId: string;
  /** Permission check; write actions are false while the org is SUSPENDED (read-only). */
  can: (a: Action) => boolean;
  status: OrgStatus;
  /** True for SUSPENDED orgs: write controls are hidden/disabled everywhere. */
  readOnly: boolean;
  projects: Project[];
  projectName: (id: string | null | undefined) => string;
  /** Global project filter ('' = all). */
  projectId: string;
  setProjectId: (id: string) => void;
  reloadOrg: () => void;
  reloadProjects: () => void;
  /** Org criticality label for a key. */
  critLabel: (key: string) => string | null;
}

const OrgCtx = createContext<OrgValue | null>(null);
export const OrgProvider = OrgCtx.Provider;

export function useOrg(): OrgValue {
  const v = useContext(OrgCtx);
  if (!v) throw new Error('OrgProvider missing');
  return v;
}

const projKey = (orgId: string) => `nd.project.${orgId}`;

export function useOrgState(orgId: string, userId: string) {
  const meQ = useQuery<OrgMe>(`/orgs/${orgId}/me`);
  const projQ = useQuery<Project[] | { items: Project[] }>(`/orgs/${orgId}/projects`);
  const [params, setParams] = useSearchParams();

  const urlProject = params.get('project');
  let stored = '';
  try { stored = localStorage.getItem(projKey(orgId)) ?? ''; } catch { /* ignore */ }
  const projects = asList(projQ.data).filter((p) => !p.archived_at);
  const candidate = urlProject ?? stored;
  // Drop a remembered filter for a project the member cannot see.
  const projectId = candidate && (projQ.loading || projects.some((p) => p.id === candidate)) ? candidate : '';

  // Mirror the remembered filter into the URL so links and reloads keep it.
  useEffect(() => {
    if (!urlProject && projectId) {
      const next = new URLSearchParams(params);
      next.set('project', projectId);
      setParams(next, { replace: true });
    }
  }, [urlProject, projectId, params, setParams]);

  const setProjectId = useCallback((id: string) => {
    try {
      if (id) localStorage.setItem(projKey(orgId), id);
      else localStorage.removeItem(projKey(orgId));
    } catch { /* ignore */ }
    const next = new URLSearchParams(params);
    if (id) next.set('project', id); else next.delete('project');
    next.delete('page');
    setParams(next);
  }, [orgId, params, setParams]);

  const status: OrgStatus = meQ.data?.status ?? 'ACTIVE';
  const readOnly = status !== 'ACTIVE';
  const value: OrgValue | null = meQ.data ? {
    orgId,
    me: meQ.data,
    userId,
    can: (a) => meQ.data!.permissions.includes(a) && (!readOnly || READ_ONLY_ACTIONS.includes(a)),
    status,
    readOnly,
    projects,
    projectName: (id) => (id ? projects.find((p) => p.id === id)?.name ?? id : '—'),
    projectId,
    setProjectId,
    reloadOrg: meQ.reload,
    reloadProjects: projQ.reload,
    critLabel: (key) => meQ.data!.org.settings?.criticality_levels?.find((l) => l.key === key)?.label ?? null,
  } : null;

  return { value, loading: meQ.loading && !meQ.data, error: meQ.error, retry: meQ.reload };
}
