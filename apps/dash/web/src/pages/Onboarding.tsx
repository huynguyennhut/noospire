// Onboarding wizard (assets agent, round 3): website → ownership proof → subdomain discovery →
// scope approval → scan profile. Progress is kept in the URL (?d=&w=&step=) so a reload resumes.
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiError, newIdempotencyKey, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n, fieldErrors, type TKey } from '../i18n';
import type { Asset } from '../lib/types';
import { Button, F, FormError, Frame, Notice, PageHead, Pill, Skeleton, useDocTitle, useToast } from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { ChallengeCard, MethodChoice, ScopeList, VerificationPill, useCan, type Method, type Verification } from './Ownership';
import './ownership.css';

type OAsset = Asset & { verification_status?: string; scope_status?: string };
const STEPS: TKey[] = ['onb.step1', 'onb.step2', 'onb.step3', 'onb.step4', 'onb.step5'];
const CONSENT_VERSION = '2026-12-onboarding-v1';

interface Profile { id: string; name_vi?: string; name_en?: string; explain_vi?: string; explain_en?: string; max_tier?: string; requires_consent?: number | boolean }
const FALLBACK_PROFILES: Profile[] = [
  { id: 'QUICK', max_tier: 'L0', requires_consent: 0 },
  { id: 'STANDARD', max_tier: 'L1', requires_consent: 1 },
  { id: 'ADVANCED', max_tier: 'L1', requires_consent: 1 },
];

interface DiscoveryResult {
  run: { domain: string; ct_names: number; created: number; existing: number; capped: boolean };
  items: { id: string; hostname: string; status: 'NEW' | 'EXISTING'; exposure?: string }[];
}

const verifiedish = (s?: string) => s === 'VERIFIED' || s === 'INHERITED';

export function OnboardingPage() {
  useDocTitle('onb.title');
  const { t } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const can = useCan();
  const [params, setParams] = useSearchParams();
  const step = Math.min(5, Math.max(1, Number(params.get('step')) || 1));
  const dId = params.get('d') ?? '';
  const wId = params.get('w') ?? '';
  const domainQ = useQuery<OAsset>(dId ? `/orgs/${org.orgId}/assets/${dId}` : null);
  const webQ = useQuery<OAsset>(wId ? `/orgs/${org.orgId}/assets/${wId}` : null);
  const go = (next: Record<string, string>) => {
    const n = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) n.set(k, v);
    setParams(n);
  };
  const reloadAssets = () => { domainQ.reload(); webQ.reload(); };

  if (!can('asset.write')) {
    return <><PageHead title={t('onb.title')} /><Frame><Notice tone="warn" icon="lock">{t('state.forbidden.body')}</Notice></Frame></>;
  }
  const loadingAssets = (dId && !domainQ.data && !domainQ.error) || (wId && !webQ.data && !webQ.error);

  return (
    <>
      <PageHead title={t('onb.title')} lede={t('onb.lede')} />
      <ol className="wizard-steps" aria-label={t('onb.stepOf', { n: step })}>
        {STEPS.map((k, i) => (
          <li key={k} aria-current={i + 1 === step ? 'step' : undefined} className={i + 1 < step ? 'done' : ''}><span>{t(k)}</span></li>
        ))}
      </ol>
      <div className="wizard-body">
        {domainQ.error || webQ.error ? (
          <Frame><Notice tone="bad" icon="alert">{t('state.notFound.body')}</Notice><p><Link to={href('onboarding')}>{t('onb.back')}</Link></p></Frame>
        ) : loadingAssets ? <Frame><Skeleton rows={4} /></Frame> : step === 1 || !domainQ.data || !webQ.data ? (
          <StepWebsite onDone={(d, w) => go({ d: d.id, w: w.id, step: '2' })} />
        ) : step === 2 ? (
          <StepVerify domain={domainQ.data} web={webQ.data} onChanged={reloadAssets}
            onNext={(viaDns) => go({ step: viaDns ? '3' : '5' })} />
        ) : step === 3 ? (
          <StepDiscover domain={domainQ.data} onNext={() => go({ step: '4' })} onSkip={() => go({ step: '5' })} />
        ) : step === 4 ? (
          <Frame title={t('onb.step4')}>
            <div className="stack">
              <ScopeList parentId={domainQ.data.id} />
              <div className="btn-row"><Button variant="ghost" onClick={() => go({ step: '3' })}>{t('onb.back')}</Button><Button variant="primary" onClick={() => go({ step: '5' })}>{t('onb.next')}</Button></div>
            </div>
          </Frame>
        ) : (
          <StepProfile web={webQ.data} />
        )}
      </div>
    </>
  );
}

