// Rendering helpers: an escaping template tag, toasts, the side drawer, shared atoms.
import { icon } from './icons.js';
import { t, relTime } from './i18n.js';

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(String(s ?? ''));

export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function part(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(part).join('');
  return esc(v);
}

/** html`...` escapes every interpolation unless it is raw() or another html`` result. */
export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += part(vals[i]) + strings[i + 1];
  return new Raw(out);
}

export const ic = (name, cls) => raw(icon(name, cls));

export function mount(el, tpl) { el.innerHTML = String(tpl); return el; }

export function $(sel, root = document) { return root.querySelector(sel); }
export function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }

/* ---------- Toasts ---------- */
export function toast(message, kind = 'ok') {
  let box = $('.toasts');
  if (!box) {
    box = document.createElement('div');
    box.className = 'toasts';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = String(html`${ic(kind === 'bad' ? 'alert' : 'checkCircle')}<div>${message}</div>`);
  box.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 200ms'; setTimeout(() => el.remove(), 220); }, kind === 'bad' ? 6500 : 3800);
}

/* ---------- Busy buttons ---------- */
export async function busy(btn, fn) {
  if (!btn) return fn();
  const prev = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('is-busy');
  btn.setAttribute('aria-busy', 'true');
  btn.innerHTML = `<span class="spinner" aria-hidden="true"></span>${prev.replace(/<svg[\s\S]*?<\/svg>/, '')}`;
  try { return await fn(); }
  finally {
    if (btn.isConnected) {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      btn.removeAttribute('aria-busy');
      btn.innerHTML = prev;
    }
  }
}

/* ---------- Drawer ---------- */
let drawerState = null;
export function closeDrawer() {
  if (!drawerState) return;
  const { scrim, drawer, returnFocus, onKey } = drawerState;
  drawerState = null;
  document.removeEventListener('keydown', onKey, true);
  scrim.classList.remove('open');
  drawer.classList.remove('open');
  setTimeout(() => { scrim.remove(); drawer.remove(); }, 230);
  if (returnFocus && returnFocus.isConnected) returnFocus.focus();
}

/** Opens a right-side drawer. `render(body, foot)` fills it; returns the drawer element. */
export function openDrawer({ title, subtitle, label }) {
  closeDrawer();
  const returnFocus = document.activeElement;
  const scrim = document.createElement('div');
  scrim.className = 'scrim';
  const drawer = document.createElement('aside');
  drawer.className = 'drawer';
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('aria-label', label || title || '');
  drawer.innerHTML = String(html`
    <div class="drawer-head">
      <div class="grow" style="flex:1;min-width:0">
        ${subtitle ? html`<div class="row" style="margin-bottom:8px">${subtitle}</div>` : ''}
        <h2>${title}</h2>
      </div>
      <button class="btn ghost icon-only" data-close aria-label="${t('common.close')}">${ic('x')}</button>
    </div>
    <div class="drawer-body"></div>
    <div class="drawer-foot" hidden></div>`);
  document.body.append(scrim, drawer);
  requestAnimationFrame(() => { scrim.classList.add('open'); drawer.classList.add('open'); });
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); return; }
    if (e.key === 'Tab') {
      const f = $$('a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex="0"]', drawer).filter((x) => x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };
  document.addEventListener('keydown', onKey, true);
  scrim.addEventListener('click', closeDrawer);
  drawer.querySelector('[data-close]').addEventListener('click', closeDrawer);
  drawerState = { scrim, drawer, returnFocus, onKey };
  setTimeout(() => drawer.querySelector('[data-close]').focus(), 30);
  return drawer;
}

/* ---------- Atoms ---------- */
export const SEVS = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
const SEV_CLS = { CRITICAL: 'c', HIGH: 'h', MEDIUM: 'm', LOW: 'l', INFO: 'i' };

export function sevCells(counts = {}, large = false) {
  return html`<span class="sevcells${large ? ' lg' : ''}" role="group" aria-label="${SEVS.map((s) => t('sev.cell', { n: counts[s] || 0, sev: t('sev.' + s) })).join(', ')}">${SEVS.map((s) => {
    const n = counts[s] || 0;
    return large
      ? html`<span class="${SEV_CLS[s]}${n ? '' : ' zero'}" title="${t('sev.' + s)}">${n}<em>${t('sev.' + s)}</em></span>`
      : html`<span class="${SEV_CLS[s]}${n ? '' : ' zero'}" title="${t('sev.cell', { n, sev: t('sev.' + s) })}" aria-hidden="true">${n}</span>`;
  })}</span>`;
}

