// 📰 Tin bảo mật (security news) in the bot: CISA KEV advisories matched to the org's observed technologies first
// (🎯), then recent high-signal KEV entries (not matched). Data comes from the same /intel routes as the dash.
import { b, esc, type TgButton } from '../render';
import { button, navRow, screenButton } from '../ui';
import type { TgCommand, TgScreen } from '../types';
import { api, errText, safeText, short } from './api';
import { pager } from './assets';
import { menu } from '../ui';

interface Adv {
  id: string; cve: string | null; title: string | null; summary: string | null; vendor: string | null; product_name: string | null;
  kev: boolean; kev_date_added: string | null; kev_due_date: string | null; kev_ransomware: boolean; kev_action: string | null;
  epss: number | null; epss_percentile: number | null; cvss: number | null; published_at: string | null;
  matched?: boolean; match_type?: string | null; needs_verification?: boolean; asset_count?: number;
}
interface News { days: number; relevant: Adv[]; general: Adv[] }
const PAGE = 6;

const cvssIcon = (x: number | null) => (x == null ? '▫️' : x >= 9 ? '🔴' : x >= 7 ? '🟠' : x >= 4 ? '🟡' : '🟢');
const label = (a: Adv) => `${a.cve ?? a.id} · ${[a.vendor, a.product_name].filter(Boolean).join(' ') || (a.title ?? '')}`;

