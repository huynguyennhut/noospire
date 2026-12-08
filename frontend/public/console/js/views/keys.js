import { api, errorText } from '../api.js';
import { t, relTime, dateShort } from '../i18n.js';
import { html, ic, mount, $, $$, toast, busy, skeletonRows, errorBlock, armConfirm, copyText } from '../ui.js';
import { state, canAdminOrg } from '../app.js';

export default async function keys(ctx) {
  ctx.setTitle(t('k.title'));
  const { el } = ctx;
  const org = state.org;
  if (!org) { mount(el, html`<div class="frame">${errorBlock(t('noorg.lede'))}</div>`); return; }
  const admin = canAdminOrg();
  const sample = `curl -H "Authorization: Bearer nsk_…" ${location.origin}/api/v1/assets`;

  mount(el, html`
    <div class="page-head"><div><h1>${t('k.title')}</h1><p class="lede">${t('k.lede')}</p></div></div>
    <div id="k-once"></div>
    <div class="grid grid-2-1">
      <section class="frame">
        <div class="frame-head"><h2>${t('k.list')}</h2></div>
        <div id="k-list">${skeletonRows(3)}</div>
      </section>
      <div class="stack" style="gap:20px;min-width:0">
        ${admin ? html`<form class="frame" id="k-form" novalidate>
          <div class="frame-head"><h2>${t('k.new')}</h2></div>
          <div class="frame-body stack">
            <label class="field"><span>${t('k.name')}</span><input class="input" id="k-name" placeholder="${t('k.namePh')}" maxlength="128" required></label>
            <div><button class="btn primary" type="submit">${ic('key')}${t('k.create')}</button></div>
          </div>
        </form>` : ''}
        <section class="frame">
          <div class="frame-head"><h2>${t('k.usage')}</h2></div>
          <div class="frame-body stack"><p class="muted" style="font-size:13px">${t('k.usage.p')}</p><pre class="block">${sample}</pre></div>
        </section>
      </div>
    </div>`);

  const load = async () => {
    const box = $('#k-list', el);
    try {
      const list = await api(`/orgs/${org.id}/api-keys`) || [];
      if (!ctx.alive()) return;
      if (!list.length) { mount(box, html`<div class="empty">${ic('key')}<p>${t('k.empty')}</p></div>`); return; }
      mount(box, html`<div class="table-wrap"><table class="ledger">
        <thead><tr><th scope="col">${t('col.key')}</th><th scope="col" class="hide-sm">${t('col.lastUsed')}</th><th scope="col">${t('col.status')}</th><th scope="col"><span class="sr-only">${t('col.actions')}</span></th></tr></thead>
        <tbody>${list.map((k) => html`<tr>
          <td><span class="title">${k.name}</span><span class="sub">nsk_${k.prefix}_… · ${dateShort(k.created_at)}</span></td>
          <td class="hide-sm faint nowrap">${k.last_used_at ? relTime(k.last_used_at) : t('k.never')}</td>
          <td>${k.is_active ? html`<span class="pill ok">${t('k.active')}</span>` : html`<span class="pill">${t('k.inactive')}</span>`}</td>
          <td class="t-right">${admin && k.is_active ? html`<button class="btn sm ghost" data-revoke="${k.id}" data-name="${k.name}">${t('k.revoke')}</button>` : ''}</td>
        </tr>`)}</tbody></table></div>`);
      $$('[data-revoke]', box).forEach((b) => armConfirm(b, t('k.revokeConfirm'), async () => {
        try { await api(`/orgs/${org.id}/api-keys/${b.dataset.revoke}`, { method: 'DELETE' }); toast(t('k.revoked', { name: b.dataset.name })); load(); }
        catch (err) { toast(errorText(err), 'bad'); }
      }));
    } catch (err) { if (ctx.alive()) mount(box, errorBlock(errorText(err))); }
  };

  const form = $('#k-form', el);
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('#k-name', el);
    if (!name.value.trim()) { name.setAttribute('aria-invalid', 'true'); name.focus(); toast(t('err.required'), 'bad'); return; }
    name.removeAttribute('aria-invalid');
    busy($('button[type=submit]', form), async () => {
      try {
        const k = await api(`/orgs/${org.id}/api-keys`, { method: 'POST', body: { name: name.value.trim() } });
        name.value = '';
        const once = $('#k-once', el);
        mount(once, html`<section class="frame" style="margin-bottom:20px;border-color:var(--line-strong)">
          <div class="frame-body stack">
            <div class="notice warn">${ic('alert')}<div><strong>${t('k.once.t')}</strong> ${t('k.once.p')}</div></div>
            <div class="copy"><code id="k-secret">${k.api_key}</code><button class="btn sm" id="k-copy">${ic('copy')}${t('k.copy')}</button></div>
            <div><button class="btn sm ghost" id="k-dismiss">${t('k.dismiss')}</button></div>
          </div></section>`);
        $('#k-copy', once).addEventListener('click', async () => { if (await copyText(k.api_key)) toast(t('k.copied')); });
        $('#k-dismiss', once).addEventListener('click', () => mount(once, ''));
        $('#k-copy', once).focus();
        load();
      } catch (err) { toast(errorText(err), 'bad'); }
    });
  });
  await load();
}
