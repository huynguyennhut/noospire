import { errorText } from '../api.js';
import { t } from '../i18n.js';
import { html, ic, mount, $, sevLegend, skeletonRows, errorBlock, RUNNING_SCAN } from '../ui.js';
import { loadSiteRows, siteLedger, bindLedger, emptySites } from './common.js';
import { canAdminOrg } from '../app.js';

export default async function sites(ctx) {
  ctx.setTitle(t('sites.title'));
  const { el } = ctx;
  mount(el, html`
    <div class="page-head">
      <div><h1>${t('sites.title')}</h1><p class="lede">${t('sites.lede')}</p></div>
      ${canAdminOrg() ? html`<div class="actions"><a class="btn primary" href="#/sites/new">${ic('plus')}${t('nav.add')}</a></div>` : ''}
    </div>
    <section class="frame">
      <div class="frame-head"><h2>${t('nav.sites')}</h2><div class="actions hide-sm">${sevLegend()}</div></div>
      <div id="ledger">${skeletonRows(5)}</div>
    </section>`);
  let timer = null;
  ctx.onCleanup(() => clearTimeout(timer));
  const load = async () => {
    const box = $('#ledger', el);
    try {
      const { rows } = await loadSiteRows();
      if (!ctx.alive()) return;
      if (!rows.length) mount(box, emptySites());
      else { mount(box, siteLedger(rows)); bindLedger(box, ctx, load); }
      clearTimeout(timer);
      if (rows.some((r) => r.scan && RUNNING_SCAN.has(r.scan.status))) timer = setTimeout(load, 5000);
    } catch (err) {
      if (!ctx.alive()) return;
      mount(box, errorBlock(errorText(err), 'sites-retry'));
      $('#sites-retry', el)?.addEventListener('click', load);
    }
  };
  await load();
}
