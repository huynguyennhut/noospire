// OWNER: identity (round 3). Global step-up dialog. api.ts calls the registered handler on
// 403 step_up_required; the promise resolves true after a successful re-auth and the original
// request is retried once, so every privileged action (approve, suspend, plan, …) just works.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Field, Notice } from './ui';
import { useI18n } from '../i18n';
import { api, setMfaRequiredHandler, setStepUpHandler } from '../lib/api';
import { useSession } from '../lib/session';
import { passkeyLogin, passkeySupported } from '../lib/passkey';

export function StepUpHost() {
  const { t, errorText } = useI18n();
  const { mfa, refresh } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const waiters = useRef<((ok: boolean) => void)[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const pid = useId(), cid = useId(), tid = useId();

  useEffect(() => {
    setStepUpHandler(() => new Promise<boolean>((resolve) => {
      waiters.current.push(resolve);
      setPassword(''); setCode(''); setErr(null); setOpen(true);
    }));
    setMfaRequiredHandler(() => { void refresh().then(() => navigate('/mfa', { replace: true })); });
    return () => { setStepUpHandler(null); setMfaRequiredHandler(null); };
  }, [navigate, refresh]);

  const settle = (ok: boolean) => {
    const w = waiters.current; waiters.current = [];
    setOpen(false);
    w.forEach((fn) => fn(ok));
  };

  // Capture-phase keys so an underlying dialog does not also react to Esc/Tab.
  useEffect(() => {
    if (!open) return;
    const node = ref.current;
    window.setTimeout(() => node?.querySelector<HTMLInputElement>('input')?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); settle(false); return; }
      if (e.key !== 'Tab' || !node) return;
      e.stopImmediatePropagation();
      const items = Array.from(node.querySelectorAll<HTMLElement>('button:not([disabled]),input:not([disabled])'));
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open) return null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('pw'); setErr(null);
    try { await api('/auth/step-up', { body: { password, code: code.trim() }, noStepUp: true }); await refresh(); settle(true); }
    catch (x) { setErr(x); } finally { setBusy(null); }
  };
  const withPasskey = async () => {
    setBusy('pk'); setErr(null);
    try { await passkeyLogin(); await refresh(); settle(true); } catch (x) { setErr(x); } finally { setBusy(null); }
  };

  return (
    <div className="dialog-layer stepup-layer">
      <div className="scrim" onClick={() => settle(false)} aria-hidden="true" />
      <div ref={ref} className="dialog" role="dialog" aria-modal="true" aria-labelledby={tid}>
        <div className="drawer-head">
          <h2 id={tid} className="grow">{t('stepup.title')}</h2>
          <Button variant="ghost" size="sm" icon="x" onClick={() => settle(false)} aria-label={t('common.close')} />
        </div>
        <form className="dialog-body stack" onSubmit={submit} noValidate>
          <p className="muted">{t('stepup.lede')}</p>
          <Field label={t('stepup.password')} htmlFor={pid}>
            <input id={pid} className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <Field label={t('mfa.code')} htmlFor={cid}>
            <input id={cid} className="input mono otp-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
          </Field>
          {err ? <Notice tone="bad" icon="alert"><span role="alert">{errorText(err)}</span></Notice> : null}
          <div className="btn-row btn-row-end">
            {mfa && mfa.passkeys > 0 && passkeySupported() ? <Button icon="key" busy={busy === 'pk'} onClick={withPasskey}>{t('stepup.passkey')}</Button> : null}
            <Button onClick={() => settle(false)}>{t('common.cancel')}</Button>
            <Button type="submit" variant="primary" busy={busy === 'pw'} disabled={!password || code.length !== 6}>{t('stepup.submit')}</Button>
          </div>
        </form>
      </div>
    </div>
  );
}