export function sevLegend() {
  return html`<span class="row" style="gap:12px;font-size:12px;color:var(--ink-3)">${SEVS.map((s) => html`<span class="row" style="gap:5px"><span class="sev ${s}" style="padding:0;height:auto;background:none"></span>${t('sev.' + s)}</span>`)}</span>`;
}

export const sevChip = (s) => html`<span class="sev ${s}">${t('sev.' + s)}</span>`;

const SCAN_TONE = { COMPLETED: 'ok', FAILED: 'bad', CANCELLED: '', QUEUED: 'run', PENDING: 'run', INITIALIZING: 'run', RUNNING: 'run', COMPLETING: 'run' };
export const RUNNING_SCAN = new Set(['QUEUED', 'PENDING', 'INITIALIZING', 'RUNNING', 'COMPLETING']);
export function scanPill(status) {
  if (!status) return html`<span class="faint">${t('scan.never')}</span>`;
  return html`<span class="pill ${SCAN_TONE[status] || ''}"><span class="dot"></span>${t('scan.' + status)}</span>`;
}

const ORG_TONE = { ACTIVE: 'ok', PENDING_APPROVAL: 'wait', REJECTED: 'bad', SUSPENDED: 'bad' };
export const orgPill = (s) => html`<span class="pill ${ORG_TONE[s] || ''}"><span class="dot"></span>${t('org.' + s)}</span>`;

const OPEN = new Set(['NEW', 'NEEDS_TRIAGE', 'CONFIRMED', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED', 'FIXED_PENDING_RETEST']);
export const isOpenStatus = (s) => OPEN.has(s);
const FST_TONE = { FALSE_POSITIVE: '', ACCEPTED_RISK: '', RESOLVED: 'ok', FIXED_PENDING_RETEST: 'run', IN_PROGRESS: 'run', ASSIGNED: 'run', CONFIRMED: 'bad', REOPENED: 'bad' };
export const findingPill = (s) => html`<span class="pill ${FST_TONE[s] || ''}">${t('fst.' + s)}</span>`;

export function ownershipPill(asset) {
  return asset.verification_status === 'VERIFIED'
    ? html`<span class="pill ok">${ic('shield')}${t('own.VERIFIED')}</span>`
    : html`<span class="pill">${t('own.no')}</span>`;
}

export function skeletonRows(n = 4) {
  return html`<div class="skel-rows" aria-hidden="true">${Array.from({ length: n }, (_, i) => html`<div><span class="skel" style="width:${28 + ((i * 17) % 30)}%"></span><span class="skel" style="width:14%"></span><span class="skel" style="width:${10 + ((i * 7) % 12)}%;margin-left:auto"></span></div>`)}</div><span class="sr-only">${t('common.loading')}</span>`;
}

export function errorBlock(message, retryId) {
  return html`<div class="empty">${ic('alert')}<h3>${t('err.load')}</h3><p>${message}</p>${retryId ? html`<button class="btn sm" id="${retryId}">${ic('refresh')}${t('err.retry')}</button>` : ''}</div>`;
}

export const ago = (iso) => html`<time datetime="${iso || ''}" title="${iso || ''}">${relTime(iso)}</time>`;

export function hostOf(url) { try { return new URL(url).host; } catch (_) { return url; } }
export function pathOf(url) { try { const u = new URL(url); return (u.pathname || '/') + (u.search || ''); } catch (_) { return url; } }

/** Two-step inline confirm instead of a modal: first press arms, second press runs. */
export function armConfirm(btn, armedLabel, run) {
  let armed = false, timer = null;
  const original = btn.innerHTML;
  const wasDanger = btn.classList.contains('danger');
  const disarm = () => { armed = false; btn.innerHTML = original; if (!wasDanger) btn.classList.remove('danger'); };
  btn.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      btn.classList.add('danger');
      btn.innerHTML = String(html`${ic('alert')}${armedLabel}`);
      timer = setTimeout(disarm, 4000);
      return;
    }
    clearTimeout(timer);
    disarm();
    await run();
  });
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove(); return ok;
  }
}
