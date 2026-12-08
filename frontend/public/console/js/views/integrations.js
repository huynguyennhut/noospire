import { api, errorText } from '../api.js';
import { t } from '../i18n.js';
import { html, ic, mount, $, $$, toast, busy, skeletonRows, errorBlock, armConfirm } from '../ui.js';
import { state, canAdminOrg } from '../app.js';
import { dailyControl } from './common.js';

const TYPES = ['TELEGRAM', 'EMAIL', 'WEBHOOK'];
const TYPE_ICON = { TELEGRAM: 'send', EMAIL: 'mail', WEBHOOK: 'webhook' };

export default async function integrations(ctx) {
  ctx.setTitle(t('i.title'));
  const { el } = ctx;
  const org = state.org;
  if (!org) { mount(el, html`<div class="frame">${errorBlock(t('noorg.lede'))}</div>`); return; }
  const admin = canAdminOrg();

  mount(el, html`
    <div class="page-head"><div><h1>${t('i.title')}</h1><p class="lede">${t('i.lede')}</p></div></div>
    <div class="grid grid-2-1">
      <section class="frame">
        <div class="frame-head"><div><h2>${t('n.title')}</h2><div class="sub">${t('n.sub')}</div></div></div>
        <div id="channels">${skeletonRows(2)}</div>
        ${admin ? html`<form id="n-form" class="frame-body stack" style="border-top:1px solid var(--line)" novalidate>
          <div class="form-grid">
            <label class="field"><span>${t('n.type')}</span><select class="input" id="n-type">${TYPES.map((x) => html`<option value="${x}">${t('n.' + x)}</option>`)}</select></label>
            <label class="field"><span>${t('n.name')}</span><input class="input" id="n-name" maxlength="128"></label>
            <label class="field wide"><span id="n-target-label">${t('n.target.TELEGRAM')}</span><input class="input" id="n-target" required maxlength="512" aria-labelledby="n-target-label" aria-describedby="n-help"><span class="help" id="n-help">${t('n.help.TELEGRAM')}</span></label>
          </div>
          <div><button class="btn primary" type="submit">${ic('plus')}${t('n.add')}</button></div>
        </form>` : ''}
      </section>
      <div class="stack" style="gap:20px;min-width:0">
        <section class="frame" id="daily">${skeletonRows(3)}</section>
        <section class="frame" id="aik">${skeletonRows(2)}</section>
      </div>
    </div>`);

  let channels = [];
  const loadChannels = async () => {
    const box = $('#channels', el);
    try {
      channels = await api(`/orgs/${org.id}/notifications`) || [];
      if (!ctx.alive()) return;
      if (!channels.length) { mount(box, html`<div class="empty">${ic('send')}<p>${t('n.empty')}</p></div>`); return; }
      mount(box, html`<ul class="list">${channels.map((c) => html`<li>
        ${ic(TYPE_ICON[c.channel_type] || 'plug')}
        <span class="grow"><span class="line1" style="display:block">${c.name || t('n.' + c.channel_type)}</span>
          <span class="line2 mono" style="display:block">${c.target}</span></span>
        <span class="faint hide-sm" style="font-size:12px">${t('n.events', { e: c.events === '*' ? t('n.events.all') : c.events })}</span>
        ${admin ? html`<button class="btn sm" data-test="${c.id}">${t('n.test')}</button><button class="btn sm ghost" data-del="${c.id}">${ic('trash')}${t('n.remove')}</button>` : ''}
      </li>`)}</ul>`);
      $$('[data-test]', box).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        try {
          const r = await api(`/orgs/${org.id}/notifications/${b.dataset.test}/test`, { method: 'POST' });
          const ok = !!(r && r.result && r.result.ok);
          toast(ok ? t('n.tested') : `${t('n.testFail')} ${r?.result?.error || ''}`, ok ? 'ok' : 'bad');
        } catch (err) { toast(errorText(err), 'bad'); }
      })));
      $$('[data-del]', box).forEach((b) => armConfirm(b, t('n.removeConfirm'), async () => {
        try { await api(`/orgs/${org.id}/notifications/${b.dataset.del}`, { method: 'DELETE' }); toast(t('n.removed')); loadChannels(); }
        catch (err) { toast(errorText(err), 'bad'); }
      }));
    } catch (err) { if (ctx.alive()) mount(box, errorBlock(errorText(err))); }
  };

  const form = $('#n-form', el);
  if (form) {
    const type = $('#n-type', el);
    type.addEventListener('change', () => {
      $('#n-target-label', el).textContent = t('n.target.' + type.value);
      $('#n-help', el).textContent = t('n.help.' + type.value);
      $('#n-target', el).type = type.value === 'EMAIL' ? 'email' : type.value === 'WEBHOOK' ? 'url' : 'text';
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const target = $('#n-target', el);
      if (!target.value.trim()) { target.setAttribute('aria-invalid', 'true'); target.focus(); toast(t('err.required'), 'bad'); return; }
      target.removeAttribute('aria-invalid');
      busy($('button[type=submit]', form), async () => {
        try {
          await api(`/orgs/${org.id}/notifications`, { method: 'POST', body: { channel_type: type.value, target: target.value.trim(), name: $('#n-name', el).value.trim(), events: '*' } });
          toast(t('n.added'));
          target.value = ''; $('#n-name', el).value = '';
          await loadChannels();
          dailyControl($('#daily', el), ctx, { channels }).catch(() => {});
        } catch (err) { toast(errorText(err), 'bad'); }
      });
    });
  }

  const renderAiKey = async () => {
    const box = $('#aik', el);
    try {
      const s = await api(`/orgs/${org.id}/ai-key`);
      if (!ctx.alive()) return;
      const tone = s.effective_source === 'none' ? 'warn' : 'ok';
      mount(box, html`
        <div class="frame-head"><div><h2>${t('aik.title')}</h2><div class="sub">${t('aik.sub')}</div></div></div>
        <div class="frame-body stack">
          <div class="notice ${tone}">${ic(tone === 'ok' ? 'checkCircle' : 'info')}<div>${t('aik.' + s.effective_source)} <span class="faint">${t('aik.model')}: <span class="mono">${s.model}</span></span></div></div>
          ${admin ? html`<form id="aik-form" class="stack" novalidate>
            <label class="field"><span>${t('aik.key')}</span><input class="input mono" id="aik-key" type="password" autocomplete="off" spellcheck="false" minlength="8"><span class="help">${t('aik.help')}</span></label>
            <div class="row"><button class="btn primary sm" type="submit">${t('aik.save')}</button>
              ${s.configured ? html`<button class="btn ghost sm danger" type="button" id="aik-del">${t('aik.remove')}</button>` : ''}</div>
          </form>` : ''}
        </div>`);
      const f = $('#aik-form', box);
      f?.addEventListener('submit', (e) => {
        e.preventDefault();
        const key = $('#aik-key', box);
        if (key.value.trim().length < 8) { key.setAttribute('aria-invalid', 'true'); key.focus(); return; }
        busy($('button[type=submit]', f), async () => {
          try { await api(`/orgs/${org.id}/ai-key`, { method: 'PUT', body: { api_key: key.value.trim() } }); key.value = ''; toast(t('aik.saved')); renderAiKey(); }
          catch (err) { toast(errorText(err), 'bad'); }
        });
      });
      const del = $('#aik-del', box);
      if (del) armConfirm(del, t('n.removeConfirm'), async () => {
        try { await api(`/orgs/${org.id}/ai-key`, { method: 'DELETE' }); toast(t('aik.removed')); renderAiKey(); }
        catch (err) { toast(errorText(err), 'bad'); }
      });
    } catch (err) { if (ctx.alive()) mount(box, errorBlock(errorText(err))); }
  };

  await loadChannels();
  await Promise.all([
    dailyControl($('#daily', el), ctx, { channels }).catch((err) => { if (ctx.alive()) mount($('#daily', el), errorBlock(errorText(err))); }),
    renderAiKey(),
  ]);
}
