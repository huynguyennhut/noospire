import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { vi, type TKey } from './vi';
import { en } from './en';
import { ApiError } from '../lib/api';

export type Lang = 'vi' | 'en';
export type { TKey };
type Vars = Record<string, string | number>;

const dicts: Record<Lang, Record<TKey, string>> = { vi, en };

function interpolate(s: string, vars?: Vars): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export interface I18n {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: (key: TKey, vars?: Vars) => string;
  /** Translate a dynamic key like `status.${x}`; falls back to the raw value. */
  tx: (prefix: string, value: string | null | undefined) => string;
  fmtDate: (iso: string | null | undefined) => string;
  fmtDateTime: (iso: string | null | undefined) => string;
  fmtRelative: (iso: string | null | undefined) => string;
  fmtNumber: (n: number | null | undefined) => string;
  errorText: (e: unknown) => string;
}

const Ctx = createContext<I18n | null>(null);

function readLang(): Lang {
  try {
    const l = localStorage.getItem('na.lang');
    if (l === 'en' || l === 'vi') return l;
  } catch { /* ignore */ }
  return 'vi';
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(readLang);
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem('na.lang', l); } catch { /* ignore */ }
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
    const errorText = (e: unknown) => {
      if (e instanceof ApiError) {
        if (e.status === 0) return t('err.network');
        if (e.code === 'last_superadmin') return t('err.last_superadmin');
        if (e.code === 'cannot_disable_self' || e.code === 'cannot_modify_self') return t('err.self');
        if (e.code === 'user_not_found') return t('err.user_not_found');
        if (e.code === 'already_admin') return t('err.already_admin');
        if (e.code === 'user_disabled') return t('err.user_disabled');
        // identity (round 3)
        if (['mfa_required', 'step_up_required', 'invalid_code', 'invalid_password', 'data_key_missing', 'passkey_invalid', 'passkey_unsupported', 'passkey_cancelled'].includes(e.code)) return t(`err.${e.code}` as TKey);
        if (e.code === 'invalid_credentials') return t('login.failed');
        if (e.status === 400 || e.status === 422 || e.code === 'validation') return t('err.validation');
        if (e.status === 429) return t('err.rate_limited');
        if (e.code === 'csrf') return t('err.csrf');
        if (e.status === 403) return t('err.forbidden');
        if (e.status === 404) return t('err.not_found');
        if (e.status === 409) return t('err.conflict');
        return t('err.generic', { code: e.code });
      }
      return t('err.generic', { code: 'unknown' });
    };
    return {
      lang, setLang, t, tx, errorText, fmtRelative,
      fmtDate: (iso) => { const dt = parse(iso); return dt ? dateFmt.format(dt) : '—'; },
      fmtDateTime: (iso) => { const dt = parse(iso); return dt ? dtFmt.format(dt) : '—'; },
      fmtNumber: (n) => (n === null || n === undefined || Number.isNaN(n) ? '—' : num.format(n)),
    };
  }, [lang, setLang]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error('I18nProvider missing');
  return v;
}
