import { api, errorText, setUnauthorizedHandler, ApiError } from './api.js';
import { t, getLang, setLang } from './i18n.js';
import { html, ic, mount, $, $$, toast, busy, closeDrawer, orgPill, sevCells } from './ui.js';

export const state = { user: null, orgs: [], org: null, platform: false, counts: { urgent: 0, pending: 0 } };

const ORG_ADMIN = new Set(['OWNER', 'ADMIN', 'PLATFORM_ADMIN', 'SUPER_ADMIN']);
export const canAdminOrg = () => state.platform || ORG_ADMIN.has((state.org?.role || '').toUpperCase());
export const orgActive = () => state.platform || state.org?.status === 'ACTIVE';

/* ---------- Theme ---------- */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('noos.theme', theme); } catch (_) { /* storage off */ }
}
function toggleTheme() { applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'); }

/* ---------- Routing ---------- */
const ROUTES = [
  { re: /^\/?$/, name: 'overview', load: () => import('./views/overview.js') },
  { re: /^\/sites\/?$/, name: 'sites', load: () => import('./views/sites.js') },
  { re: /^\/sites\/new\/?$/, name: 'add', load: () => import('./views/onboard.js') },
  { re: /^\/sites\/([0-9a-f-]{36})\/?$/, name: 'site', load: () => import('./views/site.js') },
  { re: /^\/findings\/?$/, name: 'findings', load: () => import('./views/findings.js') },
  { re: /^\/reports\/?$/, name: 'reports', load: () => import('./views/reports.js') },
  { re: /^\/integrations\/?$/, name: 'integrations', load: () => import('./views/integrations.js') },
  { re: /^\/keys\/?$/, name: 'keys', load: () => import('./views/keys.js') },
  { re: /^\/admin\/?$/, name: 'admin', load: () => import('./views/admin.js'), platform: true },
];
const NAV_OF = { overview: 'overview', sites: 'sites', add: 'sites', site: 'sites', findings: 'findings', reports: 'reports', integrations: 'integrations', keys: 'keys', admin: 'admin' };

export function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

function parseHash() {
  const h = decodeURIComponent(location.hash.replace(/^#/, '')) || '/';
  const [path, qs] = h.split('?');
  return { path, query: Object.fromEntries(new URLSearchParams(qs || '')) };
}

let cleanups = [];
let routeToken = 0;

async function route() {
  closeDrawer();
  cleanups.forEach((fn) => { try { fn(); } catch (_) { /* ignore */ } });
  cleanups = [];
  const token = ++routeToken;
  const { path, query } = parseHash();

  if (path === '/login' || path === '/signup') {
    if (state.user) return go('#/');
    return path === '/login' ? renderLogin() : renderSignup();
  }
  if (!state.user) return go('#/login');

  let match = null, params = [];
  for (const r of ROUTES) { const m = path.match(r.re); if (m) { match = r; params = m.slice(1); break; } }
  if (!match || (match.platform && !state.platform)) return go('#/');
  if (!orgActive() && match.name !== 'overview' && !match.platform) return go('#/');

  renderShell(NAV_OF[match.name]);
  const el = $('#content');
  el.scrollTop = 0;
  window.scrollTo(0, 0);
  const ctx = {
    el, params, query, state, go,
    alive: () => token === routeToken,
    onCleanup: (fn) => cleanups.push(fn),
    setTitle: (title, crumbs = []) => setTitle(title, crumbs),
    refreshCounts,
  };
  try {
    if (!orgActive() && !state.platform) {
      const mod = await import('./views/pending.js');
      if (token === routeToken) await mod.default(ctx);
      return;
    }
    const mod = await match.load();
    if (token === routeToken) await mod.default(ctx);
  } catch (err) {
    if (token !== routeToken) return;
    if (err instanceof ApiError && err.status === 401) return;
    console.error(err);
    mount(el, html`<div class="frame">${raw404(err)}</div>`);
  }
  if (token === routeToken) $('#content')?.focus({ preventScroll: true });
}

function raw404(err) {
  return html`<div class="empty">${ic('alert')}<h3>${t('err.load')}</h3><p>${errorText(err)}</p><a class="btn sm" href="#/">${t('nav.overview')}</a></div>`;
}

function setTitle(title, crumbs) {
  document.title = `${title} · Noospire`;
  const c = $('#crumbs');
  if (!c) return;
  mount(c, html`${crumbs.map((cr) => html`<a href="${cr.href}">${cr.label}</a>${ic('chevronRight')}`)}<strong>${title}</strong>`);
}

/* ---------- Shell ---------- */
let shellKey = '';
function renderShell(active) {
  const key = [getLang(), state.org?.id, state.org?.status, state.counts.urgent, state.counts.pending, state.platform, orgActive()].join('|');
  const app = $('#app');
  if (shellKey === key && $('.shell', app)) { markNav(active); return; }
  shellKey = key;
  const lock = !orgActive();
  const navItem = (id, href, label, iconName, extra = '') => html`<a href="${href}" data-nav="${id}"${lock && id !== 'overview' ? html` aria-disabled="true" tabindex="-1"` : ''}>${ic(iconName)}<span>${label}</span>${extra}</a>`;
  const urgent = state.counts.urgent;
  mount(app, html`
    <a class="sr-only skip" href="#content" id="skip">${getLang() === "vi" ? "Bỏ qua tới nội dung" : "Skip to content"}</a>
    <div class="shell" id="shell">
      <aside class="rail" id="rail" aria-label="Noospire">
        <a class="wordmark" href="#/"><img class="brand-mark" src="/brand/logo-white-emblem.png" alt="" width="30" height="25"><span>NOOSPIRE</span></a>
        ${state.org ? html`
          <div class="org-card">
            <div class="org-name">${state.org.name}</div>
            <div class="org-meta">${orgPill(state.org.status)}<span>${t('role.' + (state.org.role || 'VIEWER').toUpperCase())}</span></div>
            ${state.orgs.length > 1 ? html`<label class="sr-only" for="org-switch">${t('org.switch')}</label>
              <select id="org-switch" class="input" style="height:32px;font-size:12.5px">${state.orgs.map((o) => html`<option value="${o.id}"${o.id === state.org.id ? html` selected` : ''}>${o.name}</option>`)}</select>` : ''}
          </div>` : ''}
        <nav class="nav" aria-label="${t('nav.overview')}">
          ${navItem('overview', '#/', t('nav.overview'), 'home')}
          ${navItem('sites', '#/sites', t('nav.sites'), 'globe')}
          ${navItem('findings', '#/findings', t('nav.findings'), 'alert', urgent ? html`<span class="count hot" aria-label="${t('ov.status.urgent', { n: urgent })}">${urgent}</span>` : '')}
          ${navItem('reports', '#/reports', t('nav.reports'), 'report')}
          ${navItem('integrations', '#/integrations', t('nav.integrations'), 'plug')}
          ${navItem('keys', '#/keys', t('nav.keys'), 'key')}
        </nav>
        ${state.platform ? html`
          <div class="nav-label">${t('nav.platform')}</div>
          <nav class="nav" aria-label="${t('nav.platform')}">
            <a href="#/admin" data-nav="admin">${ic('building')}<span>${t('nav.orgs')}</span>${state.counts.pending ? html`<span class="count hot">${state.counts.pending}</span>` : ''}</a>
          </nav>` : ''}
        <div class="rail-foot">
          <div style="padding:6px 10px 8px;font-size:12.5px;min-width:0">
            <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${state.user.username}</div>
            <div class="faint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${state.user.email || ''}</div>
          </div>
          <button class="btn ghost" id="logout" style="justify-content:flex-start">${ic('logout')}${t('top.logout')}</button>
        </div>
      </aside>
      <div class="main">
        <header class="topbar">
          <button class="btn ghost icon-only menu-btn" id="menu" aria-label="${t('nav.menu')}" aria-expanded="false" aria-controls="rail">${ic('menu')}</button>
          <div class="crumbs" id="crumbs"></div>
          <div class="tools">
            <button class="btn ghost sm" id="lang" aria-label="${t('top.langLabel')}">${ic('lang')}${t('top.lang')}</button>
            <button class="btn ghost icon-only" id="theme" aria-label="${t('top.theme')}">${ic(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun')}</button>
          </div>
        </header>
        <main class="content" id="content" tabindex="-1"></main>
      </div>
    </div>`);
  markNav(active);
  $('#skip').addEventListener('click', (e) => { e.preventDefault(); $('#content').focus(); });
  $('#logout').addEventListener('click', logout);
  $('#lang').addEventListener('click', () => { setLang(getLang() === 'vi' ? 'en' : 'vi'); shellKey = ''; route(); });
  $('#theme').addEventListener('click', toggleTheme);
  const shell = $('#shell');
  $('#menu').addEventListener('click', () => {
    const open = !shell.classList.contains('nav-open');
    shell.classList.toggle('nav-open', open);
    $('#menu').setAttribute('aria-expanded', String(open));
  });
  $$('.nav a', app).forEach((a) => a.addEventListener('click', () => shell.classList.remove('nav-open')));
  $('#org-switch')?.addEventListener('change', (e) => {
    const next = state.orgs.find((o) => o.id === e.target.value);
    if (!next) return;
    state.org = next;
    try { localStorage.setItem('noos.org', next.id); } catch (_) { /* storage off */ }
    shellKey = '';
    refreshCounts().then(route);
  });
}

function markNav(active) {
  $$('.nav a').forEach((a) => {
    if (a.dataset.nav === active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

export async function refreshCounts() {
  if (!state.user) return;
  const jobs = [];
  if (orgActive()) {
    jobs.push(Promise.all(['CRITICAL', 'HIGH'].map((sev) => api('/findings', { query: { status_group: 'open', severity: sev, size: 1 } })))
      .then((rs) => { state.counts.urgent = rs.reduce((a, r) => a + (r?.total || 0), 0); })
      .catch(() => {}));
  }
  if (state.platform) {
    jobs.push(api('/admin/overview').then((o) => { state.counts.pending = o?.pending_approval || 0; }).catch(() => {}));
  }
  await Promise.all(jobs);
  shellKey = '';
}

/* ---------- Session ---------- */
async function loadSession() {
  try {
    state.user = await api('/auth/me', { quiet401: true });
  } catch (err) {
    state.user = null;
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    return;
  }
  state.platform = !!(state.user.is_owner || state.user.is_ultra_admin);
  state.orgs = (await api('/orgs').catch(() => [])) || [];
  let pref = null;
  try { pref = localStorage.getItem('noos.org'); } catch (_) { pref = null; }
  state.org = state.orgs.find((o) => o.id === pref)
    || state.orgs.find((o) => o.status === 'ACTIVE' && o.role !== 'PLATFORM_ADMIN')
    || state.orgs.find((o) => o.status === 'ACTIVE')
    || state.orgs[0] || null;
  await refreshCounts();
}

export async function reloadOrg() {
  const orgs = (await api('/orgs').catch(() => null)) || state.orgs;
  state.orgs = orgs;
  state.org = orgs.find((o) => o.id === state.org?.id) || orgs[0] || null;
  shellKey = '';
}

async function logout() {
  try { await api('/auth/logout', { method: 'POST' }); } catch (_) { /* session may already be gone */ }
  state.user = null; state.org = null; state.orgs = [];
  shellKey = '';
  go('#/login');
}

setUnauthorizedHandler(() => {
  if (!state.user) return;
  state.user = null;
  shellKey = '';
  toast(t('err.session'), 'bad');
  go('#/login');
});

/* ---------- Auth screens ---------- */
function authFrame(formTpl, wide = false) {
  const demo = [
    { host: 'shop.example.com', c: { CRITICAL: 1, HIGH: 2, MEDIUM: 3, LOW: 1, INFO: 4 } },
    { host: 'api.example.com', c: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 2, INFO: 1 } },
    { host: 'blog.example.com', c: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 2 } },
  ];
  mount($('#app'), html`
    <div class="auth-tools">
      <button class="btn ghost sm" id="lang" aria-label="${t('top.langLabel')}">${ic('lang')}${t('top.lang')}</button>
      <button class="btn ghost icon-only" id="theme" aria-label="${t('top.theme')}">${ic(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun')}</button>
    </div>
    <div class="auth">
      <section class="auth-side">
        <div class="wordmark" style="padding:0"><img class="brand-mark" src="/brand/logo-white-emblem.png" alt="" width="30" height="25"><span>NOOSPIRE</span></div>
        <h2 class="claim">${t('auth.claim')}</h2>
        <p>${t('auth.claimSub')}</p>
        <figure class="auth-demo" style="margin:0">
          <ul class="list">${demo.map((d) => html`<li><span class="grow"><span class="line1 mono" style="font-size:12.5px">${d.host}</span></span>${sevCells(d.c)}</li>`)}</ul>
          <figcaption>${t('auth.demoCaption')}</figcaption>
        </figure>
      </section>
      <main class="auth-main"><form class="auth-form${wide ? ' wide' : ''}" id="auth-form" novalidate>${formTpl}</form></main>
    </div>`);
  document.title = 'Noospire';
  $('#lang').addEventListener('click', () => { setLang(getLang() === 'vi' ? 'en' : 'vi'); route(); });
  $('#theme').addEventListener('click', toggleTheme);
}

function fieldError(input, message) {
  input.setAttribute('aria-invalid', message ? 'true' : 'false');
  let err = input.parentElement.querySelector('.err');
  if (!message) { err?.remove(); return; }
  if (!err) { err = document.createElement('span'); err.className = 'err'; err.id = input.id + '-err'; input.parentElement.appendChild(err); }
  err.textContent = message;
  input.setAttribute('aria-describedby', err.id);
}

function formNotice(message) {
  const f = $('#auth-form');
  let n = $('#form-notice', f);
  if (!message) { n?.remove(); return; }
  if (!n) { n = document.createElement('div'); n.id = 'form-notice'; n.className = 'notice bad'; n.setAttribute('role', 'alert'); f.insertBefore(n, $('button[type=submit]', f)); }
  n.innerHTML = String(html`${ic('alert')}<div>${message}</div>`);
}

function renderLogin() {
  authFrame(html`
    <h1>${t('auth.login.title')}</h1>
    <p class="lede">${t('auth.login.lede')}</p>
    <label class="field"><span>${t('auth.identifier')}</span><input class="input" id="identifier" name="identifier" autocomplete="username" required></label>
    <label class="field"><span>${t('auth.password')}</span><input class="input" id="password" name="password" type="password" autocomplete="current-password" required></label>
    <button class="btn primary" type="submit" style="height:42px">${t('auth.login.submit')}</button>
    <p class="muted" style="font-size:13.5px">${t('auth.toSignup')} <a href="#/signup">${t('auth.toSignupLink')}</a></p>`);
  const form = $('#auth-form');
  $('#identifier').focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('#identifier'), pw = $('#password');
    fieldError(id, id.value.trim() ? '' : t('err.required'));
    fieldError(pw, pw.value ? '' : t('err.required'));
    if (!id.value.trim() || !pw.value) return;
    formNotice('');
    await busy($('button[type=submit]', form), async () => {
      try {
        await api('/auth/login', { method: 'POST', body: { email: id.value.trim(), password: pw.value }, quiet401: true });
        await loadSession();
        shellKey = '';
        go('#/');
      } catch (err) {
        formNotice(err instanceof ApiError && err.status === 401 ? t('err.login') : errorText(err));
      }
    });
  });
}

function renderSignup() {
  authFrame(html`
    <h1>${t('auth.signup.title')}</h1>
    <p class="lede">${t('auth.signup.lede')}</p>
    <div class="section-title" style="margin:4px 0 -6px">${t('auth.companySection')}</div>
    <div class="form-grid">
      <label class="field wide"><span>${t('auth.company')}</span><input class="input" id="company" required autocomplete="organization"></label>
      <label class="field"><span>${t('auth.website')}</span><input class="input" id="website" type="url" placeholder="https://" autocomplete="url"></label>
      <label class="field"><span>${t('auth.size')}</span><select class="input" id="size">${['1', '2', '3', '4'].map((k) => html`<option value="${t('auth.size.' + k)}">${t('auth.size.' + k)}</option>`)}</select></label>
      <label class="field"><span>${t('auth.contact')}</span><input class="input" id="contact" autocomplete="name"></label>
      <label class="field"><span>${t('auth.phone')}</span><input class="input" id="phone" type="tel" autocomplete="tel"></label>
      <label class="field wide"><span>${t('auth.usecase')}</span><textarea class="input" id="usecase" rows="2" placeholder="${t('auth.usecasePh')}"></textarea></label>
    </div>
    <div class="section-title" style="margin:8px 0 -6px">${t('auth.accountSection')}</div>
    <div class="form-grid">
      <label class="field"><span>${t('auth.email')}</span><input class="input" id="email" type="email" required autocomplete="email"></label>
      <label class="field"><span>${t('auth.username')}</span><input class="input" id="username" required autocomplete="username" minlength="3"></label>
      <label class="field wide"><span>${t('auth.newPassword')}</span><input class="input" id="newpw" type="password" required autocomplete="new-password" minlength="12"><span class="help">${t('auth.passwordHelp')}</span></label>
    </div>
    <button class="btn primary" type="submit" style="height:42px">${t('auth.signup.submit')}</button>
    <p class="muted" style="font-size:13.5px">${t('auth.toLogin')} <a href="#/login">${t('auth.toLoginLink')}</a></p>`, true);
  const form = $('#auth-form');
  $('#company').focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const req = ['company', 'email', 'username'].map((id) => $('#' + id));
    let ok = true;
    req.forEach((i) => { const bad = !i.value.trim(); fieldError(i, bad ? t('err.required') : ''); ok = ok && !bad; });
    const pw = $('#newpw');
    const pwBad = pw.value.length < 12;
    fieldError(pw, pwBad ? t('err.password12') : '');
    if (!ok || pwBad) { form.querySelector('[aria-invalid=true]')?.focus(); return; }
    formNotice('');
    const profile = {
      website: $('#website').value.trim(), company_size: $('#size').value, contact_name: $('#contact').value.trim(),
      contact_phone: $('#phone').value.trim(), use_case: $('#usecase').value.trim(),
    };
    await busy($('button[type=submit]', form), async () => {
      try {
        await api('/auth/signup', { method: 'POST', quiet401: true, body: {
          organization_name: $('#company').value.trim(), email: $('#email').value.trim(),
          username: $('#username').value.trim(), password: pw.value, profile,
        } });
        await loadSession();
        shellKey = '';
        go('#/');
      } catch (err) { formNotice(errorText(err)); }
    });
  });
}

/* ---------- Boot ---------- */
async function boot() {
  setLang(getLang());
  try {
    await loadSession();
  } catch (err) {
    mount($('#app'), html`<div class="auth-main" style="min-height:100vh"><div class="frame" style="max-width:420px">${raw404(err)}</div></div>`);
    return;
  }
  window.addEventListener('hashchange', route);
  route();
}

boot();
