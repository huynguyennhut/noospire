import {
  createContext, useCallback, useContext, useEffect, useId, useRef, useState,
  type ButtonHTMLAttributes, type ReactNode,
} from 'react';
import { Icon, type IconName } from './icons';
import { useI18n, type TKey } from '../i18n';
import { ApiError, type Query } from '../lib/api';
import type { Severity, SevCounts } from '../lib/types';
import { SEVERITIES } from '../lib/types';

// ---------- Buttons ----------

type BtnVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export function Button({ variant = 'secondary', size, icon, busy, children, className, ...rest }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm'; icon?: IconName; busy?: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || busy}
      aria-busy={busy || undefined}
      className={['btn', `btn-${variant}`, size === 'sm' ? 'btn-sm' : '', className ?? ''].join(' ').trim()}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

/** Two-step destructive confirm: first press arms for 4s, second press runs. */
export function ConfirmButton({ onConfirm, children, icon, size = 'sm', busy, disabled }:
  { onConfirm: () => void; children: ReactNode; icon?: IconName; size?: 'sm'; busy?: boolean; disabled?: boolean }) {
  const { t } = useI18n();
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const h = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(h);
  }, [armed]);
  return (
    <Button
      variant={armed ? 'danger' : 'ghost'}
      size={size}
      icon={armed ? 'alert' : icon}
      busy={busy}
      disabled={disabled}
      className={armed ? 'armed' : ''}
      onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}
    >
      {armed ? t('common.confirm') : children}
    </Button>
  );
}

export function CopyButton({ value, label }: { value: string; label?: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      icon={done ? 'check' : 'copy'}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setDone(true); toast(t('common.copied'));
          window.setTimeout(() => setDone(false), 1600);
        } catch { /* clipboard unavailable: the value stays selectable */ }
      }}
    >
      {label ?? t('common.copy')}
    </Button>
  );
}

/** A value shown once (token, invite URL), selectable, with a copy button. */
export function SecretOnce({ title, warning, value, onDone, doneLabel }:
  { title: string; warning: string; value: string; onDone: () => void; doneLabel: string }) {
  return (
    <div className="notice notice-warn secret-once" role="alert">
      <Icon name="key" />
      <div className="stack-sm grow">
        <strong>{title}</strong>
        <p>{warning}</p>
        <div className="copy-row">
          <input className="input mono" readOnly value={value} aria-label={title} onFocus={(e) => e.currentTarget.select()} />
          <CopyButton value={value} />
        </div>
        <div><Button size="sm" variant="primary" onClick={onDone}>{doneLabel}</Button></div>
      </div>
    </div>
  );
}

// ---------- Form fields ----------

export function Field({ label, help, error, children, optional, htmlFor }:
  { label: string; help?: string; error?: string; children: ReactNode; optional?: boolean; htmlFor?: string }) {
  const { t } = useI18n();
  return (
    <div className={'field' + (error ? ' invalid' : '')}>
      <label htmlFor={htmlFor}>{label}{optional ? <span className="faint"> ({t('common.optional')})</span> : null}</label>
      {children}
      {help ? <p className="help">{help}</p> : null}
      {error ? <p className="field-error" role="alert">{error}</p> : null}
    </div>
  );
}

