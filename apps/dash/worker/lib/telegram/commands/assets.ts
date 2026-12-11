// Tài sản (assets): paged list → asset card with [Quét nhanh/chuẩn/nâng cao] [Lỗ hổng] [Giám sát] [Báo cáo].
// Listing/detail go through routes/assets.ts (same project filter and RBAC as the dash).
import { SEVERITIES } from '../../types';
import { b, esc, type TgButton } from '../render';
import { navRow, screenButton } from '../ui';
import type { TgCommand, TgCtx, TgScreen } from '../types';
import { api, errText, findAsset, SEV_ICON, safeText, short } from './api';
import { menu } from '../ui';

export const PAGE = 8;

interface AssetItem {
  id: string; name: string; type: string; identifier: string; verification_status: string; scope_status: string; open_counts?: Record<string, number>;
}

export const scannable = (a: Pick<AssetItem, 'verification_status' | 'scope_status'>) =>
  (a.verification_status === 'VERIFIED' || a.verification_status === 'INHERITED') && a.scope_status === 'IN_SCOPE';

export function statusLine(ctx: TgCtx, a: Pick<AssetItem, 'verification_status' | 'scope_status'>): string {
  const ver = a.verification_status === 'VERIFIED' || a.verification_status === 'INHERITED'
    ? `✅ ${ctx.t('Đã xác minh', 'Verified')}` : `⚠️ ${ctx.t('Chưa xác minh', 'Not verified')} (${esc(a.verification_status)})`;
  const scope = a.scope_status === 'IN_SCOPE' ? `🎯 ${ctx.t('Trong phạm vi', 'In scope')}` : `⏸ ${esc(a.scope_status)}`;
  return `${ver} · ${scope}`;
}

/** Page buttons [◀] [n/m] [▶] for a screen. */
export async function pager(ctx: TgCtx, screen: string, args: Record<string, unknown>, page: number, total: number, size = PAGE): Promise<TgButton[]> {
  const pages = Math.max(1, Math.ceil(total / size));
  const row: TgButton[] = [];
  if (page > 1) row.push(await screenButton(ctx, '◀️', screen, { ...args, page: page - 1 }));
  if (pages > 1) row.push(await screenButton(ctx, `${page}/${pages}`, screen, { ...args, page }));
  if (page < pages) row.push(await screenButton(ctx, '▶️', screen, { ...args, page: page + 1 }));
  return row;
}

