import { api, errorText, reportUrl } from '../api.js';
import { t, dateTime } from '../i18n.js';
import { html, ic, mount, $, toast, busy, skeletonRows, errorBlock } from '../ui.js';
import { state } from '../app.js';

export default async function reports(ctx) {
  ctx.setTitle(t('r.title'));
  const { el } = ctx;
  let assets = [];
  try { assets = (await api('/assets', { query: { size: 200 } }))?.items || []; } catch (_) { assets = []; }
  if (!ctx.alive()) return;
  const names = Object.fromEntries(assets.map((a) => [a.id, a.name]));

  mount(el, html`
    <div class="page-head"><div><h1>${t('r.title')}</h1><p class="lede">${t('r.lede')}</p></div></div>
    <form class="frame" id="r-form" novalidate>
      <div class="frame-head"><h2>${t('r.new')}</h2></div>
      <div class="frame-body">
        <div class="row" style="align-items:flex-end;gap:14px">
          <label class="field" style="flex:1 1 220px"><span>${t('r.site')}</span>
            <select class="input" id="r-site">
              ${state.platform ? html`<option value="">${t('r.estate')}</option>` : html`<option value="" disabled selected>${t('r.pick')}</option>`}
              ${assets.map((a) => html`<option value="${a.id}"${!state.platform && assets.length === 1 ? html` selected` : ''}>${a.name}</option>`)}
            </select></label>
          <label class="field" style="flex:1 1 220px"><span>${t('r.type')}</span>
            <select class="input" id="r-type"><option value="executive">${t('r.executive')}</option><option value="technical">${t('r.technical')}</option></select></label>
          <button class="btn primary" type="submit">${ic('report')}${t('r.create')}</button>
        </div>
      </div>
    </form>
    <section class="frame">
      <div class="frame-head"><h2>${t('r.list')}</h2></div>
      <div id="r-list">${skeletonRows(4)}</div>
    </section>`);

  const load = async () => {
    const box = $('#r-list', el);
    try {
      const list = await api('/reports');
      if (!ctx.alive()) return;
      if (!list?.length) { mount(box, html`<div class="empty">${ic('report')}<p>${t('r.empty')}</p></div>`); return; }
      mount(box, html`<div class="table-wrap"><table class="ledger">
        <thead><tr><th scope="col">${t('col.report')}</th><th scope="col" class="hide-sm">${t('col.type')}</th><th scope="col" class="hide-sm">${t('col.created')}</th><th scope="col">${t('col.files')}</th></tr></thead>
        <tbody>${list.map((r) => html`<tr>
          <td><span class="title">${r.title}</span><span class="sub" style="font-family:var(--font)">${r.asset_id ? names[r.asset_id] || r.target_scope : t('r.estate')}</span></td>
          <td class="hide-sm">${r.report_type === 'executive' ? t('r.executive') : t('r.technical')}</td>
          <td class="hide-sm nowrap faint">${dateTime(r.created_at)}</td>
          <td class="nowrap"><div class="row" style="gap:6px">${(r.formats || []).map((f) => html`<a class="btn sm" href="${reportUrl(r.id, f)}" target="_blank" rel="noopener">${f.toUpperCase()}</a>`)}</div></td>
        </tr>`)}</tbody></table></div>`);
    } catch (err) { if (ctx.alive()) mount(box, errorBlock(errorText(err))); }
  };

  $('#r-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    const site = $('#r-site', el).value;
    if (!site && !state.platform) { toast(t('r.pick'), 'bad'); $('#r-site', el).focus(); return; }
    busy($('button[type=submit]', el), async () => {
      try {
        await api('/reports', { method: 'POST', body: { asset_id: site || null, report_type: $('#r-type', el).value, formats: ['html', 'pdf', 'json'] } });
        toast(t('r.created'));
        load();
      } catch (err) { toast(errorText(err), 'bad'); }
    });
  });
  await load();
}