function StepWebsite({ onDone }: { onDone: (d: OAsset, w: OAsset) => void }) {
  const { t } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [project, setProject] = useState(org.projectId || org.projects[0]?.id || '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const fe = fieldErrors(err);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const r = await api<{ domain: OAsset; web: OAsset }>(`/orgs/${org.orgId}/assets/onboard`, { body: { url: url.trim(), project_id: project || undefined } });
      toast(t('onb.created', { domain: r.domain.identifier, web: r.web.identifier }));
      onDone(r.domain, r.web);
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  return (
    <Frame title={t('onb.step1')}>
      <form className="stack" onSubmit={submit}>
        <F label={t('onb.url')} help={t('onb.url.help')} error={fe.url ? t('err.validation') : undefined}>{(id) => (
          <input id={id} className="input" type="text" inputMode="url" autoComplete="url" required placeholder="https://www.congty.vn" value={url} onChange={(e) => setUrl(e.target.value)} data-autofocus />
        )}</F>
        {org.projects.length > 1 ? (
          <F label={t('onb.project')}>{(id) => (
            <select id={id} className="select" value={project} onChange={(e) => setProject(e.target.value)}>
              {org.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}</F>
        ) : null}
        <FormError error={err} />
        <div className="btn-row"><Button variant="primary" type="submit" busy={busy} disabled={!url.trim()}>{t('onb.next')}</Button></div>
      </form>
    </Frame>
  );
}

function StepVerify({ domain, web, onChanged, onNext }: { domain: OAsset; web: OAsset; onChanged: () => void; onNext: (viaDns: boolean) => void }) {
  const { t } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const host = new URL(web.identifier.startsWith('http') ? web.identifier : `https://${web.identifier}`).hostname;
  const [method, setMethod] = useState<Method>('DNS_TXT');
  const [v, setV] = useState<Verification | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const domainOk = domain.verification_status === 'VERIFIED';
  const webOk = verifiedish(web.verification_status);

  const start = async () => {
    setBusy(true); setErr(null);
    try {
      const target = method === 'DNS_TXT' ? domain.id : web.id;
      setV(await api<Verification>(`/orgs/${org.orgId}/ownership`, { body: { asset_id: target, method } }));
      onChanged();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  if (domainOk || webOk) {
    return (
      <Frame title={t('onb.step2')}>
        <div className="stack">
          <p className="row-gap"><strong>{domainOk ? domain.identifier : host}</strong><VerificationPill status={domainOk ? 'VERIFIED' : web.verification_status} /></p>
          {!domainOk ? <Notice icon="info">{t('onb.verifiedHttp', { host, domain: domain.identifier })}</Notice> : null}
          <div className="btn-row"><Button variant="primary" onClick={() => onNext(domainOk)}>{t('onb.next')}</Button></div>
        </div>
      </Frame>
    );
  }
  return (
    <Frame title={t('onb.choose', { host: domain.identifier })} sub={t('onb.chooseWhy')}>
      <div className="stack">
        {!v ? (
          <>
            <MethodChoice methods={['DNS_TXT', 'HTTP_FILE', 'HTML_META']} value={method} onChange={setMethod} />
            <FormError error={err} />
            <div className="btn-row">
              <Link className="btn btn-ghost" to={href(`assets/${web.id}`)}>{t('onb.later')}</Link>
              <Button variant="primary" busy={busy} onClick={start}>{t('onb.next')}</Button>
            </div>
          </>
        ) : (
          <>
            <ChallengeCard v={v} onChange={setV} onVerified={() => { onChanged(); }} />
            <div className="btn-row">
              <Button variant="ghost" onClick={() => setV(null)}>{t('onb.back')}</Button>
              <Link className="btn btn-ghost" to={href(`assets/${web.id}`)}>{t('onb.later')}</Link>
            </div>
          </>
        )}
      </div>
    </Frame>
  );
}

function StepDiscover({ domain, onNext, onSkip }: { domain: OAsset; onNext: () => void; onSkip: () => void }) {
  const { t, tx } = useI18n();
  const org = useOrg();
  const can = useCan();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [res, setRes] = useState<DiscoveryResult | null>(null);
  const run = async () => {
    setBusy(true); setErr(null);
    try { setRes(await api<DiscoveryResult>(`/orgs/${org.orgId}/discovery/run`, { body: { asset_id: domain.id } })); }
    catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  const verified = domain.verification_status === 'VERIFIED';
  const unavailable = err instanceof ApiError && err.code === 'discovery_unavailable';
  return (
    <Frame title={t('onb.step3')}>
      <div className="stack">
        {!verified ? <Notice tone="warn" icon="info">{t('onb.discover.needDns')}</Notice> : <p className="muted">{t('onb.discover.intro', { domain: domain.identifier })}</p>}
        {unavailable ? <Notice tone="warn" icon="alert">{t('onb.discover.unavailable')}</Notice> : <FormError error={err} />}
        {res ? (
          <div className="stack-sm" aria-live="polite">
            <p><strong>{t('onb.discover.result', { total: res.run.ct_names, created: res.run.created, existing: res.run.existing })}</strong></p>
            {res.run.capped ? <Notice tone="warn" icon="info">{t('onb.discover.capped')}</Notice> : null}
            {res.items.length === 0 ? <p className="muted">{t('onb.discover.none')}</p> : (
              <ul className="list list-boxed">
                {res.items.slice(0, 50).map((x) => (
                  <li key={x.id} className="list-row">
                    <Pill tone={x.status === 'NEW' ? 'wait' : 'neutral'}>{x.status === 'NEW' ? t('onb.discover.new') : t('onb.discover.existing')}</Pill>
                    <span className="mono grow min0 ellipsis">{x.hostname}</span>
                    {x.exposure ? <span className="faint small">{tx('exp', x.exposure)}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
        <div className="btn-row">
          <Button variant="ghost" onClick={onSkip}>{t('onb.later')}</Button>
          {!res && verified && can('scan.run') ? <Button variant="primary" icon="search" busy={busy} onClick={run}>{t('onb.discover.run')}</Button> : null}
          {res ? <Button variant="primary" onClick={onNext}>{t('onb.next')}</Button> : null}
        </div>
      </div>
    </Frame>
  );
}

function StepProfile({ web }: { web: OAsset }) {
  const { t, lang, errorText } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const can = useCan();
  const profQ = useQuery<Profile[] | { items: Profile[] }>(`/orgs/${org.orgId}/scan-profiles`);
  const [pid, setPid] = useState('QUICK');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'warn' | 'bad'; text: string } | null>(null);
  const [key] = useState(newIdempotencyKey);
  const host = (() => { try { return new URL(web.identifier.startsWith('http') ? web.identifier : `https://${web.identifier}`).hostname; } catch { return web.identifier; } })();
  const fromApi = profQ.data ? (Array.isArray(profQ.data) ? profQ.data : profQ.data.items ?? []) : [];
  const profiles = fromApi.length ? fromApi : FALLBACK_PROFILES;
  const scansMissing = profQ.error?.status === 404;
  const cur = profiles.find((p) => p.id === pid) ?? profiles[0];
  const needsConsent = !!cur && (!!cur.requires_consent || (cur.max_tier ?? 'L0') !== 'L0');
  useEffect(() => { setConsent(false); }, [pid]);

  const label = (p: Profile) => (lang === 'vi' ? p.name_vi : p.name_en) || t(`onb.profile.${p.id}` as TKey);
  const explain = (p: Profile) => (lang === 'vi' ? p.explain_vi : p.explain_en) || t(`onb.profile.${p.id}.explain` as TKey);

  const startScan = async () => {
    setBusy(true); setMsg(null);
    try {
      await api(`/orgs/${org.orgId}/scans`, {
        body: { asset_id: web.id, profile_id: cur.id, ...(needsConsent ? { consent: { accepted: true, text_version: CONSENT_VERSION } } : {}) },
        headers: { 'Idempotency-Key': key },
      });
      setMsg({ tone: 'ok', text: t('onb.started') });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && e.code === 'not_found') setMsg({ tone: 'warn', text: t('onb.scanSoon') });
      else if (e instanceof ApiError && ['ownership_required', 'scope_required', 'consent_required', 'concurrency_limit', 'quota_scans'].includes(e.code)) {
        setMsg({ tone: 'bad', text: t(`onb.err.${e.code}` as TKey) });
      } else setMsg({ tone: 'bad', text: errorText(e) });
    } finally { setBusy(false); }
  };

  return (
    <Frame title={t('onb.step5')} sub={t('onb.profile.intro', { host })}>
      <div className="stack">
        <p className="row-gap"><strong>{host}</strong><VerificationPill status={web.verification_status} /></p>
        {!verifiedish(web.verification_status) ? <Notice tone="warn" icon="alert">{t('onb.err.ownership_required')}</Notice> : null}
        {profQ.loading && !profQ.data ? <Skeleton rows={3} /> : (
          <div className="method-grid" role="radiogroup" aria-label={t('onb.step5')}>
            {profiles.map((p) => (
              <label key={p.id} className={'method-card profile-card' + (pid === p.id ? ' selected' : '')}>
                <input type="radio" name="profile" value={p.id} checked={pid === p.id} onChange={() => setPid(p.id)} />
                <span className="stack-sm">
                  <strong>{label(p)} {p.id === 'QUICK' ? <span className="tag">{t('onb.recommended')}</span> : null}</strong>
                  <span className="muted small">{explain(p)}</span>
                </span>
              </label>
            ))}
          </div>
        )}
        {needsConsent ? (
          <label className="check consent">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            <span>{t('onb.consent', { host })}</span>
          </label>
        ) : null}
        {scansMissing && !msg ? <Notice icon="info">{t('onb.scanSoon')}</Notice> : null}
        {msg ? <Notice tone={msg.tone} icon={msg.tone === 'ok' ? 'check' : 'info'}>{msg.text}</Notice> : null}
        <div className="btn-row">
          <Link className="btn btn-ghost" to={href(`assets/${web.id}`)}>{t('onb.finish')}</Link>
          {can('scan.run') && msg?.tone !== 'ok' ? (
            <Button variant="primary" busy={busy} disabled={needsConsent && !consent} onClick={startScan}>{t('onb.start')}</Button>
          ) : null}
        </div>
      </div>
    </Frame>
  );
}
