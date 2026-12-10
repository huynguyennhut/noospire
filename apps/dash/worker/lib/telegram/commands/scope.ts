// Phạm vi (scope queue) and /discover. Pending discovered hosts with [✅ Duyệt] [🚫 Loại] → single-use confirmation →
// POST /scope/decide. /discover lists the org's VERIFIED domains → single-use button → POST /discovery/run (CT discovery;
// new names land in the scope queue as PENDING_APPROVAL, nothing is assessed until a person approves them).
import { b, esc, type TgButton } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import type { TgAction, TgCommand, TgScreen } from '../types';
import { api, errText, safeText, short } from './api';
import { pager } from './assets';

interface Pending { id: string; name: string; identifier: string; exposure: string; parent_name: string | null; discovered_at: string | null }

export const scopeScreen: TgScreen = {
  name: 'scope', action: 'scope.approve',
  async render(ctx, args) {
    const page = Math.max(1, Number(args.page) || 1);
    const r = await api<{ items: Pending[]; total: number }>(ctx, 'GET', `/scope/pending?size=6&page=${page}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'main' })] };
    const lines = [`🎯 ${b(ctx.t('Phạm vi — tên miền chờ duyệt', 'Scope — hosts awaiting approval'))} (${r.body.total})`,
      esc(ctx.t('Duyệt = cho phép đánh giá. Chỉ duyệt máy chủ của doanh nghiệp bạn.', 'Approve = allow assessment. Only approve hosts your organization owns.'))];
    if (!r.body.items.length) lines.push('', esc(ctx.t('Không có mục nào chờ duyệt.', 'Nothing awaiting approval.')));
    const rows: TgButton[][] = [];
    for (const a of r.body.items) {
      lines.push(`• <code>${safeText(a.identifier, 120)}</code>${a.parent_name ? ` ← ${esc(short(a.parent_name, 40))}` : ''} · ${esc(a.exposure)}`);
      rows.push([
        await screenButton(ctx, `✅ ${short(a.identifier, 28)}`, 'scope.confirm', { asset_id: a.id, decision: 'IN_SCOPE' }),
        await screenButton(ctx, ctx.t('🚫 Loại', '🚫 Reject'), 'scope.confirm', { asset_id: a.id, decision: 'OUT_OF_SCOPE' }),
      ]);
    }
    const pg = await pager(ctx, 'scope', {}, page, r.body.total, 6);
    if (pg.length) rows.push(pg);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const scopeConfirmScreen: TgScreen = {
  name: 'scope.confirm', action: 'scope.approve',
  async render(ctx, args) {
    const id = String(args.asset_id ?? '');
    const decision = args.decision === 'IN_SCOPE' ? 'IN_SCOPE' : 'OUT_OF_SCOPE';
    const a = await api<{ id: string; identifier: string; name: string }>(ctx, 'GET', `/assets/${encodeURIComponent(id)}`);
    if (!a.ok) return { html: esc(errText(ctx, a.code)), buttons: [await navRow(ctx, { screen: 'scope' })] };
    const q = decision === 'IN_SCOPE'
      ? ctx.t('Duyệt vào phạm vi (cho phép đánh giá)?', 'Approve into scope (allow assessment)?')
      : ctx.t('Loại khỏi phạm vi?', 'Reject from scope?');
    return {
      html: `🎯 ${b(q)}\n<code>${safeText(a.body.identifier, 200)}</code>`,
      buttons: [[await button(ctx, ctx.t('✅ Xác nhận', '✅ Confirm'), 'scope.decide', { asset_id: id, decision }, { singleUse: true }),
        await screenButton(ctx, ctx.t('Huỷ', 'Cancel'), 'scope')], await navRow(ctx, { screen: 'scope' })],
    };
  },
};

export const scopeDecide: TgAction = {
  name: 'scope.decide', action: 'scope.approve', write: true,
  async handle(ctx, args) {
    const decision = args.decision === 'IN_SCOPE' ? 'IN_SCOPE' : 'OUT_OF_SCOPE';
    const r = await api(ctx, 'POST', '/scope/decide', { asset_ids: [String(args.asset_id ?? '')], decision, note: 'via Telegram' });
    if (!r.ok) { await ctx.edit(esc(errText(ctx, r.code)), [await navRow(ctx, { screen: 'scope' })]); return; }
    await ctx.audit('telegram.scope', { asset_id: args.asset_id, decision });
    await ctx.reply(esc(decision === 'IN_SCOPE' ? ctx.t('Đã duyệt vào phạm vi.', 'Approved into scope.') : ctx.t('Đã loại khỏi phạm vi.', 'Rejected from scope.')));
    await menu(ctx, 'scope');
  },
};

/* ---------------- /discover ---------------- */
export const discoverScreen: TgScreen = {
  name: 'discover', action: 'scan.run',
  async render(ctx) {
    const r = await api<{ items: { id: string; name: string; identifier: string }[] }>(ctx, 'GET', '/assets?type=DOMAIN&verification_status=VERIFIED&size=20');
    const items = r.ok ? r.body.items : [];
    const lines = [`🛰 ${b(ctx.t('Khám phá tên miền con (Certificate Transparency)', 'Subdomain discovery (Certificate Transparency)'))}`,
      esc(ctx.t('Tên mới được đưa vào hàng chờ Phạm vi, không quét gì cho tới khi bạn duyệt.', 'New names go to the Scope queue; nothing is scanned until you approve them.'))];
    if (!items.length) lines.push('', esc(ctx.t('Chưa có tên miền DOMAIN đã xác minh (DNS TXT).', 'No verified DOMAIN assets (DNS TXT) yet.')));
    const rows: TgButton[][] = [];
    for (const d of items) rows.push([await button(ctx, `🛰 ${short(d.identifier, 50)}`, 'discovery.run', { asset_id: d.id }, { singleUse: true })]);
    if (ctx.can('scope.approve')) rows.push([await screenButton(ctx, ctx.t('🎯 Hàng chờ phạm vi', '🎯 Scope queue'), 'scope')]);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const discoveryRun: TgAction = {
  name: 'discovery.run', action: 'scan.run', write: true,
  async handle(ctx, args) {
    await ctx.edit(esc(ctx.t('🛰 Đang khám phá…', '🛰 Discovering…')), []);
    const r = await api<{ run: { domain: string; created: number; existing: number; skipped_quota: number } }>(ctx, 'POST', '/discovery/run', { asset_id: String(args.asset_id ?? '') });
    const nav = await navRow(ctx, { screen: 'discover' });
    if (!r.ok) { await ctx.edit(`⛔ ${esc(errText(ctx, r.code))}`, [nav]); return; }
    await ctx.audit('telegram.discover', { asset_id: args.asset_id, created: r.body.run.created });
    const x = r.body.run;
    const rows: TgButton[][] = [];
    if (x.created && ctx.can('scope.approve')) rows.push([await screenButton(ctx, ctx.t('🎯 Duyệt phạm vi', '🎯 Review scope'), 'scope')]);
    rows.push(nav);
    await ctx.edit(`🛰 ${b(x.domain)}\n${esc(ctx.t(`Tên mới: ${x.created} · đã có: ${x.existing}`, `New names: ${x.created} · already known: ${x.existing}`))}`
      + (x.skipped_quota ? `\n⚠️ ${esc(ctx.t(`Bỏ qua ${x.skipped_quota} do hạn mức tài sản`, `${x.skipped_quota} skipped (asset quota)`))}` : ''), rows);
  },
};

export const scopeCmd: TgCommand = {
  name: 'scope', aliases: ['phamvi'], action: 'scope.approve',
  description: { vi: 'Tên miền chờ duyệt phạm vi', en: 'Hosts awaiting scope approval' },
  async handle(ctx) { await menu(ctx, 'scope'); },
};

export const discoverCmd: TgCommand = {
  name: 'discover', action: 'scan.run',
  description: { vi: 'Khám phá tên miền con trên tên miền đã xác minh', en: 'Discover subdomains of verified domains' },
  async handle(ctx) { await menu(ctx, 'discover'); },
};