/** Field with auto-wired id for a single control rendered via render-prop. */
export function F({ label, help, error, optional, children }:
  { label: string; help?: string; error?: string; optional?: boolean; children: (id: string) => ReactNode }) {
  const id = useId();
  return <Field label={label} help={help} error={error} optional={optional} htmlFor={id}>{children(id)}</Field>;
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <label className="switch-row">
      <button type="button" role="switch" aria-checked={checked} className="switch" disabled={disabled} onClick={() => onChange(!checked)}>
        <span />
      </button>
      <span>{label}</span>
    </label>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }:
  { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

// ---------- Severity, pills ----------

export function SevChip({ sev }: { sev: Severity }) {
  const { tx } = useI18n();
  return <span className={`chip sev-${sev.toLowerCase()}`}><i aria-hidden="true" />{tx('sev', sev)}</span>;
}

export function SevCells({ counts, large }: { counts?: SevCounts; large?: boolean }) {
  const { t, tx } = useI18n();
  const c = (s: Severity) => counts?.[s] ?? 0;
  return (
    <span
      className={'sev-cells' + (large ? ' sev-cells-lg' : '')}
      role="img"
      aria-label={t('sev.groupAria', { c: c('CRITICAL'), h: c('HIGH'), m: c('MEDIUM'), l: c('LOW'), i: c('INFO') })}
    >
      {SEVERITIES.map((s) => (
        <span key={s} className={'sev-cell' + (c(s) > 0 ? ` sev-${s.toLowerCase()}` : ' zero')} title={tx('sev', s)}>
          <b>{c(s)}</b>
          {large ? <small>{tx('sev', s)}</small> : null}
        </span>
      ))}
    </span>
  );
}

export type Tone = 'ok' | 'wait' | 'bad' | 'run' | 'neutral';
export function Pill({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`pill pill-${tone}`}><i aria-hidden="true" />{children}</span>;
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className="tag">{children}</span>;
}

// ---------- States ----------

export function Skeleton({ rows = 5 }: { rows?: number }) {
  const { t } = useI18n();
  return (
    <div className="skeleton" role="status" aria-live="polite">
      <span className="sr-only">{t('common.loading')}</span>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="sk-row" style={{ width: `${92 - (i % 3) * 14}%` }} />)}
    </div>
  );
}

export function Empty({ icon = 'inbox', title, body, action }: { icon?: IconName; title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={22} />
      <h3>{title}</h3>
      {body ? <p>{body}</p> : null}
      {action}
    </div>
  );
}

export function Forbidden() {
  const { t } = useI18n();
  return <Empty icon="lock" title={t('state.forbidden.title')} body={t('state.forbidden.body')} />;
}

