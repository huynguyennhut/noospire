import { enqueueReport } from '../report-jobs';
import { b, esc, type TgButton } from '../render';
import { button, menu, navRow } from '../ui';
import type { TgAction, TgCommand, TgScreen } from '../types';
import { api, errText, findAsset } from './api';

export const reportScreen: TgScreen = {
  name: 'report', action: 'report.export',
  async render(ctx, args) {
    let projectId: string | null = null;
    let label = esc(ctx.orgName);
    if (typeof args.asset_id === 'string') {
      const a = await api<{ project_id: string; project_name: string; name: string }>(ctx, 'GET', `/assets/${encodeURIComponent(args.asset_id)}`);
      if (!a.ok) return { html: esc(errText(ctx, a.code)), buttons: [await navRow(ctx)] };
      projectId = a.body.project_id;
      label = esc(a.body.name);
    }
    const back = typeof args.asset_id === 'string' ? { screen: 'asset', args: { id: args.asset_id } } : { screen: 'overview' };
    const rows: TgButton[][] = [
      [await button(ctx, ctx.t('📊 Báo cáo điều hành (PDF)', '📊 Executive report (PDF)'), 'report.send', { kind: 'EXECUTIVE', project_id: projectId, asset_id: args.asset_id, run_id: args.run_id }, { singleUse: true })],
      [await button(ctx, ctx.t('🔧 Báo cáo kỹ thuật (PDF)', '🔧 Technical report (PDF)'), 'report.send', { kind: 'TECHNICAL', project_id: projectId, asset_id: args.asset_id, run_id: args.run_id }, { singleUse: true })],
      await navRow(ctx, back),
    ];
    return { html: `📄 ${b(ctx.t('Báo cáo PDF', 'PDF report'))}\n${label}\n${esc(ctx.t('Báo cáo được tạo và gửi vào cuộc trò chuyện này.', 'The report is generated and sent to this chat.'))}`, buttons: rows };
  },
};

export const reportSend: TgAction = {
  name: 'report.send', action: 'report.export', write: true,
  async handle(ctx, args) {
    const request = { kind: args.kind === 'TECHNICAL' ? 'TECHNICAL' as const : 'EXECUTIVE' as const,
      filters: { ...(typeof args.project_id === 'string' ? { project_id: args.project_id } : {}),
        ...(typeof args.asset_id === 'string' ? { asset_id: args.asset_id } : {}),
        ...(typeof args.run_id === 'string' ? { run_id: args.run_id } : {}) } };
    const jobId = await enqueueReport(ctx, request);
    await ctx.edit(`📄 ${esc(ctx.t('Đã nhận yêu cầu báo cáo. Tiến độ sẽ cập nhật tại đây.', 'Report request saved. Progress will update here.'))}\n<code>${esc(jobId)}</code>`, []);
  },
};

export const reportCmd: TgCommand = {
  name: 'report', aliases: ['baocao'], action: 'report.export',
  description: { vi: 'Tạo báo cáo PDF: /report [tài sản]', en: 'PDF report: /report [asset]' },
  async handle(ctx) {
    const ref = ctx.args.join(' ');
    if (ref) {
      const a = await findAsset(ctx, ref);
      if (!a) { await ctx.reply(esc(ctx.t('Không tìm thấy tài sản phù hợp.', 'No matching asset.'))); return; }
      await menu(ctx, 'report', { asset_id: a.id });
      return;
    }
    await menu(ctx, 'report');
  },
};
