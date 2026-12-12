import { useEffect, useRef, useState } from 'react';
import { AiDock } from './AiDock';
import { Link, Navigate, Outlet, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Icon, type IconName } from './icons';
import { Button, Empty, ErrorState, Notice, Skeleton } from './ui';
import { useI18n, type TKey } from '../i18n';
import { OrgProvider, useOrg, useOrgState, useSession } from '../lib/session';
import type { Action } from '../lib/types';
import { LifecycleScreen } from '../pages/Lifecycle';
import { UnverifiedBanner } from '../pages/Identity';
import { NotificationBell } from '../pages/Notifications'; // S5
import { UiModeProvider } from '../pages/Intel'; // intel agent (S4)
import { openAdminPlane } from '../pages/Sso'; // unified sign-in

export function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState<string>(() => document.documentElement.getAttribute('data-theme') ?? 'dark');
  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('nd.theme', next); } catch { /* ignore */ }
    setTheme(next);
  };
  return [theme, toggle];
}

export function ThemeLangControls() {
  const { t, lang, setLang } = useI18n();
  const [theme, toggle] = useTheme();
  return (
    <>
      <div className="segmented seg-compact" role="group" aria-label={t('top.lang')}>
        <button type="button" aria-pressed={lang === 'vi'} onClick={() => setLang('vi')} lang="vi">VI</button>
        <button type="button" aria-pressed={lang === 'en'} onClick={() => setLang('en')} lang="en">EN</button>
      </div>
      <Button
        variant="ghost"
        size="sm"
        icon={theme === 'dark' ? 'sun' : 'moon'}
        onClick={toggle}
        aria-label={theme === 'dark' ? t('top.theme.toLight') : t('top.theme.toDark')}
        title={theme === 'dark' ? t('top.theme.toLight') : t('top.theme.toDark')}
      />
    </>
  );
}

/** Link to a section of the current org, keeping the global project filter. */
export function useOrgHref() {
  const { orgId, projectId } = useOrg();
  return (path: string, extra?: Record<string, string>) => {
    const p = new URLSearchParams();
    if (projectId) p.set('project', projectId);
    if (extra) for (const [k, v] of Object.entries(extra)) p.set(k, v);
    const s = p.toString();
    return `/o/${orgId}/${path}${s ? '?' + s : ''}`;
  };
}

const NAV: { path: string; key: TKey; icon: IconName; perm: Action }[] = [
  { path: 'overview', key: 'nav.overview', icon: 'overview', perm: 'org.read' },
  { path: 'assets', key: 'nav.assets', icon: 'assets', perm: 'asset.read' },
  { path: 'findings', key: 'nav.findings', icon: 'findings', perm: 'finding.read' },
  { path: 'sources', key: 'nav.sources', icon: 'sources', perm: 'source.read' },
  { path: 'scans', key: 'nav.scans', icon: 'shield', perm: 'scan.read' as Action }, // orchestrator
  { path: 'monitoring', key: 'nav.monitoring', icon: 'clock', perm: 'scan.read' as Action }, // S5
  { path: 'notifications', key: 'nav.notifications', icon: 'bell', perm: 'finding.read' }, // S5
  { path: 'ai', key: 'nav.ai', icon: 'search', perm: 'finding.read' }, // AI (S6)
  { path: 'intel', key: 'nav.intel', icon: 'shield', perm: 'intel.read' as Action }, // intel (S4)
  { path: 'tasks', key: 'nav.tasks', icon: 'check', perm: 'task.read' as Action }, // remediation (S4)
  { path: 'pentest', key: 'nav.pentest', icon: 'lock', perm: 'finding.read' }, // pentest checklist (0027)
  { path: 'reports', key: 'nav.reports', icon: 'reports', perm: 'report.read' },
  { path: 'audit', key: 'nav.audit', icon: 'audit', perm: 'audit.read' },
  { path: 'settings', key: 'nav.settings', icon: 'settings', perm: 'org.read' },
];

