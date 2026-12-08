import { useSearchParams } from 'react-router-dom';
import { qs, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n } from '../i18n';
import type { AuditEntry, Page } from '../lib/types';
import { actorLabel, fromDateInput } from '../lib/util';
import { useMembers } from './findingBits';
import { Button, Empty, Forbidden, Frame, Loadable, PageHead, Pager, Tag, useDocTitle } from '../components/ui';

const ACTIONS = [
  'auth.login', 'auth.login_failed', 'auth.logout', 'org.create', 'org.update', 'org.retention_set', 'org.steward_set',
  'member.invite', 'member.join', 'member.role_change', 'member.remove', 'project.create', 'project.update',
  'asset.create', 'asset.update', 'asset.import_csv', 'asset.archive', 'source.create', 'source.update',
  'token.create', 'token.rotate', 'token.revoke', 'import.create', 'import.failed', 'finding.create', 'finding.status',
  'finding.assign', 'finding.due', 'exception.create', 'exception.update', 'exception.revoke', 'exception.expire',
  'report.export', 'report.download', 'retention.purge',
];
const OBJECT_TYPES = ['org', 'member', 'invite', 'project', 'asset', 'source', 'token', 'import', 'finding', 'exception', 'report'];

function metaText(m: AuditEntry['meta']): string {
  if (!m) return '';
  if (typeof m === 'string') { if (m === '{}') return ''; return m; }
  const keys = Object.keys(m);
  if (!keys.length) return '';
  return keys.map((k) => `${k}=${typeof m[k] === 'object' ? JSON.stringify(m[k]) : String(m[k])}`).join(' · ');
}

export function AuditPage() {
  useDocTitle('nav.audit');
  const { t, fmtDateTime } = useI18n();
  const org = useOrg();
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const setParam = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v); else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  const members = useMembers();
  const page = Number(get('page') || 1);
  const allowed = org.can('audit.read');
  const q = useQuery<Page<AuditEntry>>(allowed ? `/orgs/${org.orgId}/audit${qs({
    action: get('action'), actor: get('actor'), object_type: get('object_type'),
    from: get('from') ? new Date(get('from') + 'T00:00:00.000Z').toISOString() : '',
    to: get('to') ? fromDateInput(get('to')) : '', page, size: 50,
  })}` : null);
  const filtered = ['action', 'actor', 'object_type', 'from', 'to'].some((k) => get(k));

  return (
    <>
      <PageHead title={t('au.title')} lede={t('au.lede')} />
      {!allowed ? <Forbidden /> : (
        <>
          <div className="toolbar">
            <select className="select select-sm" aria-label={t('au.f.action')} value={get('action')} onChange={(e) => setParam('action', e.target.value)}>
              <option value="">{t('au.f.action')}: {t('common.all')}</option>
              {ACTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <select className="select select-sm" aria-label={t('au.f.objectType')} value={get('object_type')} onChange={(e) => setParam('object_type', e.target.value)}>
              <option value="">{t('au.f.objectType')}: {t('common.all')}</option>
              {OBJECT_TYPES.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <select className="select select-sm" aria-label={t('au.f.actor')} value={get('actor')} onChange={(e) => setParam('actor', e.target.value)}>
              <option value="">{t('au.f.actor')}: {t('common.all')}</option>
              <option value="system">{t('ev.system')}</option>
              {members.map((m) => <option key={m.user_id} value={`user:${m.user_id}`}>{m.name}</option>)}
            </select>
            <label className="inline-field"><span>{t('common.from')}</span><input type="date" className="input input-sm" value={get('from')} onChange={(e) => setParam('from', e.target.value)} /></label>
            <label className="inline-field"><span>{t('common.to')}</span><input type="date" className="input input-sm" value={get('to')} onChange={(e) => setParam('to', e.target.value)} /></label>
            {filtered ? <Button variant="ghost" size="sm" onClick={() => { const n = new URLSearchParams(); if (org.projectId) n.set('project', org.projectId); setParams(n, { replace: true }); }}>{t('common.clear')}</Button> : null}
          </div>
          <Frame flush>
            <Loadable q={q} rows={10}>
              {(d) => d.items.length === 0 ? <Empty icon="audit" title={t('au.empty')} /> : (
                <>
                  <div className="table-wrap">
                    <table className="table stack-sm-table">
                      <thead><tr>
                        <th scope="col">{t('au.col.time')}</th>
                        <th scope="col">{t('au.col.actor')}</th>
                        <th scope="col">{t('au.col.action')}</th>
                        <th scope="col" className="hide-sm">{t('au.col.object')}</th>
                        <th scope="col" className="hide-sm">{t('au.col.meta')}</th>
                      </tr></thead>
                      <tbody>
                        {d.items.map((e) => (
                          <tr key={e.id}>
                            <td data-label={t('au.col.time')} className="nowrap"><time dateTime={e.at}>{fmtDateTime(e.at)}</time></td>
                            <td data-label={t('au.col.actor')}>{e.actor === 'system' ? t('ev.system') : actorLabel(e.actor, e.actor_label)}</td>
                            <td data-label={t('au.col.action')}><Tag>{e.action}</Tag></td>
                            <td data-label={t('au.col.object')} className="hide-sm">{e.object_type ? <>{e.object_type} <span className="mono faint">{e.object_id}</span></> : '—'}</td>
                            <td data-label={t('au.col.meta')} className="hide-sm mono small break">{metaText(e.meta)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Pager page={d.page} size={d.size} total={d.total} onPage={(p) => setParam('page', String(p))} />
                </>
              )}
            </Loadable>
          </Frame>
        </>
      )}
    </>
  );
}