export function ErrorState({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  const { t } = useI18n();
  if (error.forbidden) return <Forbidden />;
  if (error.notFound) return <Empty icon="search" title={t('state.notFound.title')} body={t('state.notFound.body')} />;
  return (
    <div className="empty" role="alert">
      <Icon name="alert" size={22} />
      <h3>{t('state.error.title')}</h3>
      <p>{error.status === 0 ? t('state.error.network') : t('state.error.generic', { code: error.code })}</p>
      {onRetry ? <Button icon="refresh" onClick={onRetry}>{t('common.retry')}</Button> : null}
    </div>
  );
}

/** Renders skeleton → error/forbidden → children(data). Keeps data visible while reloading. */
export function Loadable<T>({ q, rows, children }: { q: Query<T>; rows?: number; children: (d: T) => ReactNode }) {
  if (q.data !== undefined) return <>{children(q.data)}</>;
  if (q.error) return <ErrorState error={q.error} onRetry={q.reload} />;
  return <Skeleton rows={rows} />;
}

export function Notice({ tone = 'neutral', icon = 'info', children }: { tone?: 'neutral' | 'ok' | 'warn' | 'bad'; icon?: IconName; children: ReactNode }) {
  return <div className={`notice notice-${tone}`}><Icon name={icon} /><div>{children}</div></div>;
}

// ---------- Layout ----------

export function PageHead({ title, lede, actions }: { title: string; lede?: string; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {lede ? <p className="lede">{lede}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function Frame({ title, sub, actions, flush, children, id }:
  { title?: ReactNode; sub?: ReactNode; actions?: ReactNode; flush?: boolean; children: ReactNode; id?: string }) {
  const hid = useId();
  return (
    <section className="frame" aria-labelledby={title ? hid : undefined} id={id}>
      {title ? (
        <div className="frame-head">
          <div><h2 id={hid}>{title}</h2>{sub ? <p className="sub">{sub}</p> : null}</div>
          {actions ? <div className="frame-actions">{actions}</div> : null}
        </div>
      ) : null}
      <div className={flush ? 'frame-body flush' : 'frame-body'}>{children}</div>
    </section>
  );
}

export function Tabs<T extends string>({ value, tabs, onChange, label }:
  { value: T; tabs: { value: T; label: string; count?: number }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((tb) => (
        <button
          key={tb.value}
          type="button"
          role="tab"
          aria-selected={tb.value === value}
          tabIndex={tb.value === value ? 0 : -1}
          onClick={() => onChange(tb.value)}
          onKeyDown={(e) => {
            const i = tabs.findIndex((x) => x.value === value);
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const n = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
              onChange(n.value);
              const parent = e.currentTarget.parentElement;
              window.setTimeout(() => (parent?.querySelector('[aria-selected="true"]') as HTMLElement | null)?.focus(), 0);
            }
          }}
        >
          {tb.label}{tb.count !== undefined ? <span className="count">{tb.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Pager({ page, size, total, onPage }: { page: number; size: number; total: number; onPage: (p: number) => void }) {
  const { t } = useI18n();
  const pages = Math.max(1, Math.ceil(total / size));
  if (total <= size && page === 1) return null;
  return (
    <nav className="pager" aria-label={t('common.pageOf', { page, pages, total })}>
      <span className="faint num">{t('common.pageOf', { page, pages, total })}</span>
      <Button size="sm" icon="back" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label={t('common.prev')} />
      <Button size="sm" icon="chevron" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label={t('common.next')} />
    </nav>
  );
}

// ---------- Drawer ----------

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function Drawer({ open, onClose, title, sub, children, footer, wide }:
  { open: boolean; onClose: () => void; title: ReactNode; sub?: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const node = ref.current;
    window.setTimeout(() => {
      const first = node?.querySelector<HTMLElement>('[data-autofocus]') ?? node?.querySelector<HTMLElement>(FOCUSABLE);
      first?.focus();
    }, 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeRef.current(); return; }
      if (e.key !== 'Tab' || !node) return;
      const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      opener.current?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="drawer-layer">
      <div className="scrim" onClick={onClose} aria-hidden="true" />
      <div ref={ref} className={'drawer' + (wide ? ' drawer-wide' : '')} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="drawer-head">
          <div className="grow">
            <h2 id={titleId}>{title}</h2>
            {sub ? <div className="drawer-sub">{sub}</div> : null}
          </div>
          <Button variant="ghost" size="sm" icon="x" onClick={onClose} aria-label={t('common.close')} />
        </div>
        <div className="drawer-body">{children}</div>
        {footer ? <div className="drawer-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

// ---------- Toasts ----------

interface ToastItem { id: number; text: string; tone: 'ok' | 'bad' }
const ToastCtx = createContext<(text: string, tone?: 'ok' | 'bad') => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const push = useCallback((text: string, tone: 'ok' | 'bad' = 'ok') => {
    const id = ++seq.current;
    setItems((xs) => [...xs.slice(-3), { id, text, tone }]);
    window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), tone === 'bad' ? 7000 : 4000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite" aria-atomic="false">
        {items.map((x) => (
          <div key={x.id} className={`toast toast-${x.tone}`}>
            <Icon name={x.tone === 'ok' ? 'check' : 'alert'} />
            <span>{x.text}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- Misc ----------

export function useDocTitle(key: TKey) {
  const { t } = useI18n();
  useEffect(() => { document.title = `${t(key)} · Noospire Dash`; }, [t, key]);
}

/** Plan-quota and org-lifecycle refusals are also announced as a toast (they are not field errors). */
const TOAST_CODES = /^(quota_|org_)/;

export function FormError({ error }: { error: unknown }) {
  const { errorText } = useI18n();
  const toast = useToast();
  useEffect(() => {
    if (error instanceof ApiError && TOAST_CODES.test(error.code)) toast(errorText(error), 'bad');
  }, [error]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!error) return null;
  return <Notice tone="bad" icon="alert"><span role="alert">{errorText(error)}</span></Notice>;
}