function UserMenu() {
  const { t } = useI18n();
  const { me, logout } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);
  if (!me) return null;
  const words = me.user.name.split(/\s+/).filter((w) => /^\p{L}/u.test(w));
  const initials = (words.length > 1 ? words[0][0] + words[words.length - 1][0] : words[0]?.slice(0, 2) ?? '?').toUpperCase();
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="avatar-btn" aria-haspopup="menu" aria-expanded={open} aria-label={t('top.user')} onClick={() => setOpen((o) => !o)}>
        <span className="avatar" aria-hidden="true">{initials}</span>
      </button>
      {open ? (
        <div className="menu" role="menu">
          <div className="menu-head">
            <strong>{me.user.name}</strong>
            <span className="faint">{me.user.email}</span>
          </div>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); navigate('/account/security'); }}>
            <Icon name="key" />{t('id.sec.menu')}
          </button>
          {me.platform_admin ? (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); void openAdminPlane(); }}>
              <Icon name="shield" />{t('sso.toAdmin')}
            </button>
          ) : null}
          <button type="button" role="menuitem" onClick={async () => { await logout(); navigate('/login', { replace: true }); }}>
            <Icon name="logout" />{t('top.logout')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Rail({ onNavigate }: { onNavigate?: () => void }) {
  const { t, tx } = useI18n();
  const { me } = useSession();
  const org = useOrg();
  const href = useOrgHref();
  const navigate = useNavigate();
  const location = useLocation();
  const orgs = me?.orgs ?? [];
  const section = location.pathname.split('/')[3] || 'overview';
  return (
    <>
      <a className="wordmark" href={href('overview')} onClick={(e) => { e.preventDefault(); navigate(href('overview')); onNavigate?.(); }}>
        <img src="/brand/logo-white-emblem.png" alt="" className="brand-mark" width="30" height="25" />
        <span>NOOSPIRE</span>
      </a>
      <div className="org-card">
        <label className="sr-only" htmlFor="org-switch">{t('top.org')}</label>
        {orgs.length > 1 ? (
          <select
            id="org-switch"
            className="select select-sm"
            value={org.orgId}
            onChange={(e) => { navigate(`/o/${e.target.value}/${section}`); onNavigate?.(); }}
          >
            {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}{o.status && o.status !== 'ACTIVE' ? ` · ${tx('org.st', o.status)}` : ''}</option>)}
          </select>
        ) : (
          <div className="org-name" id="org-switch">{org.me.org.name}</div>
        )}
        <div className="org-meta">
          <span>{t('top.role', { role: tx('role', org.me.role) })}</span>
          {org.me.org.is_demo ? <span className="tag">{t('top.demo')}</span> : null}
          {org.status === 'SUSPENDED' ? <span className="tag tag-bad">{tx('org.st', org.status)}</span> : null}
        </div>
      </div>
      <nav aria-label={t('nav.main')} className="nav">
        {NAV.filter((n) => org.can(n.perm)).map((n) => (
          <Link key={n.path} to={href(n.path)} onClick={onNavigate} aria-current={section === n.path ? 'page' : undefined}>
            <Icon name={n.icon} />{t(n.key)}
          </Link>
        ))}
      </nav>
    </>
  );
}

function TopBar({ onMenu }: { onMenu: () => void }) {
  const { t } = useI18n();
  const org = useOrg();
  return (
    <div className="topbar">
      <Button variant="ghost" size="sm" icon="menu" className="menu-btn" onClick={onMenu} aria-label={t('nav.menu')} />
      <div className="project-filter">
        <label htmlFor="project-filter">{t('top.project')}</label>
        <select id="project-filter" className="select select-sm" value={org.projectId} onChange={(e) => org.setProjectId(e.target.value)}>
          <option value="">{t('top.allProjects')}</option>
          {org.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>
      <div className="topbar-right">
        <NotificationBell />
        <ThemeLangControls />
        <UserMenu />
      </div>
    </div>
  );
}

export function OrgLayout() {
  const { orgId = '' } = useParams();
  const { me } = useSession();
  const { t } = useI18n();
  const state = useOrgState(orgId, me?.user.id ?? '');
  const [navOpen, setNavOpen] = useState(false);
  const location = useLocation();
  useEffect(() => { setNavOpen(false); }, [location.pathname]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navOpen]);

  if (!me) return <Navigate to="/login" replace />;
  if (state.error && !state.value) {
    return (
      <main className="center-page">
        {state.error.status === 404 || state.error.status === 403
          ? <Empty icon="lock" title={t('org.notFound')} action={<a className="btn btn-secondary" href="/">{t('org.goHome')}</a>} />
          : <ErrorState error={state.error} onRetry={state.retry} />}
      </main>
    );
  }
  if (!state.value) return <main className="center-page"><Skeleton rows={6} /></main>;
  // Not yet activated (or rejected) by the platform: only the waiting/rejected screen is reachable.
  if (state.value.status === 'PENDING' || state.value.status === 'REJECTED') {
    return <LifecycleScreen orgId={orgId} me={state.value.me} onRecheck={state.retry} />;
  }

  return (
    <OrgProvider value={state.value}>
      <a href="#main" className="skip sr-only">{t('app.skip')}</a>
      <div className={'shell' + (navOpen ? ' nav-open' : '')}>
        <aside className="rail" id="rail">
          <div className="rail-close">
            <Button variant="ghost" size="sm" icon="x" onClick={() => setNavOpen(false)} aria-label={t('nav.close')} />
          </div>
          <Rail onNavigate={() => setNavOpen(false)} />
        </aside>
        {navOpen ? <div className="rail-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" /> : null}
        <div className="main">
          <TopBar onMenu={() => setNavOpen(true)} />
          <main id="main" className="content" tabIndex={-1}>
            <UnverifiedBanner />
            {state.value.status === 'SUSPENDED' ? <SuspendedBanner reason={state.value.me.status_reason ?? null} /> : null}
            <UiModeProvider><Outlet /></UiModeProvider>
          </main>
        </div>
        <AiDock />
      </div>
    </OrgProvider>
  );
}

function SuspendedBanner({ reason }: { reason: string | null }) {
  const { t } = useI18n();
  return (
    <div className="suspended-banner">
      <Notice tone="warn" icon="lock">
        <span role="status"><strong>{t('lc.suspended.banner')}</strong>{reason ? <> {t('lc.suspended.reason', { reason })}</> : null}</span>
      </Notice>
    </div>
  );
}
