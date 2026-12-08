// Admin-plane building blocks: status pills, role gate, usage bars and the
// reason dialog (reason → explicit second confirm) used by every mutation.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button, FormError, Pill, type Tone } from './ui';
import { Icon } from './icons';
import { useI18n } from '../i18n';
import { useSession } from '../lib/session';
import type { OrgStatus } from '../lib/types';

const STATUS_TONE: Record<OrgStatus, Tone> = { PENDING: 'wait', ACTIVE: 'ok', SUSPENDED: 'bad', REJECTED: 'neutral' };
export function StatusPill({ status }: { status: OrgStatus | string }) {
  const { tx } = useI18n();
  return <Pill tone={STATUS_TONE[status as OrgStatus] ?? 'neutral'}>{tx('status', status)}</Pill>;
}

export function EnvBadge({ env, compact }: { env: string | null; compact?: boolean }) {
  const { t } = useI18n();
  const e = (env ?? '').toUpperCase();
  const tone = e === 'PRODUCTION' ? 'prod' : e === 'STAGING' ? 'staging' : e === 'DEMO' ? 'demo' : 'unknown';
  const label = e || '—';
  return (
    <span className={`env-badge env-${tone}${compact ? ' env-compact' : ''}`} title={e ? t('app.envLabel', { env: e }) : t('app.envUnknown')}>
      <i aria-hidden="true" />
      <span className="sr-only">{e ? t('app.envLabel', { env: '' }) : t('app.envUnknown')}</span>
      {label}
    </span>
  );
}

/**
 * Wraps a mutation control. SUPERADMIN: renders as-is. SUPPORT: renders it disabled
 * inside a focusable wrapper that carries the read-only explanation as a tooltip.
 */
export function Guard({ children }: { children: (disabled: boolean) => ReactNode }) {
  const { canMutate } = useSession();
  const { t } = useI18n();
  const id = useId();
  if (canMutate) return <>{children(false)}</>;
  return (
    <span className="guard" tabIndex={0} title={t('app.readonlyHint')} aria-describedby={id}>
      {children(true)}
      <span id={id} role="tooltip" className="guard-tip">{t('app.readonlyHint')}</span>
    </span>
  );
}

export function UsageBar({ label, used, limit }: { label: string; used: number | undefined; limit: number | undefined }) {
  const { t, fmtNumber } = useI18n();
  const u = used ?? 0;
  const pct = limit && limit > 0 ? Math.min(100, Math.round((u / limit) * 100)) : 0;
  const level = !limit ? '' : u >= limit ? ' over' : pct >= 85 ? ' near' : '';
  return (
    <div className={'usage' + level}>
      <div className="usage-head">
        <span>{label}</span>
        <span className="mono num">{fmtNumber(u)}{limit ? <> / {fmtNumber(limit)}</> : null}</span>
      </div>
      {limit ? (
        <div
          className="usage-track"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={Math.min(u, limit)}
          aria-label={t('org.usageAria', { label, used: u, limit })}
        >
          <span style={{ width: `${pct}%` }} />
        </div>
      ) : null}
    </div>
  );
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function Dialog({ open, onClose, title, children, footer }:
  { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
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
      opener?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="dialog-layer">
      <div className="scrim" onClick={onClose} aria-hidden="true" />
      <div ref={ref} className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="drawer-head">
          <h2 id={titleId} className="grow">{title}</h2>
          <Button variant="ghost" size="sm" icon="x" onClick={onClose} aria-label={t('common.close')} />
        </div>
        <div className="dialog-body">{children}</div>
        {footer ? <div className="drawer-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

export type ReasonMode = 'reason' | 'note' | 'none';
export interface ReasonRequest {
  title: string;
  body: string;
  mode: ReasonMode;
  confirmLabel: string;
  danger?: boolean;
  run: (text: string) => Promise<void>;
}

/** Step 1: write the reason/note. Step 2: explicit confirm. Esc or Cancel aborts. */
export function ReasonDialog({ req, onClose }: { req: ReasonRequest | null; onClose: () => void }) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [step, setStep] = useState<1 | 2>(1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [touched, setTouched] = useState(false);
  const fid = useId();
  const hid = useId();

  useEffect(() => {
    if (req) { setText(''); setStep(req.mode === 'none' ? 2 : 1); setErr(null); setTouched(false); setBusy(false); }
  }, [req]);

  if (!req) return null;
  const trimmed = text.trim();
  const invalid = req.mode === 'reason' && trimmed.length < 5;

  const next = () => { setTouched(true); if (!invalid) setStep(2); };
  const run = async () => {
    setBusy(true); setErr(null);
    try { await req.run(trimmed); onClose(); } catch (e) { setErr(e); setStep(req.mode === 'none' ? 2 : 1); } finally { setBusy(false); }
  };

  const footer = step === 1 ? (
    <>
      <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
      <Button variant="primary" onClick={next} icon="chevron">{t('dlg.continue')}</Button>
    </>
  ) : (
    <>
      {req.mode !== 'none' ? <Button variant="ghost" onClick={() => setStep(1)} disabled={busy}>{t('dlg.edit')}</Button> : <Button variant="ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>}
      <Button variant={req.danger ? 'danger' : 'primary'} onClick={run} busy={busy} icon={req.danger ? 'alert' : 'check'} data-autofocus>
        {req.confirmLabel}
      </Button>
    </>
  );

  return (
    <Dialog open onClose={busy ? () => {} : onClose} title={req.title} footer={footer}>
      <div className="stack">
        <p className="muted">{req.body}</p>
        {step === 1 ? (
          <form className="field" onSubmit={(e) => { e.preventDefault(); next(); }} noValidate>
            <label htmlFor={fid}>
              {req.mode === 'reason' ? t('dlg.reason') : t('dlg.note')}
              {req.mode === 'note' ? <span className="faint"> ({t('common.optional')})</span> : null}
            </label>
            <textarea
              id={fid}
              className={'textarea' + (touched && invalid ? ' is-invalid' : '')}
              rows={3}
              maxLength={500}
              value={text}
              required={req.mode === 'reason'}
              aria-invalid={touched && invalid ? true : undefined}
              aria-describedby={hid}
              onChange={(e) => setText(e.target.value)}
              data-autofocus
            />
            <p className="help" id={hid}>{req.mode === 'reason' ? t('dlg.reasonHelp') : t('dlg.noteHelp')}</p>
            {touched && invalid ? <p className="field-error" role="alert">{t('dlg.reasonShort')}</p> : null}
          </form>
        ) : (
          <div className="confirm-box" role="alert">
            <Icon name="alert" />
            <div className="stack-sm">
              <strong>{t('dlg.confirmQ')}</strong>
              {trimmed ? <blockquote className="quote break">{trimmed}</blockquote> : null}
            </div>
          </div>
        )}
        <FormError error={err} />
      </div>
    </Dialog>
  );
}

/** Redacted audit meta → compact `k: v` text; never expands nested objects beyond one level. */
export function MetaText({ meta }: { meta: unknown }) {
  let m: unknown = meta;
  if (typeof meta === 'string') { try { m = JSON.parse(meta); } catch { return <span className="mono small break">{meta}</span>; } }
  if (!m || typeof m !== 'object') return <span className="faint">—</span>;
  const entries = Object.entries(m as Record<string, unknown>);
  if (!entries.length) return <span className="faint">—</span>;
  return (
    <span className="meta-list">
      {entries.map(([k, v]) => (
        <span key={k} className="mono small break"><span className="faint">{k}:</span> {typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
      ))}
    </span>
  );
}
