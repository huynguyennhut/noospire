import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, asList, useQuery } from '../lib/api';
import { useOrg, useSession } from '../lib/session';
import { useI18n, fieldErrors } from '../i18n';
import { ROLES, type AssetGroup, type Invite, type Member, type OrgLimits, type Project, type Role } from '../lib/types';
import { critLevels } from '../lib/util';
import { AiSettingsPanel } from './AiComponents'; // AI (S6)
import { useAiT } from './aiStrings'; // AI (S6)
import {
  Button, ConfirmButton, Empty, F, FormError, Forbidden, Frame, Loadable, Notice, PageHead, SecretOnce, Switch, Tabs, Tag,
  useDocTitle, useToast,
} from '../components/ui';

type Tab = 'org' | 'members' | 'projects' | 'ai'; // 'ai': AI (S6)

export function SettingsPage() {
  useDocTitle('nav.settings');
  const { t } = useI18n();
  const aiT = useAiT(); // AI (S6)
  const org = useOrg();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'org';
  const setTab = (v: Tab) => { const n = new URLSearchParams(params); if (v === 'org') n.delete('tab'); else n.set('tab', v); setParams(n); };
  const tabs: { value: Tab; label: string }[] = [{ value: 'org', label: t('st.tab.org') }];
  if (org.can('member.read')) tabs.push({ value: 'members', label: t('st.tab.members') });
  tabs.push({ value: 'projects', label: t('st.tab.projects') });
  tabs.push({ value: 'ai', label: aiT.at('settings.tab') }); // AI (S6)
  return (
    <>
      <PageHead title={t('st.title')} lede={t('st.lede')} />
      <Tabs label={t('st.title')} value={tab} tabs={tabs} onChange={setTab} />
      <div role="tabpanel" className="tabpanel">
        {tab === 'org' ? <OrgSettings /> : null}
        {tab === 'members' ? (org.can('member.read') ? <Members /> : <Forbidden />) : null}
        {tab === 'projects' ? <Projects /> : null}
        {tab === 'ai' ? <AiSettingsPanel /> : null}
      </div>
    </>
  );
}

