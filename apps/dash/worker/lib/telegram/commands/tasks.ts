// Telegram /tasks command and screens for remediation tasks (S4).
import type { TgAction, TgButton, TgCommand, TgCtx, TgScreen } from '../types';
import { esc, b, code } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import { errText, short } from './api';
import { loadTask, patchTask, taskDetail, settleRechecks } from '../../remediation';
import { projectFilter } from '../../rbac';
import type { TaskRow } from '../../remediation';

interface TaskFinding {
  id: string;
  title: string;
  severity: string;
  status: string;
  engine_id: string | null;
  verification_status: string;
  due_at: string | null;
  cve: string | null;
  kev: boolean;
  asset_id: string | null;
  asset_name: string | null;
  open: boolean;
}

interface TaskNote {
  id: string;
  author: string;
  body: string;
  at: string;
}

interface TaskDetailResult {
  id: string;
  project_id: string;
  asset_id: string | null;
  asset_name: string | null;
  kind: 'REMEDIATION' | 'CHECK_REQUEST';
  title: string;
  status: string;
  assignee: { id: string; name: string | null } | null;
  created_by: { id: string; name: string | null };
  due_at: string | null;
  overdue: boolean;
  recheck: { run_id: string; finding_id: string; engine_id: string | null; requested_at: string | null; result: string | null; finished_at: string | null } | null;
  finding_count: number | undefined;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  findings: TaskFinding[];
  notes: TaskNote[];
}

