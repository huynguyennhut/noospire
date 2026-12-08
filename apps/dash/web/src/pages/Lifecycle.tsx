// Waiting / rejected screen for organizations that the platform has not activated (round 2).
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n';
import { useSession } from '../lib/session';
import type { OrgMe } from '../lib/types';
import { Button, Notice, Pill } from '../components/ui';
import { AuthLayout } from './Auth';
import { UnverifiedBanner } from './Identity';

const SUPPORT_EMAIL = (import.meta.env.VITE_SUPPORT_EMAIL as string | undefined)?.trim() || '';

export function LifecycleScreen({ orgId, me, onRecheck }: { orgId: string; me: OrgMe; onRecheck: () => void }) {
  const { t, tx, fmtDateTime } = useI18n();
  const session = useSession();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const rejected = me.status === 'REJECTED';
  useEffect(() => {
    document.title = `${t(rejected ? 'lc.rejected.title' : 'lc.pending.title')} · Noospire Dash`;
  }, [t, rejected]);
  const others = (session.me?.orgs ?? []).filter((o) => o.id !== orgId);

  const recheck = async () => {
    setBusy(true);
    try { await session.refresh(); onRecheck(); } finally { setBusy(false); }
  };

  return (
    <AuthLayout wide>
      <div className="lc-head">
        <Pill tone={rejected ? 'bad' : 'wait'}>{tx('org.st', me.status ?? 'PENDING')}</Pill>
      </div>
      <h1>{t(rejected ? 'lc.rejected.title' : 'lc.pending.title')}</h1>
      <p className="lede">{t(rejected ? 'lc.rejected.body' : 'lc.pending.body', { org: me.org.name })}</p>

      <UnverifiedBanner />
      <dl className="facts lc-facts">
        <dt>{t('lc.status')}</dt><dd>{tx('org.st', me.status ?? 'PENDING')}</dd>
        {me.org.created_at ? <><dt>{t('lc.submitted')}</dt><dd>{fmtDateTime(me.org.created_at)}</dd></> : null}
        {me.org.reviewed_at ? <><dt>{t('lc.reviewed')}</dt><dd>{fmtDateTime(me.org.reviewed_at)}</dd></> : null}
      </dl>
      {rejected && me.status_reason ? (
        <Notice tone="bad" icon="alert"><span><strong>{t('lc.reason')}:</strong> {me.status_reason}</span></Notice>
      ) : null}

      <section className="stack">
        <h2 className="h3">{t('lc.next.title')}</h2>
        <ol className="lc-steps">
          {rejected
            ? <><li>{t('lc.next.rejected.1')}</li><li>{t('lc.next.rejected.2')}</li></>
            : <><li>{t('lc.next.pending.1')}</li><li>{t('lc.next.pending.2')}</li><li>{t('lc.next.pending.3')}</li></>}
        </ol>
      </section>

      <p className="muted small">
        {SUPPORT_EMAIL ? <>{t('lc.contact')} <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.</> : t('lc.contact.generic')}
      </p>

      <div className="btn-row">
        {!rejected ? <Button variant="primary" icon="refresh" busy={busy} onClick={recheck}>{t('lc.refresh')}</Button> : null}
        {others.length ? (
          <select className="select" aria-label={t('lc.otherOrg')} value="" onChange={(e) => e.target.value && navigate(`/o/${e.target.value}/overview`)}>
            <option value="">{t('lc.otherOrg')}</option>
            {others.map((o) => <option key={o.id} value={o.id}>{o.name}{o.status && o.status !== 'ACTIVE' ? ` · ${tx('org.st', o.status)}` : ''}</option>)}
          </select>
        ) : null}
        <Button variant="ghost" icon="logout" onClick={async () => { await session.logout(); navigate('/login', { replace: true }); }}>{t('top.logout')}</Button>
      </div>
    </AuthLayout>
  );
}
