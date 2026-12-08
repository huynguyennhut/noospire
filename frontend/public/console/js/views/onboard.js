import { api, errorText } from '../api.js';
import { t } from '../i18n.js';
import { html, ic, mount, $, $$, toast, busy, pathOf } from '../ui.js';
import { canAdminOrg } from '../app.js';

const GROUPS = ['api', 'auth', 'admin', 'page', 'static'];
const DEFAULT_ON = new Set(['api', 'auth', 'admin', 'page']);

export default async function onboard(ctx) {
  ctx.setTitle(t('add.title'), [{ href: '#/sites', label: t('nav.sites') }]);
  if (!canAdminOrg()) { ctx.go('#/sites'); return; }
  const { el } = ctx;
  let catalog = [];
  api('/engines/catalog').then((c) => { catalog = c?.engines || c || []; }).catch(() => {});

  const renderStart = (value = '') => {
    mount(el, html`
      <div style="max-width:760px">
        <div class="page-head"><div><h1>${t('add.title')}</h1><p class="lede">${t('add.lede')}</p></div></div>
        <form class="frame" id="discover-form" novalidate>
          <div class="frame-body stack">
            <label class="field"><span>${t('add.url')}</span>
              <div class="row" style="flex-wrap:nowrap">
                <input class="input lg" id="url" type="url" inputmode="url" autocomplete="url" placeholder="https://www.ten-mien-cua-ban.vn" value="${value}" required style="flex:1">
                <button class="btn primary" type="submit" style="height:48px;padding:0 20px">${ic('search')}${t('add.discover')}</button>
              </div>
            </label>
            <div id="discover-status" aria-live="polite"></div>
          </div>
        </form>
      </div>`);
    const input = $('#url', el);
    input.focus();
    $('#discover-form', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      let url = input.value.trim();
      if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
      try { new URL(url); } catch (_) { url = ''; }
      const status = $('#discover-status', el);
      if (!url) { input.setAttribute('aria-invalid', 'true'); mount(status, html`<span class="err" style="color:var(--crit);font-size:12.5px">${t('err.url')}</span>`); return; }
      input.removeAttribute('aria-invalid');
      input.value = url;
      mount(status, html`<div class="stack" style="gap:8px"><div class="progress"></div><span class="faint" style="font-size:13px">${t('add.discovering')}</span></div>`);
      await busy($('button[type=submit]', el), async () => {
        try {
          const res = await api('/onboarding/discover', { method: 'POST', body: { url } });
          if (ctx.alive()) renderResult(res);
        } catch (err) {
          if (ctx.alive()) mount(status, html`<div class="notice bad">${ic('alert')}<div>${errorText(err)}</div></div>`);
        }
      });
    });
  };

  const renderResult = (res) => {
    const root = res.root_url;
    const items = res.endpoints.filter((e) => e.url.replace(/\/$/, '') !== root.replace(/\/$/, ''));
    const byGroup = Object.fromEntries(GROUPS.map((g) => [g, items.filter((e) => (GROUPS.includes(e.type) ? e.type : 'page') === g)]));
    const suggested = res.suggested_engines || [];
    const engName = (id) => { const k = 'engn.' + id; const v = t(k); return v !== k ? v : ((catalog.find((c) => c.id === id)?.name) || id); };
    let guessName = res.target_domain;
    const home = res.endpoints.find((e) => e.url.replace(/\/$/, '') === root.replace(/\/$/, ''));
    if (home?.title) guessName = home.title.slice(0, 80);

    mount(el, html`
      <div style="max-width:860px">
        <div class="page-head"><div><h1>${t('add.title')}</h1>
          <p class="lede">${t('add.found', { n: items.length, domain: res.target_domain, pages: res.pages_visited })}</p></div></div>
        <form id="confirm-form" novalidate>
          <section class="frame">
            <div class="frame-body form-grid">
              <label class="field"><span>${t('add.name')}</span><input class="input" id="site-name" value="${guessName}" required maxlength="255"><span class="help">${t('add.nameHelp')}</span></label>
              <div class="field"><span>${t('add.url')}</span><div class="copy" style="height:38px"><code>${root}</code></div><span class="help">${t('add.root')}</span></div>
            </div>
          </section>
          <section class="frame" style="margin-top:20px">
            ${items.length ? GROUPS.filter((g) => byGroup[g].length).map((g) => html`
              <div class="dgroup" data-group="${g}">
                <div class="dgroup-head">
                  <label class="check"><input type="checkbox" data-all="${g}"${DEFAULT_ON.has(g) ? html` checked` : ''}><span class="sr-only">${t('add.selectAll')}</span></label>
                  <div style="min-width:0"><h3>${t('add.g.' + g)} <span class="faint num">(${byGroup[g].length})</span></h3><div class="faint">${t('add.g.' + g + '.p')}</div></div>
                </div>
                ${byGroup[g].map((e) => html`
                  <label class="ditem">
                    <input type="checkbox" data-url="${e.url}" data-g="${g}"${DEFAULT_ON.has(g) ? html` checked` : ''}>
                    <span style="min-width:0"><span class="path" style="display:block">${pathOf(e.url)}</span>${e.title ? html`<span class="ttl" style="display:block">${e.title}</span>` : ''}</span>
                    ${e.status >= 300 && e.status < 400 ? html`<span class="tag">${t('add.redirect')}</span>` : ''}
                  </label>`)}
              </div>`) : html`<div class="empty">${ic('info')}<p>${t('add.nothing')}</p></div>`}
          </section>
          <section class="frame" style="margin-top:20px">
            <div class="frame-head"><h2>${t('add.engines')}</h2></div>
            <div class="frame-body stack">
              <div class="row">${suggested.map((id) => html`<span class="tag" style="height:26px;padding:0 10px;font-size:12px">${engName(id)}</span>`)}</div>
              <div class="notice">${ic('lock')}<div>${t('add.enginesNote')}</div></div>
            </div>
          </section>
          <div class="actionbar">
            <span class="count num" id="sel-count" aria-live="polite"></span>
            <span class="spacer"></span>
            <button class="btn ghost" type="button" id="again">${t('add.back')}</button>
            <button class="btn primary" type="submit">${ic('shield')}${t('add.confirm')}</button>
          </div>
        </form>
      </div>`);

    const boxes = () => $$('input[data-url]', el);
    const update = () => {
      const n = boxes().filter((b) => b.checked).length + 1; // the root is always monitored
      $('#sel-count', el).textContent = t('add.count', { n });
      $$('input[data-all]', el).forEach((all) => {
        const g = boxes().filter((b) => b.dataset.g === all.dataset.all);
        const on = g.filter((b) => b.checked).length;
        all.checked = on === g.length && on > 0;
        all.indeterminate = on > 0 && on < g.length;
      });
    };
    $$('input[data-all]', el).forEach((all) => all.addEventListener('change', () => {
      boxes().filter((b) => b.dataset.g === all.dataset.all).forEach((b) => { b.checked = all.checked; });
      update();
    }));
    boxes().forEach((b) => b.addEventListener('change', update));
    update();
    $('#again', el).addEventListener('click', () => renderStart(root));
    $('#confirm-form', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('#site-name', el);
      if (!name.value.trim()) { name.setAttribute('aria-invalid', 'true'); name.focus(); toast(t('err.required'), 'bad'); return; }
      const selected = boxes().filter((b) => b.checked).map((b) => b.dataset.url);
      await busy($('button[type=submit]', el), async () => {
        try {
          const r = await api('/onboarding/confirm', { method: 'POST', body: { url: root, name: name.value.trim(), selected_urls: selected } });
          toast(t('add.done', { name: r.name }));
          ctx.go(`#/sites/${r.asset_id}?new=1`);
        } catch (err) { toast(errorText(err), 'bad'); }
      });
    });
  };

  renderStart(ctx.query.url || '');
}
