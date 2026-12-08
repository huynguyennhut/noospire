// Shared pieces: the site ledger, the daily-scan control and the finding drawer.
import { api, errorText } from '../api.js';
import { t, dateTime, relTime } from '../i18n.js';
import {
  html, ic, mount, $, $$, toast, busy, openDrawer, closeDrawer, sevCells, sevChip, scanPill, ownershipPill,
  findingPill, isOpenStatus, ago, hostOf, RUNNING_SCAN,
} from '../ui.js';
import { state, canAdminOrg } from '../app.js';

/* ---------- Data ---------- */
export async function fetchAll(path, query = {}, cap = 5) {
  const items = [];
  for (let page = 1; page <= cap; page++) {
    const r = await api(path, { query: { ...query, page, size: 200 } });
    items.push(...(r?.items || []));
    if (!r || page >= (r.pages || 1)) break;
  }
  return items;
}

/** Sites with open-issue counts and latest scan, for the ledger. */
export async function loadSiteRows() {
  const [assetsPage, open, scans] = await Promise.all([
    api('/assets', { query: { size: 200 } }),
    fetchAll('/findings', { status_group: 'open' }),
    api('/scans', { query: { size: 100 } }),
  ]);
  const assets = assetsPage?.items || [];
  const counts = {};
  for (const f of open) {
    const c = (counts[f.asset_id] ||= { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 });
    c[f.severity] = (c[f.severity] || 0) + 1;
  }
  const lastScan = {};
  for (const s of scans?.items || []) if (!lastScan[s.asset_id]) lastScan[s.asset_id] = s;
  const rows = assets.map((a) => ({ asset: a, counts: counts[a.id] || {}, scan: lastScan[a.id] || null }));
  const rank = (r) => -((r.counts.CRITICAL || 0) * 1000 + (r.counts.HIGH || 0) * 100 + (r.counts.MEDIUM || 0) * 10 + (r.counts.LOW || 0));
  rows.sort((x, y) => rank(x) - rank(y) || x.asset.name.localeCompare(y.asset.name));
  return { rows, open, scans: scans?.items || [] };
}

/* ---------- Site ledger ---------- */
export function siteLedger(rows) {
  return html`
    <div class="table-wrap"><table class="ledger">
      <thead><tr>
        <th scope="col">${t('col.site')}</th>
        <th scope="col" class="hide-sm">${t('col.ownership')}</th>
        <th scope="col">${t('col.lastScan')}</th>
        <th scope="col">${t('col.open')}</th>
        <th scope="col" class="t-right">${t('col.next')}</th>
      </tr></thead>
      <tbody>${rows.map(({ asset, counts, scan }) => html`
        <tr class="clickable" data-href="#/sites/${asset.id}">
          <td><a class="title" href="#/sites/${asset.id}">${asset.name}</a><span class="sub">${asset.target_locator}</span></td>
          <td class="hide-sm">${ownershipPill(asset)}</td>
          <td class="nowrap">${scanPill(scan?.status)}${scan ? html`<span class="faint" style="margin-left:8px;font-size:12.5px">${ago(scan.completed_at || scan.created_at)}</span>` : ''}</td>
          <td>${sevCells(counts)}</td>
          <td class="t-right">${nextAction(asset, counts, scan)}</td>
        </tr>`)}</tbody>
    </table></div>`;
}

const FAILED_SCAN = new Set(['FAILED', 'ERROR', 'TIMEOUT', 'CANCELLED']);

/** The one thing to do next for a site, in priority order. */
function nextAction(asset, counts, scan) {
  const urgent = (counts.CRITICAL || 0) + (counts.HIGH || 0);
  if (urgent) return html`<a class="btn sm primary" href="#/findings?asset=${asset.id}">${ic('alert')}${t('next.fix', { n: urgent })}</a>`;
  if (scan && RUNNING_SCAN.has(scan.status)) return html`<button class="btn sm" disabled>${t('next.running')}</button>`;
  if (scan && FAILED_SCAN.has(scan.status)) return html`<a class="btn sm" href="#/sites/${asset.id}">${ic('info')}${t('next.error')}</a>`;
  return html`<button class="btn sm" data-scan="${asset.id}" data-name="${asset.name}">${ic('play')}${t(scan ? 'scan.now' : 'next.first')}</button>`;
}

export function bindLedger(root, ctx, onScanned) {
  $$('tr[data-href]', root).forEach((tr) => tr.addEventListener('click', (e) => {
    if (e.target.closest('a,button')) return;
    ctx.go(tr.dataset.href);
  }));
  $$('[data-scan]', root).forEach((btn) => btn.addEventListener('click', () => runScan(btn, btn.dataset.scan, btn.dataset.name, onScanned)));
}

