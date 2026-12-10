import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button, Empty, Field, Frame, Loadable, Notice, Pill, Switch, useToast, type Tone } from '../components/ui';
import { Guard, MetaText, ReasonDialog, StatusPill, UsageBar, type ReasonRequest } from '../components/admin';
import { Icon } from '../components/icons';
import { useI18n, type TKey } from '../i18n';
import { api, asList, useQuery } from '../lib/api';
import { useSession } from '../lib/session';
import { useOrgAction } from './Overview';
import { AiUsagePanel } from './AiUsage'; // AI (S6)
import { BotAccessPanel } from './BotAccess'; // 0014
import {
  LIMIT_CAPS, LIMIT_KEYS, PLANS, nameOf, parseJson, truthy,
  type OrgDetailRaw, type OrgLimits, type OrgProfile, type OrgStatus, type Plan,
} from '../lib/types';

const HEALTH_TONE: Record<string, Tone> = { OK: 'ok', ERROR: 'bad', LATE: 'wait', NEVER: 'neutral' };
const IMPORT_TONE: Record<string, Tone> = { SUCCEEDED: 'ok', FAILED: 'bad', PROCESSING: 'run' };

function EvidencePanel({ id, name, on, onSaved }: { id: string; name: string; on: boolean; onSaved: () => void }) {
  const { lang, t } = useI18n();
  const vi = lang !== 'en';
  const toast = useToast();
  const { canMutate } = useSession();
  const [req, setReq] = useState<ReasonRequest | null>(null);
  const ask = (v: boolean) => setReq({
    title: v ? (vi ? `Cho ${name} xem dữ liệu không che?` : `Let ${name} see unmasked data?`) : (vi ? `Tắt dữ liệu không che của ${name}?` : `Turn off unmasked data for ${name}?`),
    body: v ? (vi ? 'Từ lượt quét sau, mật khẩu, token và cookie máy quét thu được sẽ được lưu mã hóa. Chủ sở hữu và quản trị viên của doanh nghiệp có thể xuất chúng ra PDF.' : 'From the next scan on, passwords, tokens and cookies found are kept encrypted. The organization\'s owners and administrators can export them to PDF.')
      : (vi ? 'Không ai tạo hoặc tải được báo cáo hiện mật khẩu, token, cookie nữa.' : 'Reports showing passwords, tokens or cookies can no longer be made or downloaded.'),
    mode: 'note', confirmLabel: t('common.save'),
    run: async (reason) => {
      await api(`/admin/orgs/${encodeURIComponent(id)}/evidence-unmasked`, { method: 'PATCH', body: { enabled: v, ...(reason ? { reason } : {}) } });
      toast(t('org.planSaved')); onSaved();
    },
  });
  return (
    <Frame title={vi ? 'Dữ liệu trong báo cáo' : 'Data in reports'} sub={vi ? 'Mật khẩu, token, cookie luôn được che trừ khi bật mục này.' : 'Passwords, tokens and cookies stay masked unless this is on.'}>
      <Switch checked={on} disabled={!canMutate} label={vi ? 'Cho phép hiện tất cả, kể cả mật khẩu, token, cookie' : 'Allow showing everything, including passwords, tokens and cookies'} onChange={ask} />
      <ReasonDialog req={req} onClose={() => setReq(null)} />
    </Frame>
  );
}

