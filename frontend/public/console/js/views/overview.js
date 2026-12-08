import { errorText } from '../api.js';
import { t } from '../i18n.js';
import { html, ic, mount, $, $$, sevChip, sevLegend, skeletonRows, errorBlock, ago, RUNNING_SCAN } from '../ui.js';
import { loadSiteRows, siteLedger, bindLedger, emptySites, dailyControl, openFinding } from './common.js';
import { canAdminOrg } from '../app.js';

export default async function overview(ctx) {
  ctx.setTitle(t('ov.title'));
  const { el } = ctx;
  mount(el, html`
    <div class="page-head">
      <div><h1>${t('ov.title')}</h1><p class="lede" id="ov-status">&nbsp;</p></div>
      ${canAdminOrg() ? html`<div class="actions"><a class="btn primary" href="#/sites/new">${ic('plus')}${t('nav.add')}</a></div>` : ''}
    </div>
    <div class="grid grid-2-1">
      <section class="frame" aria-labelledby="urgent-h">
        <div class="frame-head"><div><h2 id="urgent-h">${t('ov.urgent')}</h2><div class="sub">${t('ov.urgent.sub')}</div></div>
          <div class="actions"><a class="btn ghost sm" href="#/findings">${t('ov.viewAll')}${ic('arrowRight')}</a></div></div>
        <div id="urgent">${skeletonRows(4)}</div>
      </section>
      <section class="frame" id="daily" aria-label="${t('daily.title')}">${skeletonRows(3)}</section>
    </div>
    <section class="frame" aria-labelledby="ledger-h">
      <div class="frame-head"><h2 id="ledger-h">${t('ov.ledger')}</h2><div class="actions">${sevLegend()}</div></div>
      <div id="ledger">${skeletonRows(3)}</div>
    </section>`);

  let timer = null;
  ctx.onCleanup(() => clearTimeout(timer));

  const load = async () => {
    let data;
    try { data = await loadSiteRows(); }
    catch (err) {
      if (!ctx.alive()) return;
      mount($('#ledger', el), errorBlock(errorText(err), 'ov-retry'));
      $('#ov-retry', el)?.addEventListener('click', load);
      return;
    }
    if (!ctx.alive()) return;
    const { rows, open, scans } = data;
    const urgent = open.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH')
      .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'CRITICAL' ? -1 : 1));
    const names = Object.fromEntries(rows.map((r) => [r.asset.id, r.asset.name]));

    // One status sentence, honest about missing scans.
    const parts = [];
    if (!rows.length) parts.push(t('ov.status.none'));
    else {
      parts.push(t('ov.status.sites', { n: rows.length }));
      if (!scans.length) parts.push(t('ov.status.noscan'));
      else parts.push(urgent.length ? t('ov.status.urgent', { n: urgent.length }) : t('ov.status.calm'));
    }
    $('#ov-status', el).textContent = parts.join(' · ');

    const u = $('#urgent', el);
    if (urgent.length) {
      mount(u, html`<ul class="list">${urgent.slice(0, 5).map((f) => html`
        <li class="clickable" data-finding="${f.id}" tabindex="0" role="button">
          ${sevChip(f.severity)}
          <span class="grow"><span class="line1" style="display:block">${f.title}</span><span class="line2" style="display:block">${names[f.asset_id] || ''} · ${f.target_location}</span></span>
          <span class="faint when" style="font-size:12.5px;white-space:nowrap">${ago(f.last_seen_at)}</span>
        </li>`)}</ul>`);
      $$('[data-finding]', u).forEach((li) => {
        const openIt = () => openFinding(li.dataset.finding, { assetName: names[urgent.find((x) => x.id === li.dataset.finding)?.asset_id], onChange: () => { ctx.refreshCounts(); load(); } });
        li.addEventListener('click', openIt);
        li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openIt(); } });
      });
    } else if (!scans.length) {
      mount(u, html`<div class="empty">${ic('clock')}<h3>${t('ov.urgent.noscan.t')}</h3><p>${t('ov.urgent.noscan.p')}</p></div>`);
    } else {
      mount(u, html`<div class="empty">${ic('checkCircle')}<h3>${t('ov.urgent.none.t')}</h3><p>${t('ov.urgent.none.p')}</p></div>`);
    }

    const ledger = $('#ledger', el);
    if (!rows.length) mount(ledger, emptySites());
    else { mount(ledger, siteLedger(rows)); bindLedger(ledger, ctx, load); }

    // Keep the sheet current while any scan is running.
    clearTimeout(timer);
    if (rows.some((r) => r.scan && RUNNING_SCAN.has(r.scan.status))) timer = setTimeout(load, 5000);
  };

  ctx.onScanned = load;
  dailyControl($('#daily', el), ctx).catch((err) => { if (ctx.alive()) mount($('#daily', el), errorBlock(errorText(err))); });
  await load();
}
