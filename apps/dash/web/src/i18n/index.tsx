import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { vi, type TKey } from './vi';
import { en } from './en';
import { ApiError } from '../lib/api';

export type Lang = 'vi' | 'en';
export type { TKey };
type Vars = Record<string, string | number>;

const dicts: Record<Lang, Record<TKey, string>> = { vi, en };

const CODE_ERRORS = new Set([
  'quota_assets', 'quota_members', 'quota_projects', 'quota_reports',
  'org_pending', 'org_rejected', 'org_suspended', 'org_inactive', 'account_exists',
  'email_unverified', 'invalid_token', 'invalid_password', // identity (round 3)
  'evidence_required', 'actual_result_required', 'reason_required', 'na_not_allowed', 'unknown_finding', 'round_completed', // pentest (0027)
]);

function interpolate(s: string, vars?: Vars): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export interface I18n {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: (key: TKey, vars?: Vars) => string;
  /** Translate a dynamic key like `sev.${x}`; falls back to the raw value. */
  tx: (prefix: string, value: string | null | undefined) => string;
  fmtDate: (iso: string | null | undefined) => string;
  fmtDateTime: (iso: string | null | undefined) => string;
  fmtRelative: (iso: string | null | undefined) => string;
  fmtNumber: (n: number) => string;
  fmtBytes: (n: number) => string;
  reason: (code: string) => string;
  errorText: (e: unknown) => string;
}

const Ctx = createContext<I18n | null>(null);

function readLang(): Lang {
  try {
    const l = localStorage.getItem('nd.lang');
    if (l === 'en' || l === 'vi') return l;
  } catch { /* ignore */ }
  return 'vi';
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(readLang);
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem('nd.lang', l); } catch { /* ignore */ }
  }, []);

  const value = useMemo<I18n>(() => {
    const d = dicts[lang];
    const locale = lang === 'vi' ? 'vi-VN' : 'en-GB';
    const t = (key: TKey, vars?: Vars) => interpolate(d[key] ?? vi[key] ?? key, vars);
    const tx = (prefix: string, value: string | null | undefined) => {
      if (value === null || value === undefined || value === '') return '—';
      const k = `${prefix}.${value}` as TKey;
      return d[k] ?? vi[k] ?? value;
    };
    const dateFmt = new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', year: 'numeric' });
    const dtFmt = new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const rel = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    const num = new Intl.NumberFormat(locale);
    const parse = (iso: string | null | undefined) => {
      if (!iso) return null;
      const dt = new Date(iso);
      return Number.isNaN(dt.getTime()) ? null : dt;
    };
    const fmtRelative = (iso: string | null | undefined) => {
      const dt = parse(iso);
      if (!dt) return t('common.never');
      const sec = Math.round((dt.getTime() - Date.now()) / 1000);
      const abs = Math.abs(sec);
      if (abs < 45) return t('time.justNow');
      if (abs < 3600) return rel.format(Math.round(sec / 60), 'minute');
      if (abs < 86400) return rel.format(Math.round(sec / 3600), 'hour');
      if (abs < 86400 * 45) return rel.format(Math.round(sec / 86400), 'day');
      return dateFmt.format(dt);
    };
    const reason = (code: string) => {
      const [k, v] = code.split(':', 2);
      const val = v ?? '';
      switch (k) {
        case 'sev': return t('reason.sev', { v: tx('sev', val).toLowerCase() });
        case 'kev': return t('reason.kev');
        case 'exposure': return t('reason.exposure', { v: tx('exp', val) });
        case 'criticality': return t('reason.criticality', { v: tx('crit', val) });
        case 'overdue': {
          const m = /^(\d+)d$/.exec(val);
          return t('reason.overdue', { v: m ? t('reason.days', { n: m[1] }) : val });
        }
        case 'cvss': return t('reason.cvss', { v: val });
        case 'needs_review': return t('reason.needs_review');
        default: return t('reason.unknown', { v: code });
      }
    };
    const errorText = (e: unknown) => {
      if (e instanceof ApiError) {
        if (e.status === 0) return t('err.network');
        // Codes with their own wording (lifecycle gate, plan quotas, signup) win over the generic status text.
        if (CODE_ERRORS.has(e.code)) return t(`err.${e.code}` as TKey);
        if (e.status === 422 || e.code === 'validation') return t('err.validation');
        if (e.status === 429) return t('err.rate_limited');
        if (e.code === 'csrf') return t('err.csrf');
        if (e.status === 403) return t('err.forbidden');
        if (e.status === 404) return t('err.not_found');
        if (e.status === 413) return t('err.too_large');
        if (e.status === 409) return e.message && e.message !== 'Conflict' ? `${t('err.conflict')} ${e.message}` : t('err.conflict');
        return t('err.generic', { code: e.code });
      }
      return t('err.generic', { code: 'unknown' });
    };
    return {
      lang, setLang, t, tx, reason, errorText, fmtRelative,
      fmtDate: (iso) => { const dt = parse(iso); return dt ? dateFmt.format(dt) : '—'; },
      fmtDateTime: (iso) => { const dt = parse(iso); return dt ? dtFmt.format(dt) : '—'; },
      fmtNumber: (n) => num.format(n),
      fmtBytes: (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`),
    };
  }, [lang, setLang]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error('I18nProvider missing');
  return v;
}

/** Zod issues from a 422 → { fieldPath: message }. */
export function fieldErrors(e: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!(e instanceof ApiError)) return out;
  const det = e.details as { path?: (string | number)[]; message?: string }[] | { issues?: { path?: (string | number)[]; message?: string }[] } | undefined;
  const issues = Array.isArray(det) ? det : det?.issues ?? [];
  for (const i of issues) {
    const p = (i.path ?? []).join('.');
    if (p && !out[p]) out[p] = i.message ?? '';
  }
  return out;
}