export async function runScan(btn, assetId, name, onDone) {
  await busy(btn, async () => {
    try {
      await api(`/scans/assets/${assetId}/run`, { method: 'POST' });
      toast(t('scan.started', { site: name }));
      onDone && onDone();
    } catch (err) { toast(errorText(err), 'bad'); }
  });
}

export function emptySites() {
  return html`<div class="empty">${ic('globe')}<h3>${t('sites.empty.t')}</h3><p>${t('sites.empty.p')}</p>
    ${canAdminOrg() ? html`<a class="btn primary" href="#/sites/new">${ic('plus')}${t('nav.add')}</a>` : ''}</div>`;
}

/* ---------- Daily scan control ---------- */
const pad = (n) => String(n).padStart(2, '0');
const utcToLocalHour = (h) => { const d = new Date(); d.setUTCHours(h, 0, 0, 0); return d.getHours(); };
const localToUtcHour = (h) => { const d = new Date(); d.setHours(h, 0, 0, 0); return d.getUTCHours(); };

export async function dailyControl(el, ctx, { channels } = {}) {
  const org = state.org;
  if (!org) { el.remove(); return; }
  const [cfg, chans] = await Promise.all([
    api(`/orgs/${org.id}/daily-assessment`),
    channels ? Promise.resolve(channels) : api(`/orgs/${org.id}/notifications`).catch(() => []),
  ]);
  const editable = canAdminOrg();
  const localHour = utcToLocalHour(cfg.hour_utc);
  mount(el, html`
    <div class="frame-head"><div><h2>${t('daily.title')}</h2><div class="sub">${t('daily.sub')}</div></div>
      <div class="actions"><button class="switch" id="daily-switch" role="switch" aria-checked="${cfg.enabled ? 'true' : 'false'}" aria-label="${t('daily.toggle')}"${editable ? '' : html` disabled`}></button></div></div>
    <div class="frame-body stack" style="gap:12px">
      <div class="row" style="justify-content:space-between;flex-wrap:nowrap">
        <label class="label" for="daily-hour" style="color:var(--ink)">${t('daily.hour')}</label>
        <select class="input" id="daily-hour" style="width:96px"${editable ? '' : html` disabled`}>${Array.from({ length: 24 }, (_, h) => html`<option value="${h}"${h === localHour ? html` selected` : ''}>${pad(h)}:00</option>`)}</select>
      </div>
      <p class="faint" style="font-size:12.5px;margin:0">${t('daily.lastRun')}: ${cfg.last_run_on ? html`${cfg.last_run_on} · ${t('daily.scans', { n: cfg.last_run_scans })}` : t('daily.never')}${cfg.last_report_on ? html` · ${t('daily.lastReport')}: ${cfg.last_report_on}` : ''}</p>
      ${!(chans || []).length ? html`<p style="font-size:12.5px;margin:0;color:var(--ink-2)">${ic('info')} ${t('daily.noChannelShort')} <a href="#/integrations">${t('daily.connect')}</a></p>` : ''}
      ${editable ? html`<button class="btn" id="daily-run">${ic('play')}${t('daily.runAll')}</button>` : html`<p class="faint" style="font-size:12.5px">${t('daily.readonly')}</p>`}
      <div id="daily-result" aria-live="polite"></div>
    </div>`);
  if (!editable) return;
  const sw = $('#daily-switch', el), hour = $('#daily-hour', el);
  const save = async () => {
    try {
      await api(`/orgs/${org.id}/daily-assessment`, { method: 'PUT', body: { enabled: sw.getAttribute('aria-checked') === 'true', hour_utc: localToUtcHour(Number(hour.value)) } });
      toast(t('daily.saved'));
    } catch (err) { toast(errorText(err), 'bad'); }
  };
  sw.addEventListener('click', async () => {
    sw.setAttribute('aria-checked', String(sw.getAttribute('aria-checked') !== 'true'));
    sw.disabled = true; await save(); sw.disabled = false;
  });
  hour.addEventListener('change', save);
  $('#daily-run', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api(`/orgs/${org.id}/assessments/run`, { method: 'POST' });
      const out = $('#daily-result', el);
      mount(out, html`
        ${r.started.length ? html`<div class="notice ok">${ic('checkCircle')}<div>${t('daily.ran', { n: r.started.length })}</div></div>` : ''}
        ${r.skipped.length ? html`<div class="notice warn" style="margin-top:8px">${ic('alert')}<div><strong>${t('daily.skipped', { n: r.skipped.length })}</strong>
          <ul class="bullets" style="margin-top:6px">${r.skipped.map((s) => html`<li><strong>${s.asset}</strong> — ${s.reason}</li>`)}</ul></div></div>` : ''}`);
      ctx.onScanned && ctx.onScanned();
    } catch (err) { toast(errorText(err), 'bad'); }
  }));
}

