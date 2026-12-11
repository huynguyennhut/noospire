import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from './icons';
import { Button } from './ui';
import { EnvBadge } from './admin';
import { useI18n, type TKey } from '../i18n';
import { useSession } from '../lib/session';
import { openDashPlane } from '../pages/Sso'; // unified sign-in

export function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState<string>(() => document.documentElement.getAttribute('data-theme') ?? 'dark');
  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('na.theme', next); } catch { /* ignore */ }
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

const NAV: { path: string; key: TKey; icon: IconName }[] = [
  { path: '/', key: 'nav.overview', icon: 'overview' },
  { path: '/orgs', key: 'nav.orgs', icon: 'building' },
  { path: '/requests', key: 'nav.requests', icon: 'check' },     // 0017 manual verification
  { path: '/users', key: 'nav.users', icon: 'users' },
  { path: '/audit', key: 'nav.audit', icon: 'audit' },
  { path: '/system', key: 'nav.system', icon: 'server' },
  { path: '/engines', key: 'nav.engines', icon: 'shield' },   // orchestrator
  { path: '/runners', key: 'nav.runners', icon: 'key' },      // orchestrator
  { path: '/jobs', key: 'nav.jobs', icon: 'clock' },          // orchestrator
  { path: '/intel', key: 'nav.intel', icon: 'shield' },        // intel (S4)
  { path: '/bot', key: 'nav.bot', icon: 'send' },              // 0015 bot fleet
  { path: '/mail-outbox', key: 'nav.mail', icon: 'inbox' },   // identity
  { path: '/platform', key: 'nav.platform', icon: 'settings' },  // 0017 AI key + mail
  { path: '/security', key: 'nav.security', icon: 'key' },     // identity
];

function initials(name: string) {
  const words = name.split(/\s+/).filter((w) => /^\p{L}/u.test(w));
  return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : words[0]?.slice(0, 2) ?? '?').toUpperCase();
}

function UserMenu() {
  const { t, tx } = useI18n();
  const { admin, logout } = useSession();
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
  if (!admin) return null;
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="avatar-btn" aria-haspopup="menu" aria-expanded={open} aria-label={t('top.user')} onClick={() => setOpen((o) => !o)}>
        <span className="avatar avatar-admin" aria-hidden="true">{initials(admin.name || admin.email)}</span>
      </button>
      {open ? (
        <div className="menu" role="menu">
          <div className="menu-head">
            <strong>{admin.name}</strong>
            <span className="faint">{admin.email}</span>
            <span className="mono small faint">{tx('arole', admin.role)}</span>
          </div>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); void openDashPlane(); }}>
            <Icon name="building" />{t('sso.toDash')}
          </button>
          <button type="button" role="menuitem" onClick={async () => { await logout(); navigate('/login', { replace: true }); }}>
            <Icon name="logout" />{t('top.logout')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function isActive(path: string, pathname: string) {
  return path === '/' ? pathname === '/' : pathname === path || pathname.startsWith(path + '/');
}

function Rail({ onNavigate }: { onNavigate?: () => void }) {
  const { t, tx } = useI18n();
  const { admin, env } = useSession();
  const { pathname } = useLocation();
  return (
    <>
      <Link className="wordmark" to="/" onClick={onNavigate}>
        <img src="/brand/logo-white-emblem.png" alt="" className="brand-mark" width="30" height="25" />
        <span>NOOSPIRE</span>
      </Link>
      <div className="plane-card">
        <div className="plane-label"><Icon name="shield" />{t('app.plane')}</div>
        <EnvBadge env={env} />
      </div>
      <nav aria-label={t('nav.main')} className="nav">
        {NAV.map((n) => (
          <Link key={n.path} to={n.path} onClick={onNavigate} aria-current={isActive(n.path, pathname) ? 'page' : undefined}>
            <Icon name={n.icon} />{t(n.key)}
          </Link>
        ))}
      </nav>
      {admin ? (
        <div className="rail-foot">
          <span className="avatar avatar-admin" aria-hidden="true">{initials(admin.name || admin.email)}</span>
          <div className="min0">
            <div className="ellipsis small">{admin.name}</div>
            <div className="mono small faint">{tx('arole', admin.role)}</div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function TopBar({ onMenu }: { onMenu: () => void }) {
  const { t } = useI18n();
  const { env, canMutate } = useSession();
  return (
    <div className="topbar">
      <Button variant="ghost" size="sm" icon="menu" className="menu-btn" onClick={onMenu} aria-label={t('nav.menu')} />
      <div className="topbar-plane">
        <span className="topbar-title">{t('app.plane')}</span>
        <EnvBadge env={env} compact />
        {!canMutate ? <span className="pill pill-neutral" title={t('app.readonlyHint')}><Icon name="lock" />{t('app.readonly')}</span> : null}
      </div>
      <div className="topbar-right">
        <ThemeLangControls />
        <UserMenu />
      </div>
    </div>
  );
}

export function AdminLayout() {
  const { t } = useI18n();
  const { env } = useSession();
  const [navOpen, setNavOpen] = useState(false);
  const location = useLocation();
  useEffect(() => { setNavOpen(false); }, [location.pathname]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navOpen]);

  return (
    <>
      <a href="#main" className="skip sr-only">{t('app.skip')}</a>
      <div className={'shell admin-shell' + (navOpen ? ' nav-open' : '') + (env === 'PRODUCTION' ? ' is-prod' : '')}>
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
            <Outlet />
          </main>
        </div>
      </div>
    </>
  );
}
