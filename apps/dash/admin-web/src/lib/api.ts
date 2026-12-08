// Same-origin admin API client: CSRF header from the na_csrf cookie on unsafe methods,
// typed errors, and a single 401 hook that sends the operator back to /login.
import { useCallback, useEffect, useRef, useState } from 'react';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
  get forbidden() { return this.status === 403 && this.code !== 'csrf'; }
  get notFound() { return this.status === 404; }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null) { onUnauthorized = fn; }

/* identity (round 3): 403 step_up_required opens the step-up dialog and retries once;
   403 mfa_required sends the operator to the MFA screen. */
let onStepUp: (() => Promise<boolean>) | null = null;
export function setStepUpHandler(fn: (() => Promise<boolean>) | null) { onStepUp = fn; }
let onMfaRequired: (() => void) | null = null;
export function setMfaRequiredHandler(fn: (() => void) | null) { onMfaRequired = fn; }

let csrfMemo: string | null = null;
export function setCsrf(v: string | null) { csrfMemo = v; }

export function readCookie(name: string): string | null {
  const m = document.cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Do not trigger the global 401 redirect (login/me probes). */
  quiet401?: boolean;
  /** identity: do not open the step-up dialog (already retried / step-up call itself). */
  noStepUp?: boolean;
}

export async function api<T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> {
  const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }
  if (method !== 'GET') {
    const csrf = readCookie('na_csrf') ?? csrfMemo;
    if (csrf) headers['x-csrf-token'] = csrf;
  }
  let res: Response;
  try {
    res = await fetch('/api' + path, { method, headers, body, credentials: 'same-origin', signal: opts.signal });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'Network error');
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    const apiErr = new ApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? res.statusText, err?.details);
    if (res.status === 401 && !opts.quiet401 && onUnauthorized) onUnauthorized();
    if (res.status === 403 && apiErr.code === 'step_up_required' && !opts.noStepUp && onStepUp) {
      if (await onStepUp()) return api<T>(path, { ...opts, noStepUp: true });
    }
    if (res.status === 403 && apiErr.code === 'mfa_required' && onMfaRequired) onMfaRequired();
    throw apiErr;
  }
  return data as T;
}

/** Build a query string, skipping empty values. */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    u.set(k, v === true ? '1' : String(v));
  }
  const s = u.toString();
  return s ? '?' + s : '';
}

export interface Page<T> { items: T[]; page?: number; size?: number; total?: number }
/** Lists may come back as a bare array or as a page envelope. */
export function asList<T>(x: T[] | Page<T> | null | undefined): T[] {
  if (!x) return [];
  return Array.isArray(x) ? x : x.items ?? [];
}
export function totalOf<T>(x: T[] | Page<T> | null | undefined): number {
  if (!x) return 0;
  return Array.isArray(x) ? x.length : x.total ?? x.items?.length ?? 0;
}

export interface Query<T> {
  data: T | undefined;
  error: ApiError | undefined;
  loading: boolean;
  reload: () => void;
}

/** GET with stale-while-revalidate; `path = null` disables the request. */
export function useQuery<T>(path: string | null): Query<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(!!path);
  const [tick, setTick] = useState(0);
  const lastPath = useRef<string | null>(null);

  useEffect(() => {
    if (!path) { setLoading(false); return; }
    const ctl = new AbortController();
    if (lastPath.current !== path) setData(undefined);
    lastPath.current = path;
    setLoading(true);
    setError(undefined);
    api<T>(path, { signal: ctl.signal }).then(
      (d) => { if (!ctl.signal.aborted) { setData(d); setLoading(false); } },
      (e) => {
        if (ctl.signal.aborted) return;
        setError(e instanceof ApiError ? e : new ApiError(0, 'unknown', String(e)));
        setLoading(false);
      },
    );
    return () => ctl.abort();
  }, [path, tick]);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data, error, loading, reload };
}