/* ---------- Finding drawer ---------- */
const TRIAGE = [
  { st: 'CONFIRMED', key: 'tri.confirm' },
  { st: 'ASSIGNED', key: 'tri.assign', assignee: true },
  { st: 'IN_PROGRESS', key: 'tri.progress' },
  { st: 'FIXED_PENDING_RETEST', key: 'tri.fixed' },
  { st: 'FALSE_POSITIVE', key: 'tri.fp', reason: true },
  { st: 'ACCEPTED_RISK', key: 'tri.accept', reason: true },
];

/** Workflow per status: [primary, secondary…, more…]. Retest is handled separately. */
const FLOW = {
  NEW: { primary: 'ASSIGNED', secondary: ['FIXED_PENDING_RETEST', 'FALSE_POSITIVE'], more: ['CONFIRMED', 'IN_PROGRESS', 'ACCEPTED_RISK'] },
  CONFIRMED: { primary: 'ASSIGNED', secondary: ['FIXED_PENDING_RETEST', 'FALSE_POSITIVE'], more: ['IN_PROGRESS', 'ACCEPTED_RISK'] },
  ASSIGNED: { primary: 'IN_PROGRESS', secondary: ['FIXED_PENDING_RETEST', 'FALSE_POSITIVE'], more: ['ASSIGNED', 'ACCEPTED_RISK'] },
  IN_PROGRESS: { primary: 'FIXED_PENDING_RETEST', secondary: ['FALSE_POSITIVE'], more: ['ASSIGNED', 'ACCEPTED_RISK'] },
  FIXED_PENDING_RETEST: { primary: null, secondary: ['REOPENED'], more: [] },
};
FLOW.NEEDS_TRIAGE = FLOW.NEW; FLOW.REOPENED = FLOW.NEW;
const triBtn = (st, cls = '') => html`<button class="btn sm ${cls}" data-st="${st}">${t((TRIAGE.find((a) => a.st === st) || { key: 'tri.reopen' }).key)}</button>`;