function PlanEditor({ org, onSaved }: { org: { id: string; name: string; plan: Plan; limits: OrgLimits }; onSaved: () => void }) {
  const { t, tx, fmtNumber } = useI18n();
  const toast = useToast();
  const [plan, setPlan] = useState<Plan>(org.plan);
  const [vals, setVals] = useState<Record<keyof OrgLimits, string>>(() => Object.fromEntries(LIMIT_KEYS.map((k) => [k, String(org.limits[k] ?? '')])) as Record<keyof OrgLimits, string>);
  const [touched, setTouched] = useState(false);
  const [req, setReq] = useState<ReasonRequest | null>(null);
  const reset = () => {
    setPlan(org.plan);
    setVals(Object.fromEntries(LIMIT_KEYS.map((k) => [k, String(org.limits[k] ?? '')])) as Record<keyof OrgLimits, string>);
    setTouched(false);
  };
  useEffect(reset, [org]); // eslint-disable-line react-hooks/exhaustive-deps
  const planId = useId();
  const dis = !useSession().canMutate;

  const errors: Partial<Record<keyof OrgLimits, string>> = {};
  const changed: Partial<OrgLimits> = {};
  for (const k of LIMIT_KEYS) {
    const raw = vals[k].trim();
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < 1 || n > LIMIT_CAPS[k]) errors[k] = t('org.limitInvalid', { max: fmtNumber(LIMIT_CAPS[k]) });
    else if (n !== org.limits[k]) changed[k] = n;
  }
  const hasErrors = Object.keys(errors).length > 0;
  const planChanged = plan !== org.plan;
  const dirty = planChanged || Object.keys(changed).length > 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (hasErrors || !dirty) return;
    const parts: string[] = [];
    if (planChanged) parts.push(`${t('org.plan')}: ${tx('plan', org.plan)} → ${tx('plan', plan)}`);
    for (const [k, v] of Object.entries(changed)) parts.push(`${t(`org.limit.${k}` as TKey)}: ${fmtNumber(org.limits[k as keyof OrgLimits])} → ${fmtNumber(v)}`);
    setReq({
      title: t('org.planConfirmTitle', { name: org.name }),
      body: t('org.planConfirmBody', { changes: parts.join('; ') }),
      mode: 'note',
      confirmLabel: t('common.save'),
      run: async (reason) => {
        await api(`/admin/orgs/${encodeURIComponent(org.id)}/plan`, {
          method: 'PATCH',
          body: { plan, ...(Object.keys(changed).length ? { limits: changed } : {}), ...(reason ? { reason } : {}) },
        });
        toast(t('org.planSaved'));
        onSaved();
      },
    });
  };

  return (
    <Frame title={t('org.planLimits')} sub={t('org.planLimitsSub')}>
      {dis ? <div style={{ marginBottom: 14 }}><Notice icon="lock">{t('app.readonlyHint')}</Notice></div> : null}
      {(
          <form className="stack" onSubmit={submit} noValidate>
            <fieldset className="stack" disabled={dis} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
              <Field label={t('org.plan')} htmlFor={planId}>
                <select id={planId} className="select" style={{ maxWidth: 320 }} value={plan} onChange={(e) => setPlan(e.target.value as Plan)}>
                  {PLANS.map((p) => <option key={p} value={p}>{tx('plan', p)}</option>)}
                </select>
              </Field>
              <div className="limits-grid">
                {LIMIT_KEYS.map((k) => (
                  <LimitInput key={k} k={k} value={vals[k]} error={touched ? errors[k] : undefined} onChange={(v) => setVals((s) => ({ ...s, [k]: v }))} />
                ))}
              </div>
            </fieldset>
            {touched && !dirty && !hasErrors ? <p className="small faint" role="status">{t('org.noChanges')}</p> : null}
            <div className="btn-row">
              <Button type="submit" variant="primary" disabled={dis}>{t('common.save')}</Button>
              <Button variant="ghost" onClick={reset} disabled={dis || !dirty}>{t('org.reset')}</Button>
            </div>
          </form>
      )}
      <ReasonDialog req={req} onClose={() => setReq(null)} />
    </Frame>
  );
}

