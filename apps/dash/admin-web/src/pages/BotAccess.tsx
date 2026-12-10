// 0014: Telegram bot access for one organization — issue / re-issue / revoke the secret key (SUPERADMIN + step-up).
// The key is shown once, right after issuing; the org enters it in Dash → Notifications → Telegram bot.
import { useState } from 'react';
import { api, useQuery } from '../lib/api';
import { useI18n } from '../i18n';
import { Button, ConfirmButton, Frame, Loadable, Notice, Pill, useToast, type Tone } from '../components/ui';
import { Guard } from '../components/admin';

interface Access { state: 'NONE' | 'ISSUED' | 'ACTIVE' | 'REVOKED'; key_prefix: string | null; issued_at: string | null; activated_at: string | null; revoked_at: string | null; note: string | null }
const TONE: Record<Access['state'], Tone> = { NONE: 'neutral', ISSUED: 'wait', ACTIVE: 'ok', REVOKED: 'bad' };

export function BotAccessPanel({ orgId }: { orgId: string }) {
  const { t, fmtDateTime } = useI18n();
  const toast = useToast();
  const q = useQuery<{ access: Access }>(`/admin/bot/orgs/${encodeURIComponent(orgId)}`);
  const [key, setKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const issue = async () => {
    setBusy(true);
    try {
      const r = await api<{ key: string }>(`/admin/bot/orgs/${encodeURIComponent(orgId)}/key`, { body: {} });
      setKey(r.key); q.reload();
    } catch (e) { toast(String((e as Error).message), 'bad'); } finally { setBusy(false); }
  };
  const revoke = async () => {
    try { await api(`/admin/bot/orgs/${encodeURIComponent(orgId)}/revoke`, { body: {} }); setKey(null); q.reload(); toast(t('bot.revoked')); }
    catch (e) { toast(String((e as Error).message), 'bad'); }
  };

  return (
    <Frame title={t('bot.title')} sub={t('bot.sub')}>
      <Loadable q={q} rows={2}>
        {({ access: a }) => (
          <div className="stack">
            <dl className="facts">
              <dt>{t('common.status')}</dt><dd><Pill tone={TONE[a.state]}>{t(`bot.state.${a.state}` as never)}</Pill></dd>
              <dt>{t('bot.prefix')}</dt><dd className="mono">{a.key_prefix ? `nbk_${a.key_prefix}_…` : '—'}</dd>
              <dt>{t('bot.issuedAt')}</dt><dd>{fmtDateTime(a.issued_at)}</dd>
              <dt>{t('bot.activatedAt')}</dt><dd>{fmtDateTime(a.activated_at)}</dd>
            </dl>
            {key ? (
              <Notice tone="warn" icon="key">
                <div className="stack">
                  <span>{t('bot.once')}</span>
                  <code className="mono break" style={{ userSelect: 'all' }}>{key}</code>
                  <div><Button size="sm" icon="copy" onClick={() => { void navigator.clipboard?.writeText(key); toast(t('bot.copied')); }}>{t('bot.copy')}</Button></div>
                </div>
              </Notice>
            ) : null}
            <Guard>{(dis) => (
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <Button variant="primary" icon="key" busy={busy} disabled={dis} onClick={() => void issue()}>
                  {a.state === 'NONE' ? t('bot.issue') : t('bot.reissue')}
                </Button>
                {a.state === 'ISSUED' || a.state === 'ACTIVE'
                  ? <ConfirmButton icon="lock" disabled={dis} onConfirm={() => void revoke()}>{t('bot.revoke')}</ConfirmButton> : null}
              </div>
            )}</Guard>
          </div>
        )}
      </Loadable>
    </Frame>
  );
}