export const assetsScreen: TgScreen = {
  name: 'assets', action: 'asset.read',
  async render(ctx, args) {
    const page = Math.max(1, Number(args.page) || 1);
    const r = await api<{ items: AssetItem[]; total: number }>(ctx, 'GET', `/assets?size=${PAGE}&page=${page}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'main' })] };
    const lines = [`🌐 ${b(ctx.t('Tài sản', 'Assets'))} · ${esc(ctx.orgName)} (${r.body.total})`];
    if (!r.body.items.length) lines.push(esc(ctx.t('Chưa có tài sản. Thêm tài sản trong trang quản trị.', 'No assets yet. Add assets in the dash.')));
    const rows: TgButton[][] = [];
    for (const a of r.body.items) {
      const open = Object.values(a.open_counts ?? {}).reduce((s, n) => s + n, 0);
      const crit = (a.open_counts?.CRITICAL ?? 0) + (a.open_counts?.HIGH ?? 0);
      rows.push([await screenButton(ctx, `${scannable(a) ? '🟢' : '⚪'} ${short(a.name, 36)}${open ? ` · ${open}${crit ? '❗' : ''}` : ''}`, 'asset', { id: a.id })]);
    }
    lines.push('', esc(ctx.t('🟢 quét được (đã xác minh + trong phạm vi) · ⚪ chưa quét được', '🟢 scannable (verified + in scope) · ⚪ not scannable')));
    const pg = await pager(ctx, 'assets', {}, page, r.body.total);
    if (pg.length) rows.push(pg);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const assetScreen: TgScreen = {
  name: 'asset', action: 'asset.read',
  async render(ctx, args) {
    const id = String(args.id ?? '');
    const r = await api<AssetItem & { open_findings_total: number; environment: string; criticality: string; exposure: string }>(ctx, 'GET', `/assets/${encodeURIComponent(id)}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'assets' })] };
    const a = r.body;
    const sev = (await ctx.db.prepare(`SELECT severity, COUNT(*) AS n FROM findings WHERE org_id = ? AND asset_id = ?
        AND status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION') GROUP BY severity`).bind(ctx.org!.orgId, a.id).all<{ severity: string; n: number }>()).results;
    const by = Object.fromEntries(sev.map((x) => [x.severity, x.n]));
    const last = ctx.can('scan.read')
      ? await api<{ items: { id: string; status: string; profile_id: string; created_at: string }[] }>(ctx, 'GET', `/scans?asset_id=${encodeURIComponent(a.id)}&size=1`)
      : null;
    const lr = last?.ok ? last.body.items[0] : undefined;
    const lines = [
      `🌐 ${b(short(a.name, 80))}`,
      `<code>${safeText(a.identifier, 200)}</code> · ${esc(a.type)}`,
      statusLine(ctx, a),
      '',
      b(ctx.t(`Lỗ hổng đang mở: ${a.open_findings_total}`, `Open findings: ${a.open_findings_total}`)),
      SEVERITIES.filter((s) => by[s]).map((s) => `${SEV_ICON[s]} ${by[s]}`).join('  ') || '—',
      '',
      `${ctx.t('Lần quét gần nhất', 'Last scan')}: ${lr ? `${esc(lr.profile_id)} ${esc(lr.status)} · ${esc(lr.created_at.slice(0, 16).replace('T', ' '))} UTC` : '—'}`,
    ];
    const rows: TgButton[][] = [];
    if (ctx.can('scan.run')) {
      if (!scannable(a)) lines.push('', esc(ctx.t('Chưa quét được: tài sản cần được xác minh quyền sở hữu và duyệt vào phạm vi.',
        'Not scannable yet: the asset must be ownership-verified and approved in scope.')));
      rows.push([
        await screenButton(ctx, ctx.t('⚡ Quét nhanh', '⚡ Quick'), 'scan.confirm', { asset_id: a.id, profile: 'QUICK' }),
        await screenButton(ctx, ctx.t('📡 Quét chuẩn', '📡 Standard'), 'scan.confirm', { asset_id: a.id, profile: 'STANDARD' }),
        await screenButton(ctx, ctx.t('🛡 Nâng cao', '🛡 Advanced'), 'scan.confirm', { asset_id: a.id, profile: 'ADVANCED' }),
      ]);
    }
    const row2: TgButton[] = [];
    if (ctx.can('finding.read')) row2.push(await screenButton(ctx, ctx.t('🚨 Lỗ hổng', '🚨 Findings'), 'findings', { asset_id: a.id }));
    if (ctx.can('scan.read')) row2.push(await screenButton(ctx, ctx.t('⏰ Giám sát', '⏰ Monitoring'), 'monitor', { asset_id: a.id }));
    if (ctx.can('report.export')) row2.push(await screenButton(ctx, ctx.t('📄 Báo cáo', '📄 Report'), 'report', { asset_id: a.id }));
    if (row2.length) rows.push(row2);
    rows.push(await navRow(ctx, { screen: 'assets' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const assetsCmd: TgCommand = {
  name: 'assets', aliases: ['taisan'], action: 'asset.read',
  description: { vi: 'Danh sách tài sản và trạng thái xác minh/phạm vi', en: 'Assets with verification/scope status' },
  async handle(ctx) {
    const ref = ctx.args.join(' ');
    if (ref) {
      const a = await findAsset(ctx, ref);
      if (a) { await menu(ctx, 'asset', { id: a.id }); return; }
      await ctx.reply(esc(ctx.t('Không tìm thấy tài sản phù hợp.', 'No matching asset.')));
      return;
    }
    await menu(ctx, 'assets');
  },
};