const STATUSES = ['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;
const PRIORITIES = ['🔴', '🟠', '🟡', '🟢']; // CRITICAL, HIGH, MEDIUM, LOW/INFO

async function loadTasks(ctx: TgCtx, status?: string): Promise<TaskRow[]> {
  const org = ctx.org!;
  const pf = projectFilter(org, 't.project_id');
  return (await ctx.db.prepare(
    `SELECT t.* FROM remediation_tasks t WHERE t.org_id = ? AND ${pf.sql} ${status ? 'AND t.status = ?' : ''} ORDER BY t.created_at DESC LIMIT 20`,
  ).bind(org.orgId, ...pf.binds, ...(status ? [status] : [])).all<TaskRow>()).results;
}

function statusBadge(ctx: TgCtx, status: string): string {
  const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
  switch (status) {
    case 'OPEN': return t('🟢 Mở', '🟢 Open');
    case 'IN_PROGRESS': return t('🟠 Đang xử lý', '🟠 In progress');
    case 'RECHECK_PENDING': return t('🔁 Chờ kiểm tra lại', '🔁 Re-check pending');
    case 'DONE': return t('✅ Xong', '✅ Done');
    case 'CANCELLED': return t('⚪ Hủy', '⚪ Cancelled');
    default: return status;
  }
}

function kindIcon(kind: string): string {
  return kind === 'CHECK_REQUEST' ? '🔍' : '🔧';
}

export const tasksScreen: TgScreen = {
  name: 'tasks', action: 'task.read',
  async render(ctx, args) {
    await settleRechecks(ctx.db, { orgId: ctx.org!.orgId, limit: 10 });
    const tasks = await loadTasks(ctx, [...STATUSES, 'RECHECK_PENDING'].find((s) => s === args.status));
    const lines = [`📋 ${b(ctx.t('Việc khắc phục', 'Remediation tasks'))} · ${esc(ctx.orgName)}`, ''];
    if (!tasks.length) {
      lines.push(esc(ctx.t('Chưa có việc nào.', 'No tasks yet.')));
    } else {
      for (const t of tasks) {
        const due = t.due_at ? ` · 📅 ${esc(t.due_at.slice(0, 16).replace('T', ' '))}` : '';
        lines.push(`${kindIcon(t.kind)} ${b(statusBadge(ctx, t.status))} ${esc(short(t.title, 60))}${due} · <code>${esc(t.id.slice(0, 16))}</code>`);
      }
    }
    const rows: TgButton[][] = [];
    for (const t of tasks.slice(0, 8)) rows.push([await screenButton(ctx, `${kindIcon(t.kind)} ${short(t.title, 40)}`, 'task', { id: t.id })]);
    rows.push([
      await screenButton(ctx, ctx.t('🟢 Mở', '🟢 Open'), 'tasks', { status: 'OPEN' }),
      await screenButton(ctx, ctx.t('🟠 Đang xử lý', '🟠 In progress'), 'tasks', { status: 'IN_PROGRESS' }),
    ]);
    rows.push([
      await screenButton(ctx, ctx.t('✅ Xong', '✅ Done'), 'tasks', { status: 'DONE' }),
      await screenButton(ctx, ctx.t('⚪ Hủy', '⚪ Cancelled'), 'tasks', { status: 'CANCELLED' }),
    ]);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const taskScreen: TgScreen = {
  name: 'task', action: 'task.read',
  async render(ctx, args) {
    await settleRechecks(ctx.db, { orgId: ctx.org!.orgId, limit: 10 });
    const task = (await taskDetail(ctx.db, ctx.org!, String(args.id ?? ''))) as TaskDetailResult;
    if (!task) return { html: esc(errText(ctx, 'not_found')), buttons: [await navRow(ctx, { screen: 'tasks' })] };
    const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
    const lines = [
      `${kindIcon(task.kind)} ${b(statusBadge(ctx, task.status))} ${esc(task.title)}`,
      `<code>${esc(task.id)}</code>`,
      `📁 ${esc(t('Dự án', 'Project'))}: ${esc(task.project_id)}`,
      task.asset_name ? `🌐 ${esc(t('Tài sản', 'Asset'))}: ${esc(task.asset_name)}` : null,
      task.assignee ? `${t('Người xử lý', 'Assignee')}: ${esc(task.assignee.name ?? task.assignee.id)}` : null,
      task.due_at ? `${t('Hạn', 'Due')}: ${esc(task.due_at.slice(0, 16).replace('T', ' '))}${task.overdue ? ` ${t('⚠️ Quá hạn', '⚠️ Overdue')}` : ''}` : null,
      task.recheck ? `🔁 ${t('Kiểm tra lại', 'Re-check')}: ${esc(task.recheck.run_id)} · ${task.recheck.result ?? t('Đang chờ', 'Pending')}` : null,
      '',
      b(t('Lỗ hổng liên quan:', 'Related findings:')),
    ];
    if (!task.findings.length) lines.push(t('— không có', '— none'));
    for (const f of task.findings.slice(0, 8)) {
      const sev = f.severity;
      const kev = f.kev ? ' 🎯' : '';
      lines.push(`  ${PRIORITIES['CRITICAL HIGH MEDIUM LOW INFO'.split(' ').indexOf(sev) ?? 3]} ${esc(f.title.slice(0, 50))} [${esc(sev)}]${kev} <code>${esc(f.id.slice(0, 12))}</code>`);
    }
    if (task.notes.length) {
      lines.push('', b(t('Ghi chú gần đây:', 'Recent notes:')));
      for (const n of task.notes.slice(-3)) {
        lines.push(`  ${esc(n.author)} · ${esc(n.at.slice(0, 16).replace('T', ' '))}: ${esc(short(n.body, 80))}`);
      }
    }
    const rows: TgButton[][] = [];
    if (ctx.can('task.work')) {
      if (task.status === 'OPEN') rows.push([await button(ctx, t('🟠 Bắt đầu', '🟠 Start'), 'task.status', { id: task.id, status: 'IN_PROGRESS' }, { singleUse: true })]);
      if (task.status === 'IN_PROGRESS') rows.push([await button(ctx, t('✅ Hoàn tất', '✅ Complete'), 'task.status', { id: task.id, status: 'DONE' }, { singleUse: true })]);
      if (task.status !== 'DONE' && task.status !== 'CANCELLED') rows.push([await button(ctx, t('⚪ Hủy', '⚪ Cancel'), 'task.status', { id: task.id, status: 'CANCELLED' }, { singleUse: true })]);
      if (task.recheck && task.recheck.result === 'STILL_PRESENT') rows.push([await screenButton(ctx, t('🔁 Kiểm tra lại', '🔁 Re-check'), 'task.recheck', { id: task.id })]);
    }
    if (ctx.can('task.manage')) {
      rows.push([await screenButton(ctx, t('✏️ Sửa', '✏️ Edit'), 'tasks.edit', { id: task.id })]);
    }
    rows.push(await navRow(ctx, { screen: 'tasks' }));
    return { html: lines.filter(Boolean).join('\n'), buttons: rows };
  },
};

export const taskStatusAction: TgAction = {
  name: 'task.status', action: 'task.work', write: true,
  async handle(ctx, args) {
    const id = String(args.id ?? '');
    const status = String(args.status ?? '');
    if (!STATUSES.includes(status as typeof STATUSES[number])) return;
    // Same rules as the dash: project scope, assignee-or-manager, audit, closing dates.
    const task = await loadTask(ctx.db, ctx.org!, id);
    await patchTask(ctx.db, ctx.org!, ctx.user!, task, { status: status as 'OPEN' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED' });
    await ctx.audit('telegram.task_status', { id, status });
    await menu(ctx, 'task', { id });
  },
};

export const tasksEditScreen: TgScreen = {
  name: 'tasks.edit', action: 'task.manage',
  async render(ctx, args) {
    const task = (await taskDetail(ctx.db, ctx.org!, String(args.id ?? ''))) as TaskDetailResult;
    if (!task) return { html: esc(errText(ctx, 'not_found')), buttons: [await navRow(ctx, { screen: 'tasks' })] };
    const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
    const lines = [
      `✏️ ${b(t('Sửa việc', 'Edit task'))}: ${esc(task.title)}`,
      `<code>${esc(task.id)}</code>`,
      '',
      t('Gửi trạng thái mới, người xử lý hoặc hạn chót qua nút bên dưới.', 'Send new status, assignee or due date via the buttons below.'),
    ];
    const rows: TgButton[][] = [];
    for (const s of STATUSES) {
      if (s !== task.status) rows.push([await button(ctx, statusBadge(ctx, s), 'task.status', { id: task.id, status: s }, { singleUse: true })]);
    }
    rows.push(await navRow(ctx, { screen: 'task', args: { id: task.id } }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const taskRecheckScreen: TgScreen = {
  name: 'task.recheck', action: 'scan.run',
  async render(ctx, args) {
    const task = (await taskDetail(ctx.db, ctx.org!, String(args.id ?? ''))) as TaskDetailResult;
    if (!task) return { html: esc(errText(ctx, 'not_found')), buttons: [await navRow(ctx, { screen: 'tasks' })] };
    const t = (vi: string, en: string) => ctx.lang === 'en' ? en : vi;
    const lines = [
      `🔁 ${b(t('Yêu cầu kiểm tra lại', 'Request re-check'))}`,
      `📋 ${esc(task.title)}`,
      `<code>${esc(task.id)}</code>`,
      '',
      t('Chọn một lỗ hổng từ việc để yêu cầu kiểm tra lại (quét lại bằng engine gốc).', 'Pick a finding from this task to request a re-check (rescan with the original engine).'),
    ];
    const rows = [];
    for (const f of task.findings.filter((x) => x.open).slice(0, 8)) {
      const sev = f.severity;
      const pri = PRIORITIES['CRITICAL HIGH MEDIUM LOW INFO'.split(' ').indexOf(sev) ?? 3];
      rows.push([await screenButton(ctx, `${pri} ${esc(short(f.title, 40))} [${esc(sev)}]`, 'recheck', { id: f.id })]);
    }
    rows.push(await navRow(ctx, { screen: 'task', args: { id: task.id } }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const tasksCmd: TgCommand = {
  name: 'tasks', aliases: ['viec', 'task'], action: 'task.read',
  description: { vi: 'Việc khắc phục & yêu cầu kiểm tra lại', en: 'Remediation tasks & re-check requests' },
  async handle(ctx) { await menu(ctx, 'tasks'); },
};

export const TASKS_COMMANDS: TgCommand[] = [tasksCmd];
export const TASKS_ACTIONS: TgAction[] = [taskStatusAction];
export const TASKS_SCREENS: TgScreen[] = [tasksScreen, taskScreen, tasksEditScreen, taskRecheckScreen];