function LimitInput({ k, value, error, onChange }: { k: keyof OrgLimits; value: string; error?: string; onChange: (v: string) => void }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <Field label={t(`org.limit.${k}` as TKey)} htmlFor={id} error={error}>
      <input id={id} className="input mono" inputMode="numeric" value={value} aria-invalid={error ? true : undefined} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

export function OrgDetailPage() {
  const { orgId = '' } = useParams();
  const { t, tx, fmtNumber, fmtDateTime, fmtRelative } = useI18n();
  const q = useQuery<OrgDetailRaw>(`/admin/orgs/${encodeURIComponent(orgId)}`);
  const act = useOrgAction();
  const name = q.data?.name ?? q.data?.org?.name;
  useEffect(() => { document.title = `${name ?? t('nav.orgs')} · Quản trị Noospire`; }, [name, t]);

  return (
    <>
      <nav className="crumb" aria-label="breadcrumb"><Link to="/orgs">{t('nav.orgs')}</Link> / <span>{name ?? '…'}</span></nav>
      <Loadable q={q} rows={10}>
        {(raw) => {
          const d: OrgDetailRaw = { ...(raw.org ?? {}), ...raw };
          const id = d.id ?? orgId;
          const status = (d.status ?? 'PENDING') as OrgStatus;
          const orgName = d.name ?? id;
          const ref = { id, name: orgName };
          const profile = parseJson<OrgProfile>(d.profile ?? null) ?? {};
          const limits = (parseJson<OrgLimits>(d.limits as OrgLimits | string | null) ?? {}) as OrgLimits;
          const members = Array.isArray(d.members) ? d.members : [];
          const projects = Array.isArray(d.projects) ? d.projects : [];
          const sources = d.sources ?? [];
          const imports = d.recent_imports ?? [];
          const tail = d.audit_tail ?? [];
          const paudit = asList(d.platform_audit);
          const usage = d.usage ?? {};
          const reviewer = typeof d.reviewed_by === 'string' ? d.reviewed_by : d.reviewed_by?.name;
          const profileRows: [TKey, string | undefined][] = [
            ['org.contactName', profile.contact_name], ['org.contactPhone', profile.contact_phone], ['org.website', profile.website],
            ['org.companySize', profile.company_size], ['org.useCase', profile.use_case],
          ];

          return (
            <div className="stack-lg">
              <header className="page-head" style={{ marginBottom: 0 }}>
                <div className="min0">
                  <h1>{orgName}</h1>
                  <div className="row-sub" style={{ marginTop: 8 }}>
                    <StatusPill status={status} />
                    <span>{tx('plan', d.plan)}</span>
                    <span className="mono">{d.slug}</span>
                    {d.industry ? <span>{d.industry}</span> : null}
                    {truthy(d.is_demo) ? <span className="tag">{t('org.demo')}</span> : null}
                    <span className="mono faint">{id}</span>
                  </div>
                </div>
                <div className="page-actions">
                  {(status === 'PENDING' || status === 'REJECTED') ? <Guard>{(dis) => <Button variant="primary" icon="check" disabled={dis} onClick={() => act.open('approve', ref, q.reload)}>{t('org.approve')}</Button>}</Guard> : null}
                  {status === 'PENDING' ? <Guard>{(dis) => <Button variant="danger" icon="x" disabled={dis} onClick={() => act.open('reject', ref, q.reload)}>{t('org.reject')}</Button>}</Guard> : null}
                  {status === 'ACTIVE' ? <Guard>{(dis) => <Button variant="danger" icon="lock" disabled={dis} onClick={() => act.open('suspend', ref, q.reload)}>{t('org.suspend')}</Button>}</Guard> : null}
                  {status === 'SUSPENDED' ? <Guard>{(dis) => <Button variant="primary" icon="refresh" disabled={dis} onClick={() => act.open('reactivate', ref, q.reload)}>{t('org.reactivate')}</Button>}</Guard> : null}
                </div>
              </header>

              <Notice icon="shield">{t('org.privacy')}</Notice>

              <div className="grid-1-1">
                <Frame title={t('org.lifecycle')}>
                  <dl className="facts">
                    <dt>{t('common.status')}</dt><dd><StatusPill status={status} /></dd>
                    <dt>{t('org.statusReason')}</dt><dd className="prose">{d.status_reason || <span className="faint">—</span>}</dd>
                    <dt>{t('org.reviewedBy')}</dt><dd>{reviewer || <span className="faint">—</span>}</dd>
                    <dt>{t('org.reviewedAt')}</dt><dd>{fmtDateTime(d.reviewed_at)}</dd>
                    <dt>{t('common.created')}</dt><dd>{fmtDateTime(d.created_at)}</dd>
                  </dl>
                </Frame>
                <Frame title={t('org.profile')}>
                  <dl className="facts">
                    {profileRows.map(([k, v]) => (
                      <div key={k} style={{ display: 'contents' }}><dt>{t(k)}</dt><dd className="break">{v || <span className="faint">—</span>}</dd></div>
                    ))}
                  </dl>
                </Frame>
              </div>

              <Frame title={t('org.usage')}>
                <div className="usage-grid">
                  <UsageBar label={t('org.usage.assets')} used={usage.assets} limit={limits.max_assets} />
                  <UsageBar label={t('org.usage.members')} used={usage.members} limit={limits.max_members} />
                  <UsageBar label={t('org.usage.projects')} used={usage.projects} limit={limits.max_projects} />
                  <UsageBar label={t('org.usage.reports_today')} used={usage.reports_today} limit={limits.max_reports_per_day} />
                  <UsageBar label={t('org.usage.imports_7d')} used={usage.imports_7d} limit={undefined} />
                </div>
              </Frame>

              <PlanEditor org={{ id, name: orgName, plan: (d.plan ?? 'STANDARD') as Plan, limits }} onSaved={q.reload} />
              <EvidencePanel id={id} name={orgName} on={(limits as { evidence_unmasked?: boolean }).evidence_unmasked === true} onSaved={q.reload} />
              <AiUsagePanel orgId={id} />
              <BotAccessPanel orgId={id} />

              <div className="grid-1-1">
                <Frame title={t('org.memberList')} sub={fmtNumber(members.length)} flush>
                  {members.length === 0 ? <Empty icon="users" title={t('common.none')} /> : (
                    <ul className="list">
                      {members.map((m) => (
                        <li key={m.user_id} className="list-row">
                          <div className="min0 grow">
                            <div className="row-title">{m.name}</div>
                            <div className="row-sub"><span className="break">{m.email}</span></div>
                          </div>
                          <span className="tag">{tx('role', m.role)}</span>
                          {truthy(m.disabled) ? <Pill tone="bad">{t('org.disabled')}</Pill> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </Frame>
                <Frame title={t('org.projectList')} sub={fmtNumber(projects.length)} flush>
                  {projects.length === 0 ? <Empty icon="inbox" title={t('common.none')} /> : (
                    <div className="table-wrap">
                      <table className="table">
                        <thead><tr><th scope="col">{t('common.name')}</th><th scope="col">{t('org.projectKey')}</th><th scope="col" className="r">{t('org.assets')}</th></tr></thead>
                        <tbody>
                          {projects.map((p) => (
                            <tr key={p.id}><td className="break">{p.name}</td><td className="mono">{p.key ?? '—'}</td><td className="r num">{fmtNumber(p.assets ?? 0)}</td></tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Frame>
              </div>

              <Frame title={t('org.sourcesHealth')} flush>
                {sources.length === 0 ? <Empty icon="sources" title={t('common.none')} /> : (
                  <div className="table-wrap">
                    <table className="table stack-sm-table">
                      <thead><tr>
                        <th scope="col">{t('common.name')}</th><th scope="col">{t('org.kind')}</th><th scope="col">{t('common.status')}</th>
                        <th scope="col">{t('org.lastSuccess')}</th><th scope="col">{t('org.lastError')}</th>
                      </tr></thead>
                      <tbody>
                        {sources.map((s) => {
                          const h = s.health ?? s.state ?? 'NEVER';
                          return (
                            <tr key={s.id}>
                              <td className="break"><strong>{s.name}</strong></td>
                              <td data-label={t('org.kind')} className="mono">{s.kind}</td>
                              <td data-label={t('common.status')}><Pill tone={HEALTH_TONE[h.toUpperCase()] ?? 'neutral'}>{tx('health', h)}</Pill></td>
                              <td data-label={t('org.lastSuccess')}><span title={fmtDateTime(s.last_success_at)}>{fmtRelative(s.last_success_at)}</span></td>
                              <td data-label={t('org.lastError')}>{s.last_error_at ? <span title={fmtDateTime(s.last_error_at)}>{fmtRelative(s.last_error_at)}</span> : <span className="faint">—</span>}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Frame>

              <Frame title={t('org.recentImports')} flush>
                {imports.length === 0 ? <Empty icon="inbox" title={t('common.none')} /> : (
                  <div className="table-wrap">
                    <table className="table stack-sm-table">
                      <thead><tr>
                        <th scope="col">{t('org.received')}</th><th scope="col">{t('common.source')}</th><th scope="col">{t('common.status')}</th><th scope="col" className="r">{t('org.counts')}</th>
                      </tr></thead>
                      <tbody>
                        {imports.map((i) => (
                          <tr key={i.id}>
                            <td><span title={fmtDateTime(i.received_at)}>{fmtRelative(i.received_at)}</span></td>
                            <td data-label={t('common.source')} className="break">{nameOf(i.source)}</td>
                            <td data-label={t('common.status')}><Pill tone={IMPORT_TONE[i.status] ?? 'neutral'}>{tx('import', i.status)}</Pill></td>
                            <td data-label={t('org.counts')} className="r num small">{t('org.newUpdated', { n: fmtNumber(i.count_new ?? 0), u: fmtNumber(i.count_updated ?? 0) })}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Frame>

              <div className="grid-1-1">
                <Frame title={t('org.tenantAudit')} sub={t('org.tenantAuditSub')} flush>
                  {tail.length === 0 ? <Empty icon="audit" title={t('common.none')} /> : (
                    <ul className="list">
                      {tail.map((a, i) => (
                        <li key={a.id ?? i} className="list-row">
                          <div className="min0 grow">
                            <div className="mono small">{a.action}</div>
                            <div className="row-sub">
                              <span>{a.actor_label ?? '—'}</span>
                              {a.object ?? a.object_type ? <span className="mono">{a.object ?? `${a.object_type}${a.object_id ? ':' + a.object_id : ''}`}</span> : null}
                            </div>
                          </div>
                          <span className="small faint nowrap" title={fmtDateTime(a.at)}>{fmtRelative(a.at)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Frame>
                <Frame title={t('org.platformAudit')} actions={<Link className="small" to={`/audit?org_id=${encodeURIComponent(id)}`}>{t('common.viewAll')}</Link>} flush>
                  {paudit.length === 0 ? <Empty icon="audit" title={t('common.none')} /> : (
                    <ul className="list">
                      {paudit.map((a) => (
                        <li key={a.id} className="list-row">
                          <Icon name="shield" />
                          <div className="min0 grow">
                            <div className="small"><strong>{tx('act', a.action)}</strong> <span className="faint">· {a.admin_label ?? t('audit.system')}</span></div>
                            <MetaText meta={a.meta} />
                          </div>
                          <span className="small faint nowrap" title={fmtDateTime(a.at)}>{fmtRelative(a.at)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Frame>
              </div>
            </div>
          );
        }}
      </Loadable>
      {act.dialog}
    </>
  );
}
