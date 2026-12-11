// Giám sát (scheduled monitoring) for one asset: on/off, daily/weekly. Changes are single-use confirmations that call
// routes/monitors.ts (monitor.manage RBAC, the same ownership/scope/consent gates as a manual scan, plan limits, audit).
// A monitor created from Telegram uses the QUICK profile (L0, no standing consent needed); stronger profiles are set
// in the dash where the standing consent text is shown.
import { b, esc, type TgButton } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import type { TgAction, TgCommand, TgCtx, TgScreen } from '../types';
import { api, errText, findAsset } from './api';

interface Monitor { id: string; asset_id: string; asset_name: string | null; profile_id: string; cadence: 'DAILY' | 'WEEKLY'; enabled: boolean; hour: number; timezone: string;
  next_run_at: string | null; last_status: string | null }
const OPS = ['on', 'off', 'daily', 'weekly'] as const;
type Op = typeof OPS[number];

async function current(ctx: TgCtx, assetId: string): Promise<{ ok: boolean; code: string | null; m: Monitor | null }> {
  const r = await api<{ items: Monitor[] }>(ctx, 'GET', `/monitors?asset_id=${encodeURIComponent(assetId)}`);
  return { ok: r.ok, code: r.code, m: r.ok ? (r.body.items.find((x) => x.asset_id === assetId) ?? null) : null };
}
const opLabel = (ctx: TgCtx, op: Op) => ({
  on: ctx.t('Bật giám sát', 'Turn monitoring on'), off: ctx.t('Tắt giám sát', 'Turn monitoring off'),
  daily: ctx.t('Quét hằng ngày', 'Scan daily'), weekly: ctx.t('Quét hằng tuần', 'Scan weekly'),
}[op]);

