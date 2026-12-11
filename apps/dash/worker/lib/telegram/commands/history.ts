// History screen for Telegram bot - shows exported reports, running tasks, scan history
import type { Env, OrgContext, SessionUser } from '../../types';
import type { TgCtx, TgButton, TgScreen } from '../types';
import { api } from './api';
import { esc, b } from '../render';
import { screenButton, navRow } from '../ui';
import { pager } from './assets';
import { parseJson } from '../../util';
import { can } from '../../rbac';

export const historyScreen: TgScreen = {
  name: 'history', action: 'scan.read',
  async render(ctx: TgCtx, args: Record<string, unknown>) {
    const tab = (args.tab as 'reports' | 'tasks' | 'scans') || 'reports';
    const page = Math.max(1, Number(args.page) || 1);
    const size = 8;

    const tabs = [
      { key: 'reports', label: ctx.t('📄 Báo cáo đã xuất', '📄 Exported Reports') },
      { key: 'tasks', label: ctx.t('⚙️ Nhiệm vụ đang chạy', '⚙️ Running Tasks') },
      { key: 'scans', label: ctx.t('📋 Lịch sử quét', '📋 Scan History') },
    ];

    const tabButtons = await Promise.all(tabs.map(t =>
      screenButton(ctx, t.key === tab ? `✅ ${t.label}` : t.label, 'history', { tab: t.key })
    ));

    let html = '';
    let rows: TgButton[][] = [tabButtons];

    if (tab === 'reports') {
      // Get exported reports from reports table and telegram_report_jobs
      const r = await api<{ items: any[]; total: number }>(ctx, 'GET', `/reports?size=${size}&page=${page}`);
      if (!r.ok) {
        html = esc(ctx.t('Không thể tải báo cáo', 'Cannot load reports'));
      } else if (!r.body.items.length) {
        html = esc(ctx.t('Chưa có báo cáo nào được xuất.', 'No exported reports yet.'));
      } else {
        html = `📄 ${b(ctx.t('Báo cáo đã xuất', 'Exported Reports'))} (${r.body.total})\n\n`;
        for (const item of r.body.items) {
          const kindLabel = item.kind === 'EXECUTIVE' ? ctx.t('Điều hành', 'Executive') : ctx.t('Kỹ thuật', 'Technical');
          const statusIcon = item.status === 'SENT' ? '✅' : item.status === 'FAILED' ? '❌' : '⏳';
          html += `${statusIcon} ${esc(item.id.slice(0,8))} · ${kindLabel} · ${esc(item.format)} · ${item.created_at.slice(0,16).replace('T',' ')}\n`;
          rows.push([await screenButton(ctx, `📥 ${ctx.t('Tải lại', 'Download')} · ${esc(item.id.slice(0,12))}`, 'report.download', { id: item.id })]);
        }
        const pg = await pager(ctx, 'history', { tab }, page, r.body.total);
        if (pg.length) rows.push(pg);
      }
    } else if (tab === 'tasks') {
      // Get running scan runs + batches + report jobs
      const [runsRes, batchesRes, jobsRes] = await Promise.all([
        api<{ items: any[]; total: number }>(ctx, 'GET', `/scans?status=QUEUED,RUNNING&size=10`),
        api<{ items: any[]; total: number }>(ctx, 'GET', `/scan-batches?status=QUEUED,RUNNING&size=10`),
        ctx.db.prepare(`SELECT * FROM telegram_report_jobs WHERE chat_ref = ? AND status IN ('QUEUED','RUNNING') ORDER BY created_at DESC LIMIT 10`).bind(ctx.chatRef).all()
      ]);

      const runningRuns = runsRes.ok ? runsRes.body.items : [];
      const runningBatches = batchesRes.ok ? batchesRes.body.items : [];
      const runningJobs: Array<{ request: string; stage: string; attempts: number }> = (jobsRes.results || []) as Array<{ request: string; stage: string; attempts: number }>;

      if (!runningRuns.length && !runningBatches.length && !runningJobs.length) {
        html = esc(ctx.t('Không có nhiệm vụ nào đang chạy.', 'No running tasks.'));
      } else {
        html = `⚙️ ${b(ctx.t('Nhiệm vụ đang chạy', 'Running Tasks'))}\n\n`;

        if (runningRuns.length) {
          html += `🔍 ${b(ctx.t('Quét đơn lẻ', 'Single Scans'))}:\n`;
          for (const run of runningRuns) {
            const progress = run.jobs?.filter((j: any) => j.status === 'SUCCEEDED').length || 0;
            const total = run.jobs?.length || 0;
            html += `• ${esc(run.asset_name ?? run.asset_id)} · ${run.profile_id} · ${progress}/${total} ${ctx.t('engine', 'engines')}\n`;
            rows.push([await screenButton(ctx, `👁 ${ctx.t('Xem', 'View')} · ${esc(run.asset_name ?? run.asset_id).slice(0,20)}`, 'run', { id: run.id })]);
          }
        }

        if (runningBatches.length) {
          html += `\n📦 ${b(ctx.t('Quét hàng loạt', 'Batch Scans'))}:\n`;
          for (const batch of runningBatches) {
            const done = batch.items?.filter((x: any) => x.run_id).length || 0;
            html += `• ${batch.profile_id} · ${done}/${batch.total} ${ctx.t('tài sản', 'assets')}\n`;
            rows.push([await screenButton(ctx, `👁 ${ctx.t('Xem', 'View')} · ${batch.id.slice(0,12)}`, 'batch', { id: batch.id })]);
          }
        }

        if (runningJobs.length) {
          html += `\n📄 ${b(ctx.t('Xuất báo cáo', 'Report Exports'))}:\n`;
          for (const job of runningJobs) {
            const req = parseJson<{ kind: string }>(job.request, { kind: '?' });
            const stage = job.stage;
            html += `• ${req.kind} · ${stage} · ${job.attempts} ${ctx.t('lần thử', 'attempts')}\n`;
          }
        }
      }
    } else if (tab === 'scans') {
      // Get completed scan runs
      const r = await api<{ items: any[]; total: number }>(ctx, 'GET', `/scans?status=SUCCEEDED,PARTIAL,FAILED,CANCELLED&size=${size}&page=${page}`);
      if (!r.ok) {
        html = esc(ctx.t('Không thể tải lịch sử quét', 'Cannot load scan history'));
      } else if (!r.body.items.length) {
        html = esc(ctx.t('Chưa có lịch sử quét.', 'No scan history yet.'));
      } else {
        html = `📋 ${b(ctx.t('Lịch sử quét', 'Scan History'))} (${r.body.total})\n\n`;
        for (const run of r.body.items) {
          const statusIcon = run.status === 'SUCCEEDED' ? '✅' : run.status === 'PARTIAL' ? '⚠️' : run.status === 'FAILED' ? '❌' : '⛔';
          const findings = run.findings?.detected || 0;
          html += `${statusIcon} ${esc(run.asset_name ?? run.asset_id)} · ${run.profile_id} · ${findings} ${ctx.t('lỗ hổng', 'findings')}\n`;
          html += `  ${run.created_at.slice(0,16).replace('T',' ')} → ${run.finished_at?.slice(11,16) || '...'}\n`;
          rows.push([await screenButton(ctx, `👁 ${ctx.t('Chi tiết', 'Details')} · ${esc(run.asset_name ?? run.asset_id).slice(0,20)}`, 'run', { id: run.id })]);
        }
        const pg = await pager(ctx, 'history', { tab }, page, r.body.total);
        if (pg.length) rows.push(pg);
      }
    }

    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html, buttons: rows };
  },
};

// Register the screen
export const historyScreens = [historyScreen];