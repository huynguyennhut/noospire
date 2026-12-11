// Telegram /posture command and screens for security posture index (S4).
import type { TgButton, TgAction, TgCommand, TgCtx, TgScreen } from '../types';
import { esc, b, code } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import { errText, short } from './api';
import { orgPosture, assetPosture, loadPostureInput, isApplicableAsset, type PostureResult, type CategoryResult, BANDS, CATEGORIES, WEIGHTS, LABEL, type NextAction } from '../../posture';

function bandLabel(ctx: TgCtx, band: string): string {
  const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
  const b = BANDS.find((x) => x.key === band);
  return b ? t(b.vi, b.en) : band;
}

function categoryName(ctx: TgCtx, cat: string): string {
  const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
  const names: Record<string, { vi: string; en: string }> = {
    EMAIL: { vi: 'Email', en: 'Email' },
    WEB_CONFIG: { vi: 'Cấu hình Web', en: 'Web Config' },
    TLS: { vi: 'TLS/SSL', en: 'TLS/SSL' },
    DNS: { vi: 'DNS', en: 'DNS' },
    EXPOSURE: { vi: 'Phơi bày', en: 'Exposure' },
    WEB_APP: { vi: 'Ứng dụng Web', en: 'Web App' },
    API: { vi: 'API', en: 'API' },
    SUPPLY_CHAIN: { vi: 'Chuỗi cung ứng', en: 'Supply Chain' },
  };
  return t(names[cat]?.vi ?? cat, names[cat]?.en ?? cat);
}

function statusBadge(ctx: TgCtx, status: string): string {
  const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
  switch (status) {
    case 'ASSESSED': return t('✅ Đã đánh giá', '✅ Assessed');
    case 'NOT_ASSESSED': return t('⚠️ Chưa đủ dữ liệu', '⚠️ Not assessed');
    case 'NOT_APPLICABLE': return t('➖ Không áp dụng', '➖ N/A');
    default: return status;
  }
}

function formatScore(score: number | null): string {
  return score !== null ? String(score) : '—';
}