export const newsScreen: TgScreen = {
  name: 'news', action: 'intel.read',
  keyboardLabel: { vi: '📰 Tin bảo mật', en: '📰 Security news' },
  async render(ctx, args) {
    const days = [7, 30, 90].includes(Number(args.days)) ? Number(args.days) : 30;
    const page = Math.max(1, Number(args.page) || 1);
    const r = await api<News>(ctx, 'GET', `/intel/news?days=${days}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'main' })] };
    const all = [...r.body.relevant, ...r.body.general];
    const slice = all.slice((page - 1) * PAGE, page * PAGE);
    const lines = [
      `📰 ${b(ctx.t('Tin bảo mật mới', 'Security news'))} · ${esc(ctx.t(`${days} ngày`, `${days} days`))}`,
      esc(ctx.t('Lỗ hổng đang bị khai thác thực tế (CISA KEV). 🎯 = liên quan công nghệ đã phát hiện trên tài sản của bạn.',
        'Vulnerabilities exploited in the wild (CISA KEV). 🎯 = matches technology seen on your assets.')),
      '',
    ];
    if (r.body.relevant.length) lines.push(`🎯 ${b(ctx.t(`${r.body.relevant.length} tin liên quan tới bạn`, `${r.body.relevant.length} relevant to you`))}`);
    else lines.push(`✅ ${esc(ctx.t('Chưa có tin nào khớp với công nghệ trên tài sản của bạn.', 'Nothing matches the technology on your assets yet.'))}`);
    if (!all.length) lines.push('', esc(ctx.t('Chưa có dữ liệu tin bảo mật (nguồn cập nhật hằng ngày).', 'No security news yet (feeds update daily).')));
    lines.push('');
    for (const a of slice) {
      lines.push(`${a.matched ? '🎯' : '•'} ${a.kev_ransomware ? '☠️ ' : ''}${b(short(label(a), 70))}`);
      const meta = [a.kev_date_added ? `KEV ${a.kev_date_added}` : null, a.cvss != null ? `CVSS ${a.cvss}` : null,
        a.epss != null ? `EPSS ${(a.epss * 100).toFixed(1)}%` : null, a.matched ? ctx.t(`${a.asset_count} tài sản`, `${a.asset_count} asset(s)`) : null].filter(Boolean);
      lines.push(`   ${cvssIcon(a.cvss)} ${esc(meta.join(' · '))}`);
    }
    const rows: TgButton[][] = [];
    for (const a of slice) rows.push([await screenButton(ctx, `${a.matched ? '🎯' : '📄'} ${short(a.cve ?? a.id, 24)} — ${short(a.product_name ?? a.vendor ?? '', 26)}`, 'news.item', { id: a.id })]);
    const pg = await pager(ctx, 'news', { days }, page, all.length, PAGE);
    if (pg.length) rows.push(pg);
    rows.push(await Promise.all([7, 30, 90].map((d) => screenButton(ctx, `${d === days ? '• ' : ''}${ctx.t(`${d} ngày`, `${d}d`)}`, 'news', { days: d }))));
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const newsItemScreen: TgScreen = {
  name: 'news.item', action: 'intel.read',
  async render(ctx, args) {
    const id = String(args.id ?? '').slice(0, 80);
    const r = await api<Adv & { matches: { asset_id: string; asset_name: string; product: string; observed_version: string | null; match_type: string; finding_id: string | null }[] }>(
      ctx, 'GET', `/intel/advisories/${encodeURIComponent(id)}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'news' })] };
    const a = r.body;
    const lines = [
      `${a.kev_ransomware ? '☠️' : '🔥'} ${b(a.cve ?? a.id)}`,
      safeText(a.title ?? label(a), 200),
      '',
      `🏷 ${esc([a.vendor, a.product_name].filter(Boolean).join(' · ') || '—')}`,
      `${cvssIcon(a.cvss)} CVSS ${esc(a.cvss ?? '—')}${a.epss != null ? ` · EPSS ${esc((a.epss * 100).toFixed(1))}%` : ''}`,
    ];
    if (a.kev) lines.push(`📌 ${esc(ctx.t('CISA KEV từ', 'CISA KEV since'))} ${esc(a.kev_date_added ?? '—')}${a.kev_due_date ? ` · ${esc(ctx.t('hạn xử lý (US gov)', 'due (US gov)'))} ${esc(a.kev_due_date)}` : ''}`);
    if (a.kev_ransomware) lines.push(`☠️ ${esc(ctx.t('Đã được dùng trong chiến dịch ransomware.', 'Known to be used in ransomware campaigns.'))}`);
    if (a.summary) lines.push('', b(ctx.t('Mô tả', 'Summary')), safeText(a.summary, 700));
    if (a.kev_action) lines.push('', b(ctx.t('Hành động khuyến nghị', 'Required action')), safeText(a.kev_action, 400));
    const m = a.matches ?? [];
    lines.push('', b(ctx.t(`Tài sản của bạn bị ảnh hưởng: ${m.length}`, `Your affected assets: ${m.length}`)));
    for (const x of m.slice(0, 8)) {
      lines.push(`• ${esc(short(x.asset_name, 50))} — ${esc(x.product)}${x.observed_version ? ` ${esc(x.observed_version)}` : ''} ${x.match_type === 'VERSION'
        ? esc(ctx.t('(khớp phiên bản)', '(version match)')) : esc(ctx.t('(cần xác minh phiên bản)', '(version to verify)'))}`);
    }
    if (!m.length) lines.push(esc(ctx.t('Không thấy công nghệ này trên tài sản đã quét. Vẫn nên kiểm tra hệ thống nội bộ.', 'Not seen on scanned assets. Still check internal systems.')));
    const rows: TgButton[][] = [];
    if (ctx.can('ai.use')) rows.push([await button(ctx, ctx.t('✨ Hỏi AI: tôi cần làm gì?', '✨ Ask AI: what should I do?'), 'ai.ask',
      { q: ctx.t(`Lỗ hổng ${a.cve ?? a.id} (${a.product_name ?? ''}) ảnh hưởng gì tới doanh nghiệp tôi và cần làm gì?`, `How does ${a.cve ?? a.id} (${a.product_name ?? ''}) affect my organization and what should I do?`) })]);
    for (const x of m.filter((y) => y.finding_id).slice(0, 3)) rows.push([await screenButton(ctx, `🚨 ${short(x.asset_name, 40)}`, 'finding', { id: x.finding_id })]);
    rows.push(await navRow(ctx, { screen: 'news' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const newsCmd: TgCommand = {
  name: 'news', aliases: ['tin', 'tinbaomat', 'intel'], action: 'intel.read',
  description: { vi: '📰 Tin bảo mật mới (lỗ hổng đang bị khai thác)', en: '📰 Security news (exploited vulnerabilities)' },
  async handle(ctx) { await menu(ctx, 'news', ctx.args[0] && /^\d+$/.test(ctx.args[0]) ? { days: Number(ctx.args[0]) } : {}); },
};
