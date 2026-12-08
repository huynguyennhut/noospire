import { api, errorText } from '../api.js';
import { t, dateTime, relTime } from '../i18n.js';
import { html, ic, mount, $, $$, toast, busy, orgPill, scanPill, skeletonRows, errorBlock, openDrawer } from '../ui.js';

const STATUSES = ['', 'ACTIVE', 'SUSPENDED', 'REJECTED'];
const PROFILE_FIELDS = [['website', 'a.p.website'], ['company_size', 'a.p.size'], ['contact_name', 'a.p.contact'], ['contact_phone', 'a.p.phone'], ['use_case', 'a.p.usecase']];

function profileList(p = {}) {
  const rows = PROFILE_FIELDS.filter(([k]) => p[k]);
  if (!rows.length) return html`<p class="faint" style="font-size:13px">${t('a.p.none')}</p>`;
  return html`<dl class="kv" style="font-size:13px">${rows.map(([k, label]) => html`<dt>${t(label)}</dt><dd>${k === 'website' && /^https?:\/\//.test(p[k])
    ? html`<a href="${p[k]}" target="_blank" rel="noopener noreferrer" class="mono">${p[k]}</a>` : p[k]}</dd>`)}</dl>`;
}

export default async function admin(ctx) {
  ctx.setTitle(t('a.title'));
  const { el } = ctx;
  let filter = '';
  mount(el, html`
    <div class="page-head"><div><h1>${t('a.title')}</h1><p class="lede">${t('a.lede')}</p></div></div>
    <dl class="strip" id="a-stats">${skeletonRows(1)}</dl>
    <section class="frame" style="margin-top:20px">
      <div class="frame-head"><div><h2>${t('a.queue')}</h2><div class="sub">${t('a.queue.sub')}</div></div></div>
      <div id="a-queue">${skeletonRows(2)}</div>
    </section>
    <section class="frame">
      <div class="frame-head" style="flex-wrap:wrap"><h2>${t('a.orgs')}</h2>
        <div class="actions"><div class="seg" role="group" aria-label="${t('col.status')}">${STATUSES.map((s) => html`<button type="button" data-f="${s}" aria-pressed="${s === filter}">${s ? t('org.' + s) : t('a.all')}</button>`)}</div></div></div>
      <div id="a-orgs">${skeletonRows(4)}</div>
    </section>`);

  const loadStats = async () => {
    try {
      const o = await api('/admin/overview');
      if (!ctx.alive()) return;
      const s = o.organizations_by_status || {};
      const tt = o.totals || {};
      mount($('#a-stats', el), html`
        <div><dt>${t('a.stat.pending')}</dt><dd class="num" style="${o.pending_approval ? 'color:var(--med)' : ''}">${o.pending_approval}</dd></div>
        <div><dt>${t('a.stat.active')}</dt><dd class="num">${s.ACTIVE || 0}<small>/ ${tt.organizations || 0}</small></dd></div>
        <div><dt>${t('a.stat.sites')}</dt><dd class="num">${tt.assets || 0}</dd></div>
        <div><dt>${t('a.stat.scans')}</dt><dd class="num">${tt.scans || 0}</dd></div>
        <div><dt>${t('a.stat.findings')}</dt><dd class="num">${tt.findings || 0}</dd></div>
        <div><dt>${t('a.stat.users')}</dt><dd class="num">${tt.users || 0}</dd></div>`);
    } catch (err) { if (ctx.alive()) mount($('#a-stats', el), html`<div>${errorText(err)}</div>`); }
  };

  const act = async (btn, org, action, note) => busy(btn, async () => {
    try {
      await api(`/admin/orgs/${org.id}/${action}`, { method: 'POST', body: { note: note || null } });
      toast(t('a.done.' + action, { org: org.name }));
      await Promise.all([loadQueue(), loadOrgs(), loadStats(), ctx.refreshCounts()]);
    } catch (err) { toast(errorText(err), 'bad'); }
  });

  const loadQueue = async () => {
    const box = $('#a-queue', el);
    try {
      const list = await api('/admin/orgs', { query: { status: 'PENDING_APPROVAL' } }) || [];
      if (!ctx.alive()) return;
      if (!list.length) { mount(box, html`<div class="empty">${ic('checkCircle')}<p>${t('a.queue.empty')}</p></div>`); return; }
      mount(box, html`${list.map((o) => html`
        <article class="engine" data-org="${o.id}" style="grid-template-columns:minmax(0,1fr) minmax(240px,320px)">
          <div style="min-width:0" class="stack">
            <div><h3>${o.name}<span class="faint mono" style="font-weight:400;font-size:12px">${o.slug}</span></h3>
              <p class="faint" style="font-size:12.5px;margin-top:2px">${t('a.submitted', { when: relTime(o.created_at) })} · ${t('col.members')}: <span class="num">${o.members}</span></p></div>
            ${profileList(o.profile)}
          </div>
          <form class="stack" style="gap:10px" data-review="${o.id}" novalidate>
            <label class="field"><span>${t('a.note')}</span><textarea class="input" rows="2" maxlength="1000"></textarea></label>
            <div class="row"><button class="btn primary sm" type="submit" data-action="approve">${ic('check')}${t('a.approve')}</button>
              <button class="btn sm" type="button" data-action="reject">${t('a.reject')}</button></div>
          </form>
        </article>`)}`);
      $$('form[data-review]', box).forEach((f) => {
        const org = list.find((o) => o.id === f.dataset.review);
        const note = () => $('textarea', f).value.trim();
        f.addEventListener('submit', (e) => { e.preventDefault(); act($('[data-action=approve]', f), org, 'approve', note()); });
        const rej = $('[data-action=reject]', f);
        let armed = false;
        rej.addEventListener('click', () => {
          if (!armed) { armed = true; rej.classList.add('danger'); rej.textContent = t('a.confirmReject'); $('textarea', f).focus(); return; }
          act(rej, org, 'reject', note());
        });
      });
    } catch (err) { if (ctx.alive()) mount(box, errorBlock(errorText(err))); }
  };

  const openActivity = async (org) => {
    const drawer = openDrawer({ title: org.name, label: t('a.activity') });
    const body = $('.drawer-body', drawer);
    $('.drawer-head h2', drawer).insertAdjacentHTML('beforebegin', String(html`<div class="row" style="margin-bottom:8px">${orgPill(org.status)}<span class="faint mono" style="font-size:12px">${org.slug}</span></div>`));
    mount(body, skeletonRows(4));
    try {
      const a = await api(`/admin/orgs/${org.id}/activity`, { query: { limit: 20 } });
      if (!drawer.isConnected) return;
      mount(body, html`
        <section><div class="section-title">${t('a.review')}</div>
          ${org.reviewed_by ? html`<p style="font-size:13.5px">${org.reviewed_by} · ${dateTime(org.reviewed_at)}${org.review_note ? html`<br><span class="muted">${org.review_note}</span>` : ''}</p>` : html`<p class="faint" style="font-size:13px">${t('a.noReview')}</p>`}</section>
        <section><div class="section-title">${t('auth.companySection')}</div>${profileList(org.profile)}</section>
        <section><div class="section-title">${t('a.members')}</div>
          <ul class="list frame">${(a.members || []).map((m) => html`<li><span class="grow"><span class="line1" style="display:block">${m.username}</span><span class="line2" style="display:block">${m.email || ''}</span></span><span class="tag">${t('role.' + (m.role || 'VIEWER'))}</span></li>`)}</ul></section>
        <section><div class="section-title">${t('a.recent')}</div>
          ${(a.recent_scans || []).length ? html`<ul class="list frame">${a.recent_scans.map((s) => html`<li>${scanPill(s.status)}<span class="grow"><span class="line1 mono" style="display:block;font-size:12.5px">${s.target_locator || ''}</span><span class="line2" style="display:block">${s.engine} · ${dateTime(s.created_at)}</span></span></li>`)}</ul>`
            : html`<p class="faint" style="font-size:13px">${t('a.noScans')}</p>`}</section>`);
    } catch (err) { if (drawer.isConnected) mount(body, html`<div class="notice bad">${ic('alert')}<div>${errorText(err)}</div></div>`); }
  };

  const loadOrgs = async () => {
    const box = $('#a-orgs', el);
    try {
      const list = (await api('/admin/orgs', { query: { status: filter } }) || []).filter((o) => filter || o.status !== 'PENDING_APPROVAL');
      if (!ctx.alive()) return;
      if (!list.length) { mount(box, html`<div class="empty"><p>${t('f.empty.filtered')}</p></div>`); return; }
      mount(box, html`<div class="table-wrap"><table class="ledger">
        <thead><tr><th scope="col">${t('col.org')}</th><th scope="col">${t('col.status')}</th><th scope="col" class="t-right hide-sm">${t('col.members')}</th>
          <th scope="col" class="t-right hide-sm">${t('col.sites')}</th><th scope="col" class="hide-sm">${t('col.reviewed')}</th><th scope="col"><span class="sr-only">${t('col.actions')}</span></th></tr></thead>
        <tbody>${list.map((o) => html`<tr class="clickable" data-org="${o.id}">
          <td><span class="title">${o.name}</span><span class="sub">${o.slug}</span></td>
          <td>${orgPill(o.status)}</td>
          <td class="t-right num hide-sm">${o.members}</td>
          <td class="t-right num hide-sm">${o.assets}</td>
          <td class="hide-sm faint nowrap">${o.reviewed_by ? html`${o.reviewed_by} · ${relTime(o.reviewed_at)}` : t('common.none')}</td>
          <td class="t-right nowrap">${o.status === 'ACTIVE' ? html`<button class="btn sm ghost" data-act="suspend">${t('a.suspend')}</button>`
            : o.status === 'SUSPENDED' || o.status === 'REJECTED' ? html`<button class="btn sm" data-act="reactivate">${t('a.reactivate')}</button>` : ''}</td>
        </tr>`)}</tbody></table></div>`);
      $$('tr[data-org]', box).forEach((tr) => {
        const org = list.find((o) => o.id === tr.dataset.org);
        tr.addEventListener('click', (e) => { if (!e.target.closest('button')) openActivity(org); });
        const b = $('[data-act]', tr);
        if (!b) return;
        let armed = false;
        b.addEventListener('click', () => {
          if (b.dataset.act === 'suspend' && !armed) { armed = true; b.classList.add('danger'); b.textContent = t('a.confirmSuspend'); return; }
          act(b, org, b.dataset.act, null);
        });
      });
    } catch (err) { if (ctx.alive()) mount(box, errorBlock(errorText(err))); }
  };

  $$('[data-f]', el).forEach((b) => b.addEventListener('click', () => {
    filter = b.dataset.f;
    $$('[data-f]', el).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    loadOrgs();
  }));
  await Promise.all([loadStats(), loadQueue(), loadOrgs()]);
}