export const monitorScreen: TgScreen = {
  name: 'monitor', action: 'scan.read',
  async render(ctx, args) {
    const assetId = String(args.asset_id ?? '');
    const a = await api<{ name: string }>(ctx, 'GET', `/assets/${encodeURIComponent(assetId)}`);
    if (!a.ok) return { html: esc(errText(ctx, a.code)), buttons: [await navRow(ctx, { screen: 'assets' })] };
    const { m } = await current(ctx, assetId);
    const lines = [`⏰ ${b(ctx.t('Giám sát', 'Monitoring'))} · ${esc(a.body.name)}`];
    if (!m) lines.push(esc(ctx.t('Chưa có lịch giám sát.', 'No monitor yet.')));
    else {
      lines.push(`${m.enabled ? '🟢' : '⚪'} ${esc(m.enabled ? ctx.t('Đang bật', 'On') : ctx.t('Đang tắt', 'Off'))} · ${esc(m.cadence === 'WEEKLY' ? ctx.t('hằng tuần', 'weekly') : ctx.t('hằng ngày', 'daily'))} · ${esc(m.profile_id)} · ${m.hour}:00 ${esc(m.timezone)}`);
      if (m.next_run_at) lines.push(`${esc(ctx.t('Lần tới', 'Next'))}: ${esc(m.next_run_at.slice(0, 16).replace('T', ' '))} UTC`);
      if (m.last_status) lines.push(`${esc(ctx.t('Lần gần nhất', 'Last'))}: ${esc(m.last_status)}`);
    }
    const rows: TgButton[][] = [];
    if (ctx.can('monitor.manage')) {
      rows.push([await screenButton(ctx, m?.enabled ? ctx.t('⚪ Tắt', '⚪ Turn off') : ctx.t('🟢 Bật', '🟢 Turn on'), 'monitor.confirm', { asset_id: assetId, op: m?.enabled ? 'off' : 'on' })]);
      rows.push([
        await screenButton(ctx, `${m?.cadence === 'DAILY' ? '✅ ' : ''}${ctx.t('Hằng ngày', 'Daily')}`, 'monitor.confirm', { asset_id: assetId, op: 'daily' }),
        await screenButton(ctx, `${m?.cadence === 'WEEKLY' ? '✅ ' : ''}${ctx.t('Hằng tuần', 'Weekly')}`, 'monitor.confirm', { asset_id: assetId, op: 'weekly' }),
      ]);
    }
    rows.push(await navRow(ctx, { screen: 'asset', args: { id: assetId } }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const monitorConfirmScreen: TgScreen = {
  name: 'monitor.confirm', action: 'monitor.manage',
  async render(ctx, args) {
    const assetId = String(args.asset_id ?? '');
    const op = (OPS as readonly string[]).includes(String(args.op)) ? (args.op as Op) : 'on';
    const a = await api<{ name: string }>(ctx, 'GET', `/assets/${encodeURIComponent(assetId)}`);
    if (!a.ok) return { html: esc(errText(ctx, a.code)), buttons: [await navRow(ctx, { screen: 'assets' })] };
    return {
      html: `⏰ ${b(opLabel(ctx, op))}?\n🌐 ${esc(a.body.name)}`,
      buttons: [[await button(ctx, ctx.t('✅ Xác nhận', '✅ Confirm'), 'monitor.set', { asset_id: assetId, op }, { singleUse: true }),
        await screenButton(ctx, ctx.t('Huỷ', 'Cancel'), 'monitor', { asset_id: assetId })], await navRow(ctx, { screen: 'monitor', args: { asset_id: assetId } })],
    };
  },
};

export const monitorSet: TgAction = {
  name: 'monitor.set', action: 'monitor.manage', write: true,
  async handle(ctx, args) {
    const assetId = String(args.asset_id ?? '');
    const op = (OPS as readonly string[]).includes(String(args.op)) ? (args.op as Op) : 'on';
    const nav = [await navRow(ctx, { screen: 'monitor', args: { asset_id: assetId } })];
    const cur = await current(ctx, assetId);
    if (!cur.ok) { await ctx.edit(esc(errText(ctx, cur.code)), nav); return; }
    let r;
    if (!cur.m) {
      if (op === 'off') { await menu(ctx, 'monitor', { asset_id: assetId }); return; }
      r = await api(ctx, 'POST', '/monitors', { asset_id: assetId, profile_id: 'QUICK', cadence: op === 'weekly' ? 'WEEKLY' : 'DAILY', enabled: true });
    } else {
      const patch = op === 'off' ? { enabled: false } : op === 'on' ? { enabled: true } : { cadence: op === 'weekly' ? 'WEEKLY' : 'DAILY', enabled: true };
      r = await api(ctx, 'PATCH', `/monitors/${encodeURIComponent(cur.m.id)}`, patch);
    }
    if (!r.ok) { await ctx.edit(`⛔ ${esc(errText(ctx, r.code))}`, nav); return; }
    await ctx.audit('telegram.monitor', { asset_id: assetId, op });
    await menu(ctx, 'monitor', { asset_id: assetId });
  },
};

export const monitorCmd: TgCommand = {
  name: 'monitor', aliases: ['giamsat'], action: 'scan.read',
  description: { vi: 'Giám sát: /monitor <tài sản> [on|off|daily|weekly]', en: 'Monitoring: /monitor <asset> [on|off|daily|weekly]' },
  async handle(ctx) {
    const a = [...ctx.args];
    const op = a.length > 1 && (OPS as readonly string[]).includes(a[a.length - 1].toLowerCase()) ? (a.pop()!.toLowerCase() as Op) : null;
    if (!a.length) { await ctx.reply(esc(ctx.t('Cú pháp: /monitor <tài sản> [on|off|daily|weekly]', 'Usage: /monitor <asset> [on|off|daily|weekly]'))); return; }
    const asset = await findAsset(ctx, a.join(' '));
    if (!asset) { await ctx.reply(esc(ctx.t('Không tìm thấy tài sản phù hợp.', 'No matching asset.'))); return; }
    if (op) {
      if (!ctx.can('monitor.manage')) { await ctx.reply(esc(errText(ctx, 'forbidden'))); return; }
      await menu(ctx, 'monitor.confirm', { asset_id: asset.id, op });
      return;
    }
    await menu(ctx, 'monitor', { asset_id: asset.id });
  },
};
