import { t } from '../i18n.js';
import { html, ic, mount, $, toast, busy } from '../ui.js';
import { state, reloadOrg } from '../app.js';

export default async function pending(ctx) {
  const org = state.org;
  const status = org?.status || 'NONE';
  const titleKey = { PENDING_APPROVAL: 'pending.title', REJECTED: 'rejected.title', SUSPENDED: 'suspended.title' }[status] || 'noorg.title';
  ctx.setTitle(t(titleKey));
  const steps = status === 'PENDING_APPROVAL' ? html`
    <ol class="steps" style="margin-top:8px">
      <li class="done"><span class="tick"></span><div><h3>${t('pending.s1')}</h3><p>${t('pending.s1p')}</p></div></li>
      <li class="now"><div><h3>${t('pending.s2')}</h3><p>${t('pending.s2p')}</p></div></li>
      <li><div><h3>${t('pending.s3')}</h3><p>${t('pending.s3p')}</p></div></li>
    </ol>` : '';
  const lede = status === 'PENDING_APPROVAL' ? t('pending.lede', { org: org.name })
    : status === 'REJECTED' ? t('rejected.lede') : status === 'SUSPENDED' ? t('suspended.lede') : t('noorg.lede');
  mount(ctx.el, html`
    <div style="max-width:640px">
      <div class="page-head"><div><h1>${t(titleKey)}</h1><p class="lede">${lede}</p></div></div>
      <section class="frame"><div class="frame-body stack">
        ${steps}
        ${org ? html`<div class="row"><button class="btn" id="recheck">${ic('refresh')}${t('pending.refresh')}</button></div>` : ''}
      </div></section>
    </div>`);
  $('#recheck', ctx.el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    await reloadOrg();
    if (state.org?.status === 'ACTIVE') { await ctx.refreshCounts(); ctx.go('#/'); return; }
    toast(t('pending.still'));
  }));
}
