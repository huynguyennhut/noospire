import { api, errorText } from '../api.js';
import { t } from '../i18n.js';
import { html, ic, mount, $, $$, sevChip, findingPill, skeletonRows, errorBlock, ago, pathOf, SEVS } from '../ui.js';
import { openFinding } from './common.js';

export default async function findings(ctx) {
  ctx.setTitle(t('f.title'));
  const { el } = ctx;
  const q = { group: ctx.query.status === 'closed' ? 'closed' : 'open', severity: ctx.query.sev || '', asset: ctx.query.asset || '', search: ctx.query.q || '', page: 1 };
  let assets = [];
  try { assets = (await api('/assets', { query: { size: 200 } }))?.items || []; } catch (_) { assets = []; }
  if (!ctx.alive()) return;
  const names = Object.fromEntries(assets.map((a) => [a.id, a.name]));

  mount(el, html`
    <div class="page-head"><div><h1>${t('f.title')}</h1><p class="lede">${t('f.lede')}</p></div></div>
    <section class="frame">
      <div class="frame-head" style="flex-wrap:wrap">
        <div class="seg" role="group" aria-label="${t('col.status')}">
          <button type="button" data-group="open" aria-pressed="${q.group === 'open'}">${t('f.open')}</button>
          <button type="button" data-group="closed" aria-pressed="${q.group === 'closed'}">${t('f.closed')}</button>
        </div>
        <div class="actions" style="flex-wrap:wrap">
          <label class="sr-only" for="f-sev">${t('col.severity')}</label>
          <select class="input" id="f-sev" style="width:auto;height:32px">
            <option value="">${t('f.allSev')}</option>${SEVS.map((s) => html`<option value="${s}"${q.severity === s ? html` selected` : ''}>${t('sev.' + s)}</option>`)}
          </select>
          <label class="sr-only" for="f-site">${t('col.site')}</label>
          <select class="input" id="f-site" style="width:auto;max-width:220px;height:32px">
            <option value="">${t('f.allSites')}</option>${assets.map((a) => html`<option value="${a.id}"${q.asset === a.id ? html` selected` : ''}>${a.name}</option>`)}
          </select>
          <label class="sr-only" for="f-q">${t('f.search')}</label>
          <input class="input" id="f-q" type="search" placeholder="${t('f.search')}" value="${q.search}" style="width:220px;height:32px">
        </div>
      </div>
      <div id="f-table">${skeletonRows(6)}</div>
    </section>`);

  const syncHash = () => {
    const params = new URLSearchParams();
    if (q.group === 'closed') params.set('status', 'closed');
    if (q.severity) params.set('sev', q.severity);
    if (q.asset) params.set('asset', q.asset);
    if (q.search) params.set('q', q.search);
    const s = params.toString();
    history.replaceState(null, '', '#/findings' + (s ? '?' + s : ''));
  };

  const load = async () => {
    const box = $('#f-table', el);
    try {
      const r = await api('/findings', { query: { status_group: q.group, severity: q.severity, asset_id: q.asset, search: q.search, page: q.page, size: 25 } });
      if (!ctx.alive()) return;
      const items = r?.items || [];
      if (!items.length) {
        const filtered = q.severity || q.asset || q.search;
        mount(box, html`<div class="empty">${ic(filtered ? 'search' : 'checkCircle')}<h3>${filtered ? t('f.empty.filtered') : q.group === 'open' ? t('f.empty.t') : t('f.closedEmpty')}</h3>${!filtered && q.group === 'open' ? html`<p>${t('f.empty.p')}</p>` : ''}</div>`);
        return;
      }
      mount(box, html`
        <div class="table-wrap"><table class="ledger">
          <thead><tr><th scope="col">${t('col.severity')}</th><th scope="col">${t('col.issue')}</th><th scope="col" class="hide-sm">${t('col.site')}</th>
            <th scope="col">${t('col.status')}</th><th scope="col" class="hide-sm">${t('col.seen')}</th></tr></thead>
          <tbody>${items.map((f) => html`
            <tr class="clickable" data-id="${f.id}" tabindex="0">
              <td>${sevChip(f.severity)}</td>
              <td style="min-width:0"><span class="title">${f.title}</span><span class="sub">${pathOf(f.target_location)}</span></td>
              <td class="hide-sm">${names[f.asset_id] || ''}</td>
              <td>${findingPill(f.status)}</td>
              <td class="hide-sm nowrap faint">${ago(f.last_seen_at)}</td>
            </tr>`)}</tbody>
        </table></div>
        <div class="row" style="padding:12px 18px;border-top:1px solid var(--line)">
          <span class="faint num" style="font-size:12.5px">${t('f.total', { n: r.total })} · ${t('f.page', { p: r.page, n: Math.max(1, r.pages) })}</span>
          <span class="spacer"></span>
          <button class="btn sm" id="f-prev"${r.page <= 1 ? html` disabled` : ''} aria-label="${t('f.prev')}">${ic('chevronLeft')}</button>
          <button class="btn sm" id="f-next"${r.page >= r.pages ? html` disabled` : ''} aria-label="${t('f.next')}">${ic('chevronRight')}</button>
        </div>`);
      $$('tr[data-id]', box).forEach((tr) => {
        const open = () => openFinding(tr.dataset.id, { assetName: names[items.find((x) => x.id === tr.dataset.id)?.asset_id], onChange: () => { ctx.refreshCounts(); load(); } });
        tr.addEventListener('click', open);
        tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
      });
      $('#f-prev', box)?.addEventListener('click', () => { q.page -= 1; load(); });
      $('#f-next', box)?.addEventListener('click', () => { q.page += 1; load(); });
    } catch (err) {
      if (!ctx.alive()) return;
      mount(box, errorBlock(errorText(err), 'f-retry'));
      $('#f-retry', el)?.addEventListener('click', load);
    }
  };

  $$('[data-group]', el).forEach((b) => b.addEventListener('click', () => {
    q.group = b.dataset.group; q.page = 1;
    $$('[data-group]', el).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    syncHash(); load();
  }));
  $('#f-sev', el).addEventListener('change', (e) => { q.severity = e.target.value; q.page = 1; syncHash(); load(); });
  $('#f-site', el).addEventListener('change', (e) => { q.asset = e.target.value; q.page = 1; syncHash(); load(); });
  let deb = null;
  $('#f-q', el).addEventListener('input', (e) => {
    clearTimeout(deb);
    deb = setTimeout(() => { q.search = e.target.value.trim(); q.page = 1; syncHash(); load(); }, 300);
  });
  ctx.onCleanup(() => clearTimeout(deb));
  await load();
}