function OrgSettings() {
  const { t, tx } = useI18n();
  const org = useOrg();
  const { refresh } = useSession();
  const toast = useToast();
  const canManage = org.can('org.manage');
  const membersQ = useQuery<Member[] | { items: Member[] }>(org.can('member.read') ? `/orgs/${org.orgId}/members` : null);
  const o = org.me.org;
  const init = () => ({
    name: o.name, industry: o.industry ?? '', retention: String(o.retention_days), steward: o.data_steward?.id ?? '',
    levels: critLevels(o.settings).map((l) => ({ ...l, label: l.label || tx('crit', l.key) })),
    auditorExport: o.settings?.auditor_can_export === true,
  });
  const [f, setF] = useState(init);
  const [levelsDirty, setLevelsDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { setF(init()); setLevelsDirty(false); }, [org.me]); // eslint-disable-line react-hooks/exhaustive-deps
  const fe = fieldErrors(err);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/me/settings`, { method: 'PATCH', body: {
        name: f.name.trim(), industry: f.industry.trim() || null, retention_days: Number(f.retention),
        data_steward_user_id: f.steward || null,
        // settings is a strict partial merge on the server: send only keys this form owns.
        settings: {
          auditor_can_export: f.auditorExport,
          ...(levelsDirty || o.settings?.criticality_levels?.length ? { criticality_levels: f.levels.map((l) => ({ key: l.key, label: l.label.trim() || l.key, weight: l.weight })) } : {}),
        },
      } });
      toast(t('common.saved'));
      org.reloadOrg();
      void refresh();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  const members = asList(membersQ.data);
  const ro = !canManage;

  return (
    <form className="stack-lg" onSubmit={submit}>
      <UsageFrame />
      {ro && !org.readOnly ? <Notice tone="neutral" icon="lock">{t('st.org.readOnly')}</Notice> : null}
      <Frame title={t('st.org.profile')}>
        <div className="stack form-narrow">
          <div className="form-grid">
            <F label={t('st.org.name')} error={fe.name}>{(id) => <input id={id} className="input" disabled={ro} required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />}</F>
            <F label={t('st.org.industry')} optional error={fe.industry}>{(id) => <input id={id} className="input" disabled={ro} value={f.industry} onChange={(e) => setF({ ...f, industry: e.target.value })} />}</F>
          </div>
          <div className="form-grid">
            <F label={t('st.org.retention')} help={t('st.org.retention.help')} error={fe.retention_days}>{(id) => (
              <input id={id} className="input" type="number" min={30} max={3650} disabled={ro} required value={f.retention} onChange={(e) => setF({ ...f, retention: e.target.value })} />
            )}</F>
            <F label={t('st.org.steward')} error={fe.data_steward_user_id}>{(id) => (
              <select id={id} className="select" disabled={ro} value={f.steward} onChange={(e) => setF({ ...f, steward: e.target.value })}>
                <option value="">{t('st.org.steward.none')}</option>
                {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
                {o.data_steward && !members.some((m) => m.user_id === o.data_steward!.id) ? <option value={o.data_steward.id}>{o.data_steward.name}</option> : null}
              </select>
            )}</F>
          </div>
          <Switch label={t('st.org.auditorExport')} checked={f.auditorExport} disabled={ro} onChange={(v) => setF({ ...f, auditorExport: v })} />
        </div>
      </Frame>
      <Frame title={t('st.org.criticality')} sub={t('st.org.criticality.help')} flush>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">{t('st.org.criticality.key')}</th><th scope="col">{t('st.org.criticality.label')}</th><th scope="col" className="r">{t('st.org.criticality.weight')}</th></tr></thead>
            <tbody>
              {f.levels.map((l, i) => (
                <tr key={l.key}>
                  <td className="mono">{l.key}</td>
                  <td>
                    <input className="input input-sm" aria-label={`${t('st.org.criticality.label')} ${l.key}`} disabled={ro} value={l.label}
                      onChange={(e) => { setLevelsDirty(true); setF({ ...f, levels: f.levels.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) }); }} />
                  </td>
                  <td className="r num">{l.weight}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Frame>
      <FormError error={err} />
      {!ro ? <div><Button type="submit" variant="primary" busy={busy}>{t('common.save')}</Button></div> : null}
    </form>
  );
}

function ProjectPicker({ value, onChange }: { value: string[] | null; onChange: (v: string[] | null) => void }) {
  const { t } = useI18n();
  const org = useOrg();
  return (
    <fieldset className="fieldset">
      <legend>{t('st.mem.invite.projects')}</legend>
      <label className="check">
        <input type="checkbox" checked={value === null} onChange={(e) => onChange(e.target.checked ? null : [])} />
        <span>{t('st.mem.invite.projects.all')}</span>
      </label>
      {value !== null ? (
        <div className="checks">
          {org.projects.map((p) => (
            <label key={p.id} className="check">
              <input type="checkbox" checked={value.includes(p.id)} onChange={(e) => onChange(e.target.checked ? [...value, p.id] : value.filter((x) => x !== p.id))} />
              <span>{p.name}</span>
            </label>
          ))}
        </div>
      ) : null}
    </fieldset>
  );
}

function Members() {
  const { t, tx, fmtDate, errorText } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const canManage = org.can('member.manage');
  const q = useQuery<Member[] | { items: Member[] }>(`/orgs/${org.orgId}/members`);
  const invQ = useQuery<Invite[] | { items: Invite[] }>(canManage ? `/orgs/${org.orgId}/members/invites` : null);
  const [busy, setBusy] = useState<string | null>(null);
  const [inv, setInv] = useState<{ email: string; role: Role; project_ids: string[] | null }>({ email: '', role: 'ENGINEER', project_ids: null });
  const [invErr, setInvErr] = useState<unknown>(null);
  const [acceptUrl, setAcceptUrl] = useState<{ url: string; expires: string } | null>(null);
  const grantable = ROLES.filter((r) => r !== 'OWNER' || org.me.role === 'OWNER');

  const changeRole = async (m: Member, role: Role) => {
    setBusy('role' + m.user_id);
    try {
      await api(`/orgs/${org.orgId}/members/${m.user_id}`, { method: 'PATCH', body: { role } });
      toast(t('st.mem.roleChanged'));
      q.reload();
    } catch (e) { toast(errorText(e), 'bad'); q.reload(); } finally { setBusy(null); }
  };
  const remove = async (m: Member) => {
    setBusy('rm' + m.user_id);
    try {
      await api(`/orgs/${org.orgId}/members/${m.user_id}`, { method: 'DELETE' });
      toast(t('st.mem.removed'));
      q.reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  const invite = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('invite'); setInvErr(null);
    try {
      const r = await api<{ invite: Invite; accept_url: string }>(`/orgs/${org.orgId}/members/invites`, { body: { email: inv.email.trim(), role: inv.role, project_ids: inv.project_ids } });
      const url = r.accept_url.startsWith('http') ? r.accept_url : window.location.origin + r.accept_url;
      setAcceptUrl({ url, expires: r.invite.expires_at });
      setInv({ email: '', role: 'ENGINEER', project_ids: null });
      invQ.reload();
    } catch (ex) { setInvErr(ex); } finally { setBusy(null); }
  };
  const fe = fieldErrors(invErr);

  return (
    <div className="stack-lg">
      <Frame title={t('st.mem.title')} flush>
        <Loadable q={q} rows={5}>
          {(d) => {
            const items = asList(d);
            return (
              <div className="table-wrap">
                <table className="table ledger stack-sm-table">
                  <thead><tr>
                    <th scope="col">{t('st.mem.col.member')}</th>
                    <th scope="col">{t('st.mem.col.role')}</th>
                    <th scope="col" className="hide-sm">{t('st.mem.col.projects')}</th>
                    {canManage ? <th scope="col"><span className="sr-only">{t('common.actions')}</span></th> : null}
                  </tr></thead>
                  <tbody>
                    {items.map((m) => {
                      const self = m.user_id === org.userId;
                      const editable = canManage && !self && (m.role !== 'OWNER' || org.me.role === 'OWNER');
                      return (
                        <tr key={m.user_id}>
                          <td data-label={t('st.mem.col.member')}>
                            <div className="row-title">{m.name} {self ? <span className="faint">{t('st.mem.you')}</span> : null}</div>
                            <div className="row-sub">{m.email}</div>
                          </td>
                          <td data-label={t('st.mem.col.role')}>
                            {editable ? (
                              <select className="select select-sm" aria-label={`${t('st.mem.col.role')} ${m.name}`} value={m.role} disabled={busy === 'role' + m.user_id}
                                onChange={(e) => changeRole(m, e.target.value as Role)}>
                                {grantable.map((r) => <option key={r} value={r}>{tx('role', r)}</option>)}
                              </select>
                            ) : <Tag>{tx('role', m.role)}</Tag>}
                          </td>
                          <td data-label={t('st.mem.col.projects')} className="hide-sm">
                            {m.project_ids === null ? <span className="faint">{t('st.mem.allProjects')}</span> : m.project_ids.map((p) => org.projectName(p)).join(', ') || '—'}
                          </td>
                          {canManage ? (
                            <td className="r">{editable ? <ConfirmButton icon="x" busy={busy === 'rm' + m.user_id} onConfirm={() => remove(m)}>{t('st.mem.remove')}</ConfirmButton> : null}</td>
                          ) : null}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            );
          }}
        </Loadable>
      </Frame>

      {canManage ? (
        <div className="grid-1-1">
          <Frame title={t('st.mem.invite')}>
            <form className="stack" onSubmit={invite}>
              {acceptUrl ? (
                <SecretOnce title={t('st.mem.invite.once')} warning={t('st.mem.invite.onceHelp', { time: fmtDate(acceptUrl.expires) })}
                  value={acceptUrl.url} doneLabel={t('common.close')} onDone={() => setAcceptUrl(null)} />
              ) : null}
              <F label={t('st.mem.invite.email')} error={fe.email}>{(id) => <input id={id} className="input" type="email" required value={inv.email} onChange={(e) => setInv({ ...inv, email: e.target.value })} />}</F>
              <F label={t('st.mem.invite.role')} error={fe.role}>{(id) => (
                <select id={id} className="select" value={inv.role} onChange={(e) => setInv({ ...inv, role: e.target.value as Role })}>
                  {grantable.map((r) => <option key={r} value={r}>{tx('role', r)}</option>)}
                </select>
              )}</F>
              <ProjectPicker value={inv.project_ids} onChange={(v) => setInv({ ...inv, project_ids: v })} />
              <FormError error={invErr} />
              <div><Button type="submit" variant="primary" icon="plus" busy={busy === 'invite'} disabled={!inv.email.trim() || (inv.project_ids !== null && inv.project_ids.length === 0)}>{t('st.mem.invite.send')}</Button></div>
            </form>
          </Frame>
          <Frame title={t('st.mem.pending')} flush>
            <Loadable q={invQ} rows={3}>
              {(d) => {
                const items = asList(d);
                if (!items.length) return <Empty icon="inbox" title={t('st.mem.pending.empty')} />;
                return (
                  <ul className="list">
                    {items.map((i) => (
                      <li key={i.id} className="list-row">
                        <div className="grow min0"><div className="row-title ellipsis">{i.email}</div><div className="row-sub">{tx('role', i.role)}</div></div>
                        <span className="faint small">{t('ex.col.expires')}: {fmtDate(i.expires_at)}</span>
                      </li>
                    ))}
                  </ul>
                );
              }}
            </Loadable>
          </Frame>
        </div>
      ) : null}
    </div>
  );
}

function Projects() {
  const { t, errorText } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const groupsQ = useQuery<AssetGroup[] | { items: AssetGroup[] }>(`/orgs/${org.orgId}/projects/groups`);
  const [p, setP] = useState({ name: '', key: '', description: '' });
  const [g, setG] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [pErr, setPErr] = useState<unknown>(null);
  const [gErr, setGErr] = useState<unknown>(null);
  const fe = fieldErrors(pErr);
  const canManageP = org.can('project.manage');
  const [showArchived, setShowArchived] = useState(false);
  const allQ = useQuery<Project[] | { items: Project[] }>(canManageP && showArchived ? `/orgs/${org.orgId}/projects?include_archived=1` : null);
  const listed = showArchived && allQ.data ? asList(allQ.data) : org.projects;
  const [editing, setEditing] = useState<string | null>(null);
  const [edit, setEdit] = useState({ name: '', description: '' });
  const [editErr, setEditErr] = useState<unknown>(null);
  const editFe = fieldErrors(editErr);

  const saveProject = async (pid: string) => {
    setBusy('e' + pid); setEditErr(null);
    try {
      await api(`/orgs/${org.orgId}/projects/${pid}`, { method: 'PATCH', body: { name: edit.name.trim(), description: edit.description.trim() || null } });
      toast(t('st.prj.saved'));
      setEditing(null);
      org.reloadProjects(); allQ.reload();
    } catch (ex) { setEditErr(ex); } finally { setBusy(null); }
  };
  const archiveProject = async (pid: string, archived: boolean) => {
    setBusy('a' + pid);
    try {
      await api(`/orgs/${org.orgId}/projects/${pid}`, { method: 'PATCH', body: { archived } });
      toast(t(archived ? 'st.prj.archivedToast' : 'st.prj.restoredToast'));
      if (archived && org.projectId === pid) org.setProjectId('');
      org.reloadProjects(); allQ.reload();
    } catch (ex) { toast(errorText(ex), 'bad'); } finally { setBusy(null); }
  };

  const createProject = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('p'); setPErr(null);
    try {
      await api(`/orgs/${org.orgId}/projects`, { body: { name: p.name.trim(), key: p.key.trim(), description: p.description.trim() || undefined } });
      toast(t('st.prj.created'));
      setP({ name: '', key: '', description: '' });
      org.reloadProjects(); org.reloadOrg(); allQ.reload();
    } catch (ex) { setPErr(ex); } finally { setBusy(null); }
  };
  const createGroup = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('g'); setGErr(null);
    try {
      await api(`/orgs/${org.orgId}/projects/groups`, { body: { name: g.trim() } });
      toast(t('st.grp.created'));
      setG('');
      groupsQ.reload();
    } catch (ex) { setGErr(ex); } finally { setBusy(null); }
  };
  const slug = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);

  return (
    <div className="grid-1-1">
      <Frame title={t('st.prj.title')} flush>
        {canManageP ? (
          <div className="frame-form">
            <Switch label={t('st.prj.showArchived')} checked={showArchived} onChange={setShowArchived} />
          </div>
        ) : null}
        {listed.length === 0 ? <Empty icon="inbox" title={t('st.prj.empty')} /> : (
          <ul className="list">
            {listed.map((x) => (
              <li key={x.id} className={'list-row' + (x.archived_at ? ' is-archived' : '')}>
                {editing === x.id ? (
                  <form className="stack grow" onSubmit={(e) => { e.preventDefault(); void saveProject(x.id); }}>
                    <div className="form-grid">
                      <F label={t('st.prj.name')} error={editFe.name}>{(id) => <input id={id} className="input" required maxLength={100} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} autoFocus />}</F>
                      <F label={t('st.prj.description')} optional error={editFe.description}>{(id) => <input id={id} className="input" maxLength={500} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />}</F>
                    </div>
                    <FormError error={editErr} />
                    <div className="btn-row">
                      <Button type="submit" variant="primary" size="sm" busy={busy === 'e' + x.id} disabled={!edit.name.trim()}>{t('common.save')}</Button>
                      <Button variant="ghost" size="sm" onClick={() => { setEditing(null); setEditErr(null); }}>{t('common.cancel')}</Button>
                    </div>
                  </form>
                ) : (
                  <>
                    <div className="grow min0">
                      <div className="row-title">{x.name} <span className="mono faint">{x.key}</span> {x.archived_at ? <Tag>{t('st.prj.archived')}</Tag> : null}</div>
                      {x.description ? <div className="row-sub ellipsis">{x.description}</div> : null}
                    </div>
                    {canManageP ? (
                      <div className="btn-row">
                        {!x.archived_at ? <Button size="sm" variant="ghost" onClick={() => { setEditing(x.id); setEditErr(null); setEdit({ name: x.name, description: x.description ?? '' }); }}>{t('common.edit')}</Button> : null}
                        {x.archived_at
                          ? <Button size="sm" busy={busy === 'a' + x.id} onClick={() => void archiveProject(x.id, false)}>{t('st.prj.unarchive')}</Button>
                          : <ConfirmButton busy={busy === 'a' + x.id} onConfirm={() => archiveProject(x.id, true)}>{t('st.prj.archive')}</ConfirmButton>}
                      </div>
                    ) : null}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {canManageP && showArchived ? <p className="faint small frame-form">{t('st.prj.archive.help')}</p> : null}
        {org.can('project.manage') ? (
          <form className="stack frame-form" onSubmit={createProject}>
            <h3 className="h3">{t('st.prj.add')}</h3>
            <div className="form-grid">
              <F label={t('st.prj.name')} error={fe.name}>{(id) => (
                <input id={id} className="input" required value={p.name}
                  onChange={(e) => setP({ ...p, name: e.target.value, key: p.key && p.key !== slug(p.name) ? p.key : slug(e.target.value) })} />
              )}</F>
              <F label={t('st.prj.key')} help={t('st.prj.key.help')} error={fe.key}>{(id) => (
                <input id={id} className="input mono" required pattern="[a-z0-9][a-z0-9-]*" value={p.key} onChange={(e) => setP({ ...p, key: e.target.value })} />
              )}</F>
            </div>
            <F label={t('st.prj.description')} optional error={fe.description}>{(id) => <input id={id} className="input" value={p.description} onChange={(e) => setP({ ...p, description: e.target.value })} />}</F>
            <FormError error={pErr} />
            <div><Button type="submit" variant="primary" icon="plus" busy={busy === 'p'} disabled={!p.name.trim() || !p.key.trim()}>{t('st.prj.add')}</Button></div>
          </form>
        ) : null}
      </Frame>
      <Frame title={t('st.grp.title')} flush>
        <Loadable q={groupsQ} rows={3}>
          {(d) => {
            const items = asList(d);
            return items.length === 0 ? <Empty icon="inbox" title={t('st.grp.empty')} /> : (
              <ul className="list">{items.map((x) => <li key={x.id} className="list-row"><span className="row-title">{x.name}</span></li>)}</ul>
            );
          }}
        </Loadable>
        {org.can('asset.write') ? (
          <form className="stack frame-form" onSubmit={createGroup}>
            <F label={t('st.grp.name')}>{(id) => <input id={id} className="input" required value={g} onChange={(e) => setG(e.target.value)} />}</F>
            <FormError error={gErr} />
            <div><Button type="submit" icon="plus" busy={busy === 'g'} disabled={!g.trim()}>{t('st.grp.add')}</Button></div>
          </form>
        ) : null}
      </Frame>
    </div>
  );
}

/** Plan limits vs current usage (GET /me `limits` + `usage`). */
function UsageFrame() {
  const { t, tx, fmtNumber } = useI18n();
  const org = useOrg();
  const { limits, usage, plan } = org.me;
  if (!limits || !usage) return null;
  const rows: { key: string; label: string; used: number; limit: number; note?: string }[] = [
    { key: 'assets', label: t('st.usage.assets'), used: usage.assets, limit: limits.max_assets },
    { key: 'members', label: t('st.usage.members'), used: usage.members, limit: limits.max_members,
      note: usage.pending_invites ? t('st.usage.members.invites', { n: usage.pending_invites }) : undefined },
    { key: 'projects', label: t('st.usage.projects'), used: usage.projects, limit: limits.max_projects },
    { key: 'reports', label: t('st.usage.reports'), used: usage.reports_today, limit: limits.max_reports_per_day, note: t('st.usage.reports.help') },
  ];
  return (
    <Frame title={t('st.usage.title')} sub={t('st.usage.sub', { plan: tx('plan', plan ?? 'STANDARD') })}>
      <div className="usage form-narrow">
        {rows.map((r) => <UsageRow key={r.key} label={r.label} used={r.used} limit={r.limit} note={r.note} fmt={fmtNumber} />)}
        <div className="usage-row">
          <span className="usage-label">{t('st.usage.import')}</span>
          <span className="usage-num">{importMb(limits)} MB</span>
        </div>
      </div>
    </Frame>
  );
}

const importMb = (l: OrgLimits) => Math.min(5, l.max_import_mb);

function UsageRow({ label, used, limit, note, fmt }: { label: string; used: number; limit: number; note?: string; fmt: (n: number) => string }) {
  const { t } = useI18n();
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  const state = used >= limit ? 'full' : pct >= 80 ? 'near' : '';
  const id = `usage-${label.replace(/\W+/g, '-')}`;
  return (
    <div className="usage-row">
      <span className="usage-label" id={id}>{label}</span>
      <span className="usage-num">{t('st.usage.of', { used: fmt(used), limit: fmt(limit) })}</span>
      <div className={'meter' + (state ? ` meter-${state}` : '')} role="meter" aria-labelledby={id} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={Math.min(used, limit)}>
        <span style={{ width: `${pct}%` }} />
      </div>
      {state || note ? <span className="usage-note">{[state ? t(state === 'full' ? 'st.usage.full' : 'st.usage.near') : null, note].filter(Boolean).join(' · ')}</span> : null}
    </div>
  );
}