export const postureScreen: TgScreen = {
  name: 'posture', action: 'posture.read',
  async render(ctx) {
    const res = await orgPosture(ctx.db, ctx.org!);
    const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
    const lines = [
      `🛡 ${b(t('Chỉ số an ninh', 'Security Posture Index'))} · ${esc(ctx.orgName)}`,
      `<code>${esc(res.method_version)}</code> · ${esc(t('Cập nhật', 'Computed'))}: ${esc(res.computed_at.slice(0, 16).replace('T', ' '))}`,
      '',
      res.aggregate !== null
        ? `${b(t('Điểm tổng thể', 'Aggregate'))}: <b>${esc(String(res.aggregate))}</b> / 100 · ${esc(bandLabel(ctx, res.band!))} · ${esc(t('Bao quát', 'Coverage'))}: ${esc(String(Math.round(res.coverage * 100)))}%`
        : b(t('Chưa đủ dữ liệu cho điểm tổng thể', 'Insufficient data for aggregate score')),
      '',
      t('⚠️ Chỉ số phản ánh những gì NoosPire đã kiểm tra, không chứng minh hạ tầng an toàn tuyệt đối.', '⚠️ This index reflects only what NoosPire assessed. It is not proof of security.'),
      '',
      b(t('Theo danh mục:', 'By category:')),
    ];
    for (const c of res.categories) {
      if (c.status === 'NOT_APPLICABLE') continue;
      const gate = c.gated ? ' 🔒' : '';
      lines.push(`  ${statusBadge(ctx, c.status)} ${categoryName(ctx, c.key)} (w${c.weight}): ${formatScore(c.score)}/100 · ${esc(t('Bao quát', 'Coverage'))}: ${esc(String(Math.round((c.coverage ?? 0) * 100)))}% · ${esc(t('Mở', 'Open'))}: ${c.open_findings}${gate}`);
      if (c.top.length) {
        for (const f of c.top.slice(0, 2)) {
          lines.push(`    ${esc(short(f.title, 50))} [${esc(f.severity)}] ${f.kev ? '🎯' : ''} · ${formatScore(f.penalty)} <code>${esc(f.finding_id.slice(0, 12))}</code>`);
        }
      }
    }
    if (res.excluded_assets.unverified || res.excluded_assets.out_of_scope) {
      lines.push('', b(t('Tài sản loại trừ:', 'Excluded assets:')));
      if (res.excluded_assets.unverified) lines.push(`  ${esc(t('Chưa xác minh', 'Unverified'))}: ${res.excluded_assets.unverified}`);
      if (res.excluded_assets.out_of_scope) lines.push(`  ${esc(t('Ngoài phạm vi', 'Out of scope'))}: ${res.excluded_assets.out_of_scope}`);
    }
    if (res.next_actions.length) {
      lines.push('', b(t('Hành động tiếp theo:', 'Next actions:')));
      for (const a of res.next_actions.slice(0, 5)) {
        let label = '';
        switch (a.kind) {
          case 'fix_critical': label = t('🔴 Sửa CRITICAL', '🔴 Fix CRITICAL'); break;
          case 'patch_kev': label = t('🎯 Vá KEV', '🎯 Patch KEV'); break;
          case 'fix': label = t('🟠 Sửa HIGH/CRITICAL', '🟠 Fix HIGH/CRITICAL'); break;
          case 'run_scan': label = t('📡 Quét', '📡 Scan'); break;
          case 'verify_ownership': label = t('🔐 Xác minh sở hữu', '🔐 Verify ownership'); break;
        }
        const detail = a.finding_id ? ` · ${esc(short(a.title ?? '', 40))} <code>${esc(a.finding_id.slice(0, 12))}</code>` : a.category ? ` · ${categoryName(ctx, a.category)}` : a.count ? ` · ${a.count} ${t('tài sản', 'assets')}` : '';
        lines.push(`  ${label}${detail}`);
      }
    }
    const rows: TgButton[][] = [];
    if (ctx.can('scan.run')) {
      rows.push([await screenButton(ctx, t('📡 Quét tất cả tài sản', '📡 Scan all assets'), 'scanall')]);
    }
    rows.push([await screenButton(ctx, t('📊 Chi tiết danh mục', '📊 Category details'), 'posture.categories')]);
    if (ctx.can('asset.read')) {
      rows.push([await screenButton(ctx, t('🌐 Theo tài sản', '🌐 By asset'), 'posture.assets')]);
    }
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const postureCategoriesScreen: TgScreen = {
  name: 'posture.categories', action: 'posture.read',
  async render(ctx) {
    const res = await orgPosture(ctx.db, ctx.org!);
    const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
    const lines = [`📊 ${b(t('Chi tiết danh mục', 'Category details'))} · ${esc(ctx.orgName)}`, ''];
    for (const c of res.categories) {
      if (c.status === 'NOT_APPLICABLE') continue;
      const gate = c.gated ? ` ${b(t('🔒 Gated (CRITICAL ≥ HIGH)', '🔒 Gated (CRITICAL ≥ HIGH)'))}` : '';
      lines.push(`${statusBadge(ctx, c.status)} ${b(categoryName(ctx, c.key))} (w${c.weight})${gate}`);
      lines.push(`  ${esc(t('Điểm', 'Score'))}: ${formatScore(c.score)}/100 · ${esc(t('Bao quát', 'Coverage'))}: ${esc(String(Math.round((c.coverage ?? 0) * 100)))}% · ${esc(t('Mở', 'Open'))}: ${c.open_findings} · ${esc(t('Rủi ro chấp nhận', 'Accepted risk'))}: ${c.accepted_risk} · ${esc(t('Chờ xác minh', 'Awaiting verification'))}: ${c.awaiting_verification}`);
      if (c.missing.length) {
        lines.push(`  ${esc(t('Thiếu:', 'Missing:'))} ${c.missing.slice(0, 3).map((m) => `${esc(short(m.asset_name, 30))} [${m.engines.join(', ')}]`).join(', ')}${c.missing.length > 3 ? ' …' : ''}`);
      }
      if (c.top.length) {
        lines.push(`  ${esc(t('Top lỗ hổng:', 'Top findings:'))}`);
        for (const f of c.top.slice(0, 3)) {
          lines.push(`    ${esc(short(f.title, 50))} [${esc(f.severity)}] ${f.kev ? '🎯' : ''} · ${formatScore(f.penalty)} <code>${esc(f.finding_id.slice(0, 12))}</code>`);
        }
      }
      lines.push('');
    }
    const backRow = await navRow(ctx, { screen: 'posture' });
    const rows: TgButton[][] = [backRow];
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const postureAssetsScreen: TgScreen = {
  name: 'posture.assets', action: 'asset.read',
  async render(ctx) {
    const res = await orgPosture(ctx.db, ctx.org!);
    const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
    const input = await loadPostureInput(ctx.db, ctx.org!);
    const lines = [`🌐 ${b(t('Chỉ số theo tài sản', 'Posture by asset'))} · ${esc(ctx.orgName)}`, ''];
    const applicable = input.assets.filter((a) => isApplicableAsset(a));
    for (const a of applicable.slice(0, 20)) {
      const ap = await assetPosture(ctx.db, ctx.org!, a.id);
      const band = ap.band ? ` · ${bandLabel(ctx, ap.band)}` : '';
      lines.push(`${ap.aggregate !== null ? `<b>${ap.aggregate}</b>/100` : '—'} ${esc(a.name)} [${esc(a.type)}]${band} <code>${esc(a.id.slice(0, 12))}</code>`);
    }
    if (applicable.length > 20) lines.push(`  … ${esc(t('và', 'and'))} ${applicable.length - 20} ${esc(t('tài sản khác', 'more assets'))}`);
    const backRow = await navRow(ctx, { screen: 'posture' });
    const rows: TgButton[][] = [backRow];
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const postureCmd: TgCommand = {
  name: 'posture', aliases: ['chiso', 'index'], action: 'posture.read',
  description: { vi: 'Chỉ số an ninh (Posture Index)', en: 'Security Posture Index' },
  async handle(ctx) { await menu(ctx, 'posture'); },
};

export const POSTURE_COMMANDS: TgCommand[] = [postureCmd];
export const POSTURE_ACTIONS: TgAction[] = [];
export const POSTURE_SCREENS: TgScreen[] = [postureScreen, postureCategoriesScreen, postureAssetsScreen];