export async function openFinding(id, { assetName, onChange } = {}) {
  const drawer = openDrawer({ title: t('common.loading'), label: t('nav.findings') });
  const body = $('.drawer-body', drawer), foot = $('.drawer-foot', drawer);
  let f;
  try { f = await api(`/findings/${id}`); }
  catch (err) { mount(body, html`<div class="notice bad">${ic('alert')}<div>${errorText(err)}</div></div>`); return; }
  if (!drawer.isConnected) return;
  $('.drawer-head h2', drawer).textContent = f.title;
  const sub = document.createElement('div');
  sub.className = 'row';
  sub.style.marginBottom = '8px';
  sub.innerHTML = String(html`${sevChip(f.severity)}${findingPill(f.status)}${f.is_kev ? html`<span class="tag">KEV</span>` : ''}`);
  $('.drawer-head h2', drawer).before(sub);

  const evidence = f.evidence && Object.keys(f.evidence).length ? JSON.stringify(f.evidence, null, 2) : '';
  mount(body, html`
    <dl class="kv">
      ${assetName ? html`<dt>${t('col.site')}</dt><dd>${assetName}</dd>` : ''}
      <dt>${t('fd.location')}</dt><dd class="mono">${f.target_location}</dd>
      <dt>${t('fd.engine')}</dt><dd>${f.scanner_engine}${f.scanner_rule_id ? html` <span class="faint mono">· ${f.scanner_rule_id}</span>` : ''}</dd>
      ${f.cve_id || f.cwe_id ? html`<dt>CVE / CWE</dt><dd class="mono">${[f.cve_id, f.cwe_id].filter(Boolean).join(' · ')}</dd>` : ''}
      ${f.cvss_score != null ? html`<dt>CVSS</dt><dd class="num">${f.cvss_score}${f.epss_score != null ? html` <span class="faint">· EPSS ${(f.epss_score * 100).toFixed(1)}%</span>` : ''}</dd>` : ''}
      <dt>${t('fd.firstSeen')}</dt><dd>${dateTime(f.first_seen_at)}</dd>
      <dt>${t('fd.lastSeen')}</dt><dd>${relTime(f.last_seen_at)} · ${t('fd.occ')}: <span class="num">${f.occurrence_count}</span></dd>
      ${f.assignee ? html`<dt>${t('fd.assignee')}</dt><dd>${f.assignee}</dd>` : ''}
    </dl>
    <section><div class="section-title">${t('fd.what')}</div><div class="prose"><p>${f.description}</p></div></section>
    ${f.remediation ? html`<section><div class="section-title">${t('fd.fix')}</div><div class="prose"><p>${f.remediation}</p></div></section>` : ''}
    ${evidence ? html`<section><div class="section-title">${t('fd.evidence')}</div><pre class="block">${evidence}</pre></section>` : ''}
    ${f.remediation_notes ? html`<section><div class="section-title">${t('fd.notes')}</div><pre class="block">${f.remediation_notes}</pre></section>` : ''}
    ${(f.references || []).length ? html`<section><div class="section-title">${t('fd.refs')}</div><ul class="bullets">${f.references.map((r) => /^https?:\/\//.test(r)
      ? html`<li><a href="${r}" target="_blank" rel="noopener noreferrer">${r}</a></li>` : html`<li>${r}</li>`)}</ul></section>` : ''}`);

  foot.hidden = false;
  const open = isOpenStatus(f.status);
  const flow = open ? (FLOW[f.status] || FLOW.NEW) : null;
  mount(foot, html`
    <div class="section-title" style="margin:0">${t('fd.actions')}</div>
    <div class="row" id="tri-buttons">
      ${f.status === 'FIXED_PENDING_RETEST' ? html`<button class="btn sm primary" id="retest">${ic('refresh')}${t('tri.retest')}</button>` : ''}
      ${flow ? html`${flow.primary ? triBtn(flow.primary, 'primary') : ''}${flow.secondary.map((st) => triBtn(st))}`
        : triBtn('REOPENED', open ? '' : 'primary')}
    </div>
    ${flow && flow.more.length ? html`<details class="more"><summary>${t('tri.more')}</summary><div class="row" style="margin-top:8px">${flow.more.map((st) => triBtn(st, 'ghost'))}</div></details>` : ''}
    <form id="tri-form" class="stack" hidden></form>`);

  const form = $('#tri-form', foot);
  $$('[data-st]', foot).forEach((btn) => btn.addEventListener('click', () => {
    const a = TRIAGE.find((x) => x.st === btn.dataset.st) || { st: btn.dataset.st, key: 'tri.reopen' };
    $$('[data-st]', foot).forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    form.hidden = false;
    mount(form, html`
      ${a.assignee ? html`<label class="field"><span>${t('tri.assignee')}</span><input class="input" id="tri-assignee" placeholder="${t('tri.assigneePh')}" required></label>` : ''}
      <label class="field"><span>${a.reason ? t('tri.reason') : t('tri.note')}</span><textarea class="input" id="tri-comment" rows="2"${a.reason ? html` minlength="8" required` : ''}></textarea></label>
      <div class="row"><button class="btn primary sm" type="submit">${t(a.key)}</button><button class="btn ghost sm" type="button" id="tri-cancel">${t('tri.cancel')}</button></div>`);
    ($('#tri-assignee', form) || $('#tri-comment', form)).focus();
    $('#tri-cancel', form).addEventListener('click', () => { form.hidden = true; $$('[data-st]', foot).forEach((b) => b.removeAttribute('aria-pressed')); });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const comment = $('#tri-comment', form).value.trim();
      const assignee = $('#tri-assignee', form)?.value.trim();
      if (a.reason && comment.length < 8) { toast(t('err.reason8'), 'bad'); $('#tri-comment', form).focus(); return; }
      if (a.assignee && !assignee) { toast(t('err.required'), 'bad'); $('#tri-assignee', form).focus(); return; }
      await busy($('button[type=submit]', form), async () => {
        try {
          await api(`/findings/${f.id}/triage`, { method: 'POST', body: { status: a.st, comment: comment || null, assignee: assignee || null } });
          toast(t('tri.saved', { status: t('fst.' + a.st) }));
          closeDrawer();
          onChange && onChange();
        } catch (err) { toast(errorText(err), 'bad'); }
      });
    };
  }));
  $('#retest', foot)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await api(`/findings/${f.id}/retest`, { method: 'POST' }); toast(t('tri.retestQueued')); onChange && onChange(); }
    catch (err) { toast(errorText(err), 'bad'); }
  }));
}

export { hostOf };
