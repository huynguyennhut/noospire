import { api, errorText } from '../api.js';
import { t, dateTime, relTime } from '../i18n.js';
import {
  html, ic, mount, $, $$, toast, busy, sevCells, sevChip, scanPill, ownershipPill, skeletonRows, errorBlock,
  ago, copyText, hostOf, pathOf, RUNNING_SCAN, armConfirm,
} from '../ui.js';
import { fetchAll, openFinding, runScan } from './common.js';
import { canAdminOrg } from '../app.js';

const SCAN_ENGINES = new Set(['nuclei', 'zap', 'trivy']);
const tOr = (k, fb) => { const v = t(k); return v === k ? fb : v; };
export const engName = (e) => tOr('engn.' + e.id, e.name);
const engDesc = (e) => tOr('engd.' + e.id, e.description);

export default async function site(ctx) {
  const id = ctx.params[0];
  const { el } = ctx;
  mount(el, html`<div class="frame">${skeletonRows(5)}</div>`);
  let asset;
  try { asset = await api(`/assets/${id}`); }
  catch (err) {
    ctx.setTitle(t('nav.sites'), [{ href: '#/sites', label: t('nav.sites') }]);
    mount(el, html`<div class="frame">${errorBlock(errorText(err))}</div>`);
    return;
  }
  if (!ctx.alive()) return;
  ctx.setTitle(asset.name, [{ href: '#/sites', label: t('nav.sites') }]);
  const admin = canAdminOrg();
  const verified = asset.verification_status === 'VERIFIED';
  const monitored = asset.assessment_policy?.onboarding?.endpoints || [];

  mount(el, html`
    <div class="page-head">
      <div style="min-width:0">
        <div class="row" style="margin-bottom:8px">${ownershipPill(asset)}</div>
        <h1>${asset.name}</h1>
        <p class="lede"><a class="mono" href="${asset.target_locator}" target="_blank" rel="noopener noreferrer">${asset.target_locator}</a></p>
      </div>
      <div class="actions">
        <button class="btn" id="mk-report">${ic('report')}${t('site.report')}</button>
        <button class="btn primary" id="scan-now">${ic('play')}${t('scan.now')}</button>
      </div>
    </div>
    ${ctx.query.new ? html`<div class="notice ok" id="first-scan" style="margin-bottom:20px;align-items:center">${ic('check')}
      <div style="flex:1"><strong>${t('site.added')}</strong> ${t('site.added.p')}</div>
      <button class="btn primary sm" id="first-scan-go">${ic('play')}${t('site.firstScan')}</button></div>` : ''}
    <div class="grid grid-2-1">
      <div class="stack" style="gap:20px;min-width:0">
        <section class="frame">
          <div class="frame-head"><h2>${t('site.status')}</h2><div class="actions" id="status-note"></div></div>
          <div class="frame-body" id="sev">${skeletonRows(1)}</div>
        </section>
        <section class="frame">
          <div class="frame-head"><h2>${t('site.findings')}</h2>
            <div class="actions"><a class="btn ghost sm" href="#/findings?asset=${id}">${t('ov.viewAll')}${ic('arrowRight')}</a></div></div>
          <div id="findings">${skeletonRows(3)}</div>
        </section>
        <section class="frame">
          <div class="frame-head"><div><h2>${t('site.engines')}</h2><div class="sub">${t('site.engines.sub')}</div></div></div>
          <div id="engines">${skeletonRows(4)}</div>
        </section>
      </div>
      <div class="stack" style="gap:20px;min-width:0">
        <section class="frame">
          <div class="frame-head"><h2>${t('site.scans')}</h2></div>
          <div id="scans">${skeletonRows(3)}</div>
        </section>
        <section class="frame" id="ai">${skeletonRows(2)}</section>
        ${verified ? '' : html`<section class="frame" id="verify"></section>`}
        ${monitored.length ? html`<section class="frame">
          <div class="frame-head"><div><h2>${t('site.monitored')}</h2><div class="sub">${t('site.monitored.p', { n: monitored.length })}</div></div></div>
          <ul class="list">${monitored.slice(0, 12).map((e) => html`<li><span class="grow"><span class="line1 mono" style="font-size:12.5px">${pathOf(e.url || e)}</span></span>${e.type ? html`<span class="tag">${e.type}</span>` : ''}</li>`)}</ul>
        </section>` : ''}
        ${admin ? html`<section class="frame">
          <div class="frame-head"><div><h2>${t('site.remove')}</h2><div class="sub">${t('site.remove.p')}</div></div></div>
          <div class="frame-body"><button class="btn danger" id="del-site">${ic('trash')}${t('site.remove.btn')}</button></div>
        </section>` : ''}
      </div>
    </div>`);

  const delBtn = $('#del-site', el);
  if (delBtn) armConfirm(delBtn, t('site.remove.confirm'), () => busy(delBtn, async () => {
    try {
      await api(`/assets/${id}`, { method: 'DELETE' });
      toast(t('site.removed', { name: asset.name }));
      await ctx.refreshCounts();
      ctx.go('#/sites');
    } catch (err) { toast(errorText(err), 'bad'); }
  }));

  let timer = null;
  ctx.onCleanup(() => clearTimeout(timer));

  /* Findings + severity cells */
  const loadFindings = async () => {
    try {
      const open = await fetchAll('/findings', { status_group: 'open', asset_id: id }, 3);
      if (!ctx.alive()) return;
      const counts = {};
      open.forEach((f) => { counts[f.severity] = (counts[f.severity] || 0) + 1; });
      mount($('#sev', el), sevCells(counts, true));
      const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, INFO: 4 };
      open.sort((a, b) => order[a.severity] - order[b.severity]);
      const box = $('#findings', el);
      if (!open.length) { mount(box, html`<div class="empty">${ic('checkCircle')}<p>${t('site.findings.empty')}</p></div>`); return; }
      mount(box, html`<ul class="list">${open.slice(0, 8).map((f) => html`
        <li class="clickable" data-finding="${f.id}" tabindex="0" role="button">${sevChip(f.severity)}
          <span class="grow"><span class="line1" style="display:block">${f.title}</span><span class="line2 mono" style="display:block">${pathOf(f.target_location)}</span></span>
          <span class="faint when" style="font-size:12.5px;white-space:nowrap">${ago(f.last_seen_at)}</span></li>`)}</ul>`);
      $$('[data-finding]', box).forEach((li) => {
        const go = () => openFinding(li.dataset.finding, { assetName: asset.name, onChange: () => { ctx.refreshCounts(); loadFindings(); } });
        li.addEventListener('click', go);
        li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
      });
    } catch (err) { if (ctx.alive()) mount($('#findings', el), errorBlock(errorText(err))); }
  };

  /* Scan history (polls while a scan runs) */
  let wasRunning = false;
  const loadScans = async () => {
    try {
      const r = await api('/scans', { query: { asset_id: id, size: 8 } });
      if (!ctx.alive()) return;
      const scans = r?.items || [];
      const running = scans.some((s) => RUNNING_SCAN.has(s.status));
      $('#scan-now', el).disabled = running;
      mount($('#status-note', el), running ? html`<span class="pill run"><span class="dot"></span>${t('site.running')}</span>`
        : scans[0] ? html`<span class="faint" style="font-size:12.5px">${t('site.lastScan')}: ${relTime(scans[0].completed_at || scans[0].created_at)}</span>` : '');
      const box = $('#scans', el);
      if (!scans.length) mount(box, html`<div class="empty" style="padding:24px">${ic('clock')}<p>${t('site.scans.empty')}</p></div>`);
      else mount(box, html`<ul class="list">${scans.map((s) => html`<li>
        ${scanPill(s.status)}<span class="grow"><span class="line1" style="display:block;font-size:13px">${dateTime(s.created_at)}</span>
        <span class="line2" style="display:block">${s.engine}${s.error_message ? html` · ${s.error_message}` : ''}</span></span>
        ${RUNNING_SCAN.has(s.status) ? html`<span class="faint num" style="font-size:12.5px">${s.progress_percentage}%</span>` : ''}</li>`)}</ul>`);
      clearTimeout(timer);
      if (running) timer = setTimeout(loadScans, 4000);
      if (wasRunning && !running) loadFindings();
      wasRunning = running;
    } catch (err) { if (ctx.alive()) mount($('#scans', el), errorBlock(errorText(err))); }
  };

  /* Engines */
  const loadEngines = async () => {
    const box = $('#engines', el);
    try {
      const r = await api(`/assets/${id}/engines`);
      if (!ctx.alive()) return;
      const enabled = new Set(r.engines.filter((e) => e.enabled).map((e) => e.id));
      mount(box, html`${r.engines.map((e) => {
        const locked = !e.selectable;
        const notRun = !SCAN_ENGINES.has(e.id);
        const unavailable = !e.availability?.available;
        return html`<div class="engine">
          <div style="min-width:0">
            <h3>${engName(e)}${notRun ? html`<span class="tag">${t('eng.notInScan')}</span>` : ''}${unavailable ? html`<span class="tag">${t('eng.unavailable')}</span>` : ''}</h3>
            <p class="desc">${engDesc(e)}</p>
            <details class="more"><summary>${t('eng.tech')}</summary>
              <div class="meta" style="margin-top:6px"><span>${e.name} · ${t('eng.' + e.category)} · ${e.vendor}</span>${e.source_url ? html`<a href="${e.source_url}" target="_blank" rel="noopener noreferrer">${t('eng.source')}${ic('external')}</a>` : ''}</div>
              <p class="desc" style="margin-top:4px">${e.description}</p>
              ${e.safety_notes ? html`<p class="desc faint" style="margin-top:4px">${t('eng.safety')} ${e.safety_notes}</p>` : ''}</details>
          </div>
          <div class="row" style="align-items:flex-start;gap:10px">
            ${locked ? html`<span class="lock">${ic('lock')}${t('eng.locked')}</span>` : ''}
            <button class="switch" role="switch" data-engine="${e.id}" aria-checked="${enabled.has(e.id) ? 'true' : 'false'}" aria-label="${t('eng.enable', { name: engName(e) })}"${locked || !admin ? html` disabled` : ''}></button>
          </div>
        </div>`;
      })}`);
      $$('[data-engine]', box).forEach((sw) => sw.addEventListener('click', async () => {
        const next = sw.getAttribute('aria-checked') !== 'true';
        sw.setAttribute('aria-checked', String(next));
        const list = $$('[data-engine]', box).filter((s) => s.getAttribute('aria-checked') === 'true').map((s) => s.dataset.engine);
        sw.disabled = true;
        try { await api(`/assets/${id}/engines`, { method: 'PUT', body: { engines: list } }); toast(t('eng.saved', { site: asset.name })); }
        catch (err) { sw.setAttribute('aria-checked', String(!next)); toast(errorText(err), 'bad'); }
        finally { sw.disabled = false; }
      }));
    } catch (err) { if (ctx.alive()) mount(box, errorBlock(errorText(err))); }
  };

  /* Ownership verification */
  const renderVerify = () => {
    const box = $('#verify', el);
    if (!box) return;
    let host = hostOf(asset.target_locator).replace(/:\d+$/, '');
    let origin = asset.target_locator;
    try { origin = new URL(asset.target_locator).origin; } catch (_) { /* keep raw */ }
    const token = asset.verification_token;
    const copyRow = (label, value) => html`<div class="field"><span>${label}</span><div class="copy"><code>${value}</code><button type="button" class="btn ghost sm icon-only" data-copy="${value}" aria-label="${t('k.copy')}: ${label}">${ic('copy')}</button></div></div>`;
    mount(box, html`
      <div class="frame-head"><h2>${t('verify.title')}</h2></div>
      <div class="frame-body stack">
        <p class="muted" style="font-size:13.5px">${t('verify.lede')}</p>
        <div class="stack" style="gap:10px">
          <div class="label" style="color:var(--ink)">${t('verify.dns')}</div>
          <p class="faint" style="font-size:12.5px">${t('verify.dns.p')}</p>
          ${copyRow(t('verify.name'), `_noospire-challenge.${host}`)}
          ${copyRow(t('verify.value'), token)}
          ${admin ? html`<button class="btn sm" data-verify="DNS_TXT" style="align-self:flex-start">${ic('shield')}${t('verify.check')}</button>` : ''}
        </div>
        <hr class="divider" style="margin:4px 0">
        <div class="stack" style="gap:10px">
          <div class="label" style="color:var(--ink)">${t('verify.http')}</div>
          <p class="faint" style="font-size:12.5px">${t('verify.http.p')}</p>
          ${copyRow(t('verify.path'), `${origin}/.well-known/noospire-challenge.txt`)}
          ${copyRow(t('verify.value'), token)}
          ${admin ? html`<button class="btn sm" data-verify="HTTP_WELL_KNOWN" style="align-self:flex-start">${ic('shield')}${t('verify.check')}</button>` : html`<p class="faint" style="font-size:12.5px">${t('verify.adminOnly')}</p>`}
        </div>
        <div id="verify-result" aria-live="polite"></div>
      </div>`);
    $$('[data-copy]', box).forEach((b) => b.addEventListener('click', async () => { if (await copyText(b.dataset.copy)) toast(t('k.copied')); }));
    $$('[data-verify]', box).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      const out = $('#verify-result', box);
      try {
        const r = await api(`/assets/${id}/verify`, { method: 'POST', body: { verification_type: b.dataset.verify, allow_private: false } });
        if (r.verified) { toast(t('verify.ok', { site: asset.name })); ctx.go(`#/sites/${id}`); return; }
        mount(out, html`<div class="notice warn">${ic('alert')}<div><strong>${t('verify.fail')}</strong> ${r.message || ''}</div></div>`);
      } catch (err) { mount(out, html`<div class="notice bad">${ic('alert')}<div>${errorText(err)}</div></div>`); }
    })));
  };

  /* AI assistant */
  const renderAi = (rec, running = false) => {
    const box = $('#ai', el);
    let bodyTpl;
    if (running) bodyTpl = html`<div class="stack" style="gap:8px"><div class="progress"></div><span class="faint" style="font-size:13px">${t('ai.running')}</span></div>`;
    else if (!rec) bodyTpl = html`<p class="muted" style="font-size:13.5px">${t('ai.none')}</p>`;
    else if (rec.status === 'COVERAGE_GAP') bodyTpl = html`<div class="notice warn">${ic('info')}<div>${t('ai.gap')} ${admin ? html`<a href="#/integrations">${t('ai.gapLink')}</a>` : ''}</div></div>`;
    else if (rec.status === 'ERROR') bodyTpl = html`<div class="notice bad">${ic('alert')}<div><strong>${t('ai.error')}</strong> ${rec.error || ''}</div></div>`;
    else {
      const res = rec.result || {};
      bodyTpl = html`
        <div class="row"><span class="label">${t('ai.risk')}</span>${rec.risk_rating ? sevChip(String(rec.risk_rating).toUpperCase()) : ''}</div>
        <div class="prose" style="font-size:13.5px"><p>${rec.summary}</p></div>
        ${(res.key_risks || []).length ? html`<div><div class="section-title">${t('ai.keyRisks')}</div><ul class="bullets" style="font-size:13.5px">${res.key_risks.map((k) => html`<li>${typeof k === 'string' ? k : (k.title || k.risk || JSON.stringify(k))}</li>`)}</ul></div>` : ''}
        ${(res.recommendations || []).length ? html`<div><div class="section-title">${t('ai.recs')}</div><ul class="bullets" style="font-size:13.5px">${res.recommendations.map((k) => html`<li>${typeof k === 'string' ? k : (k.action || k.title || JSON.stringify(k))}</li>`)}</ul></div>` : ''}
        <p class="faint" style="font-size:12px">${t('ai.analyzed', { n: rec.findings_analyzed, when: relTime(rec.created_at) })} · ${rec.model}</p>`;
    }
    mount(box, html`
      <div class="frame-head"><div><h2>${t('ai.title')}</h2><div class="sub">${t('ai.sub')}</div></div>
        <div class="actions"><button class="btn sm" id="ai-run"${running ? html` disabled` : ''}>${ic('spark')}${t('ai.run')}</button></div></div>
      <div class="frame-body stack">${bodyTpl}<p class="faint" style="font-size:12px">${t('ai.advisory')}</p></div>`);
    $('#ai-run', box).addEventListener('click', async () => {
      renderAi(rec, true);
      try { const r = await api(`/ai/assets/${id}/assess`, { method: 'POST' }); if (ctx.alive()) renderAi(r); }
      catch (err) { if (ctx.alive()) { renderAi(rec); toast(errorText(err), 'bad'); } }
    });
  };
  const loadAi = async () => {
    try {
      const list = await api(`/ai/assets/${id}/assessments`);
      if (!ctx.alive()) return;
      const latest = (list || []).slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
      renderAi(latest || null);
    } catch (err) { if (ctx.alive()) mount($('#ai', el), errorBlock(errorText(err))); }
  };

  $('#scan-now', el).addEventListener('click', (e) => runScan(e.currentTarget, id, asset.name, () => { wasRunning = true; loadScans(); }));
  $('#first-scan-go', el)?.addEventListener('click', (e) => runScan(e.currentTarget, id, asset.name, () => {
    wasRunning = true; loadScans(); $('#first-scan', el)?.remove();
    history.replaceState(null, '', `#/sites/${id}`);
  }));
  $('#mk-report', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      await api('/reports', { method: 'POST', body: { asset_id: id, report_type: 'executive', formats: ['html', 'pdf', 'json'] } });
      toast(html`${t('r.created')} <a href="#/reports">${t('nav.reports')}</a>`);
    } catch (err) { toast(errorText(err), 'bad'); }
  }));

  renderVerify();
  await Promise.all([loadFindings(), loadScans(), loadEngines(), loadAi()]);
}
