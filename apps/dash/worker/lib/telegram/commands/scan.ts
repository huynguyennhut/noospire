// Event-driven scan cards, with cron recovery and durable automatic report delivery.
import { enqueueReport } from '../report-jobs';
import { redact } from '../../redact';
import { CONSENT_TEXT, CONSENT_TEXT_VERSION, createRun, type ProfileRow } from '../../orchestrator';
import type { Env } from '../../types';
import { now, parseJson, randomToken } from '../../util';
import { b, esc, tgEdit, type TgButton } from '../render';
import { openSecret } from '../../channels';
import { memberContext, type TgChatRow } from '../link';
import { can } from '../../rbac';
import { button, menu, navRow, screenButton } from '../ui';
import type { Lang, TgAction, TgCommand, TgCtx, TgScreen } from '../types';
import { api, codeOf, errText, findAsset, SEV_ICON, short } from './api';
import { pager, scannable, statusLine } from './assets';

export const TG_SCANS_PER_HOUR = 5;
export const WATCH_TTL_H = 12;
const PROFILES = ['QUICK', 'STANDARD', 'ADVANCED'] as const;
const PROFILE_WORDS: Record<string, string> = {
  quick: 'QUICK', nhanh: 'QUICK', standard: 'STANDARD', chuan: 'STANDARD', 'chuẩn': 'STANDARD', advanced: 'ADVANCED', nangcao: 'ADVANCED', 'nâng': 'ADVANCED',
};
const TERMINAL = new Set(['SUCCEEDED', 'PARTIAL', 'FAILED', 'DEAD', 'CANCELLED']);
const RUN_ICON: Record<string, string> = { QUEUED: '⏳', RUNNING: '🔄', SUCCEEDED: '✅', PARTIAL: '🟡', FAILED: '❌', CANCELLED: '⛔', DEAD: '❌' };

async function profileRow(ctx: TgCtx, id: string) {
  return ctx.db.prepare('SELECT * FROM scan_profiles WHERE id = ?').bind(id).first<ProfileRow>();
}
const needsConsent = (p: ProfileRow) => p.max_tier !== 'L0' || p.requires_consent === 1;

/* ---------------- 1. pick asset ---------------- */
interface AssetItem { id: string; name: string; verification_status: string; scope_status: string; type: string; identifier: string; project_id: string }

export const scanScreen: TgScreen = {
  name: 'scan', action: 'scan.run',
  keyboardLabel: { vi: '📡 Quét', en: '📡 Scan' },
  async render(ctx, args) {
    const page = Math.max(1, Number(args.page) || 1);
    const r = await api<{ items: AssetItem[] }>(ctx, 'GET', '/assets?scope_status=IN_SCOPE&size=200');
    const eligible = (r.ok ? r.body.items : []).filter(scannable);
    const slice = eligible.slice((page - 1) * 8, page * 8);
    const lines = [`📡 ${b(ctx.t('Quét — chọn tài sản', 'Scan — choose an asset'))}`,
      esc(ctx.t('Chỉ hiện tài sản đã xác minh quyền sở hữu và nằm trong phạm vi.', 'Only ownership-verified, in-scope assets are listed.'))];
    if (!eligible.length) lines.push('', esc(ctx.t('Chưa có tài sản nào quét được. Xác minh quyền sở hữu và duyệt phạm vi trong trang quản trị.',
      'No scannable assets yet. Verify ownership and approve scope in the dash.')));
    const rows: TgButton[][] = [];
    if (eligible.length && page === 1) rows.push([await screenButton(ctx, ctx.t(`🚀 Quét tất cả (${eligible.length})`, `🚀 Scan all (${eligible.length})`), 'scanall'),
      await screenButton(ctx, ctx.t('⏱ Tự động quét', '⏱ Auto-scan'), 'auto')]);
    for (const a of slice) rows.push([await screenButton(ctx, `🌐 ${short(a.name, 44)}`, 'scan.profile', { asset_id: a.id })]);
    const pg = await pager(ctx, 'scan', {}, page, eligible.length);
    if (pg.length) rows.push(pg);
    if (ctx.can('scan.read')) rows.push([await screenButton(ctx, ctx.t('📋 Lần quét gần đây', '📋 Recent scans'), 'scans')]);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

/* ---------------- 2. pick profile ---------------- */
export const profileScreen: TgScreen = {
  name: 'scan.profile', action: 'scan.run',
  async render(ctx, args) {
    const id = String(args.asset_id ?? '');
    const a = await api<AssetItem>(ctx, 'GET', `/assets/${encodeURIComponent(id)}`);
    if (!a.ok) return { html: esc(errText(ctx, a.code)), buttons: [await navRow(ctx, { screen: 'scan' })] };
    const profiles = (await ctx.db.prepare(`SELECT * FROM scan_profiles WHERE id IN ('QUICK','STANDARD','ADVANCED')`).all<ProfileRow>()).results
      .sort((x, y) => PROFILES.indexOf(x.id as typeof PROFILES[number]) - PROFILES.indexOf(y.id as typeof PROFILES[number]));
    const lines = [`📡 ${b(a.body.name)}`, statusLine(ctx, a.body), ''];
    for (const p of profiles) lines.push(`• ${b(ctx.lang === 'en' ? p.name_en : p.name_vi)} (${esc(p.max_tier)})${needsConsent(p) ? ` — ${esc(ctx.t('cần đồng ý', 'needs consent'))}` : ''}`);
    const rows: TgButton[][] = [];
    for (const p of profiles) rows.push([await screenButton(ctx, ctx.lang === 'en' ? p.name_en : p.name_vi, 'scan.confirm', { asset_id: id, profile: p.id })]);
    rows.push(await navRow(ctx, { screen: 'scan' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

/* ---------------- 3. confirmation card ---------------- */
export const confirmScreen: TgScreen = {
  name: 'scan.confirm', action: 'scan.run',
  async render(ctx, args) {
    const assetId = String(args.asset_id ?? '');
    const profileId = PROFILES.includes(args.profile as typeof PROFILES[number]) ? String(args.profile) : 'QUICK';
    const trigger = args.trigger === 'RESCAN' ? 'RESCAN' : 'MANUAL';
    const back = { screen: 'asset', args: { id: assetId } };
    const a = await api<AssetItem>(ctx, 'GET', `/assets/${encodeURIComponent(assetId)}`);
    if (!a.ok) return { html: esc(errText(ctx, a.code)), buttons: [await navRow(ctx, { screen: 'scan' })] };
    // Pre-check for a clear message; createRun re-checks everything when the button is pressed.
    const v = a.body.verification_status;
    if (v !== 'VERIFIED' && v !== 'INHERITED') return { html: `⛔ ${esc(errText(ctx, 'ownership_required'))}\n🌐 ${esc(a.body.name)}`, buttons: [await navRow(ctx, back)] };
    if (a.body.scope_status !== 'IN_SCOPE') return { html: `⛔ ${esc(errText(ctx, 'scope_required'))}\n🌐 ${esc(a.body.name)}`, buttons: [await navRow(ctx, back)] };
    const p = await profileRow(ctx, profileId);
    if (!p) return { html: esc(errText(ctx, 'validation')), buttons: [await navRow(ctx, back)] };
    const consent = needsConsent(p);
    const inProfile = parseJson<string[]>(p.engines, []);
    const engines = (Array.isArray(args.engines) ? (args.engines as unknown[]) : []).filter((e): e is string => typeof e === 'string' && inProfile.includes(e));
    const lines = [
      `📡 ${b(ctx.t('Xác nhận quét', 'Confirm scan'))}${trigger === 'RESCAN' ? ` · ${esc(ctx.t('kiểm tra lại', 're-check'))}` : ''}`,
      `🌐 ${b(a.body.name)} <code>${esc(short(a.body.identifier, 120))}</code>`,
      `⚙️ ${b(ctx.lang === 'en' ? p.name_en : p.name_vi)} (${esc(p.max_tier)})`,
      `🧩 ${esc(ctx.t('Engine', 'Engines'))}: ${engines.length ? esc(engines.join(', ')) : esc(ctx.t('tất cả trong hồ sơ', 'all in the profile'))}`,
      esc(short(ctx.lang === 'en' ? p.explain_en : p.explain_vi, 600)),
    ];
    if (consent) lines.push('', `📝 ${b(ctx.t('Điều khoản đồng ý', 'Consent'))} (${esc(CONSENT_TEXT_VERSION)})`, `<i>${esc(CONSENT_TEXT[ctx.lang])}</i>`);
    lines.push('', esc(ctx.t('Nút xác nhận dùng một lần, hết hạn sau 2 phút.', 'The confirm button works once and expires in 2 minutes.')));
    return {
      html: lines.join('\n'),
      buttons: [
        [await button(ctx, consent ? ctx.t('✅ Tôi đồng ý & quét', '✅ I consent & scan') : ctx.t('✅ Xác nhận quét', '✅ Confirm scan'), 'scan.run',
          { asset_id: assetId, profile: p.id, consent, trigger, engines }, { singleUse: true }),
        await screenButton(ctx, ctx.t('Huỷ', 'Cancel'), 'asset', { id: assetId })],
        [await screenButton(ctx, ctx.t('🧩 Chọn engine', '🧩 Choose engines'), 'engines.pick', { target: 'scan', asset_id: assetId, profile: p.id, trigger, engines })],
        await navRow(ctx, back),
      ],
    };
  },
};

/* ---------------- 4. queue ---------------- */
async function telegramScansLastHour(ctx: TgCtx): Promise<number> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const r = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE actor = ? AND action = 'telegram.scan' AND at > ?`)
    .bind(`telegram:${ctx.user!.id}`, since).first<{ n: number }>();
  return r?.n ?? 0;
}

export const runAction: TgAction = {
  name: 'scan.run', action: 'scan.run', write: true,
  async handle(ctx, args) {
    const assetId = String(args.asset_id ?? '');
    const back = await navRow(ctx, { screen: 'asset', args: { id: assetId } });
    if ((await telegramScansLastHour(ctx)) >= TG_SCANS_PER_HOUR) { await ctx.edit(`⛔ ${esc(errText(ctx, 'tg_scan_rate'))}`, [back]); return; }
    const profile = String(args.profile ?? 'QUICK');
    let run;
    try {
      ({ run } = await createRun(ctx.env, ctx.org!, ctx.user!, {
        asset_id: assetId, profile_id: profile,
        engines: Array.isArray(args.engines) && args.engines.length ? (args.engines as string[]).slice(0, 30) : undefined,
        consent: args.consent === true ? { accepted: true, text_version: CONSENT_TEXT_VERSION } : null,
      }, `tg:${randomToken(20)}`, args.trigger === 'RESCAN' ? 'RESCAN' : 'MANUAL'));
    } catch (e) {
      await ctx.edit(`⛔ ${esc(errText(ctx, codeOf(e)))}`, [back]);
      await ctx.audit('telegram.scan_refused', { asset_id: assetId, profile, code: codeOf(e) });
      return;
    }
    await ctx.audit('telegram.scan', { run_id: run.id, asset_id: assetId, profile, engines: args.engines ?? null, consent_version: args.consent === true ? CONSENT_TEXT_VERSION : null });
    const card = await runCard(ctx, run.id);
    await ctx.edit(card.html, card.buttons);
    if (ctx.messageId !== null) await addWatch(ctx, run.id, ctx.messageId, card.html);
  },
};

/* ---------------- progress / result card ---------------- */
interface RunDetail {
  id: string; asset_id: string; asset_name: string | null; profile_id: string; status: string; trigger: string; created_at: string; started_at: string | null;
  finished_at: string | null; jobs: { engine_id: string; status: string; attempts?: number; max_attempts?: number; available_at?: string; error?: string | null;
    progress?: { message?: string; percent?: number; at?: string } | null; started_at?: string | null; finished_at?: string | null }[]; summary: { skipped?: { engine_id: string; reason: string }[] };
  findings: { detected: number; verified_fixed: number; still_present: number; by_severity: Record<string, number> };
}

// Visual progress bar builder
function progressBar(percent: number, width = 10): string {
  const filled = Math.round((percent / 100) * width);
  const empty = width - filled;
  return '▰'.repeat(filled) + '▱'.repeat(empty);
}

// Format duration in human-readable format
function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

// Estimate time remaining based on current progress and elapsed time
function estimateTimeRemaining(percent: number, elapsedMs: number): string | null {
  if (percent <= 0 || percent >= 100) return null;
  const estimatedTotalMs = (elapsedMs / percent) * 100;
  const remainingMs = estimatedTotalMs - elapsedMs;
  if (remainingMs <= 0) return null;
  return formatDuration(remainingMs);
}

// Terminal-style preparation log builder
function buildTerminalLogs(x: RunDetail, ctx: TgCtx): string[] {
  const lines: string[] = [];
  const status = x.status;
  const jobs = x.jobs;
  const terminal = TERMINAL.has(status);
  const started = x.started_at ? Date.parse(x.started_at) : null;
  const created = Date.parse(x.created_at);
  const nowMs = terminal && x.finished_at ? Date.parse(x.finished_at) : Date.now();

  // Phase 1: Queue & Prepare
  const queuedJobs = jobs.filter(j => j.status === 'QUEUED').length;
  const leasedJobs = jobs.filter(j => j.status === 'LEASED').length;
  const runningJob = jobs.find(j => j.status === 'LEASED');
  const finishedJobs = jobs.filter(j => TERMINAL.has(j.status)).length;

  lines.push('<b>📋 Terminal Log — Scan Preparation</b>');
  lines.push('');

  // Queue phase
  if (status === 'QUEUED' || status === 'RUNNING') {
    lines.push(`[${new Date(created).toISOString().slice(11, 19)}] ✅ Scan queued — profile: ${x.profile_id}, trigger: ${x.trigger}`);
    lines.push(`[${new Date(created).toISOString().slice(11, 19)}] 🔍 Checking asset ownership & scope...`);
    lines.push(`[${new Date(created).toISOString().slice(11, 19)}] ✓ Asset verified & in-scope`);
  }

  // Engine selection phase
  if (status === 'QUEUED' || status === 'RUNNING') {
    const engines = jobs.map(j => j.engine_id).join(', ');
    lines.push(`[${started ? new Date(started).toISOString().slice(11, 19) : new Date(created).toISOString().slice(11, 19)}] ⚙️ Engines selected: ${engines}`);
  }

  // Lease/Worker assignment phase
  if (leasedJobs > 0 || finishedJobs > 0) {
    lines.push(`[${started ? new Date(started).toISOString().slice(11, 19) : new Date(nowMs).toISOString().slice(11, 19)}] 📦 Worker lease acquired for ${leasedJobs + finishedJobs}/${jobs.length} engines`);
  }

  // Per-engine detailed logs
  if (status === 'RUNNING' || terminal) {
    lines.push('');
    lines.push('<b>🔄 Engine Execution Logs</b>');
    lines.push('');

    for (const j of jobs.slice(0, 8)) {
      const statusLabel = j.status === 'QUEUED' ? '⏳ Queued' :
        j.status === 'LEASED' ? '🔄 Running' :
        j.status === 'SUCCEEDED' ? '✅ Done' :
        j.status === 'FAILED' ? '❌ Failed' :
        j.status === 'DEAD' ? '💀 Exhausted' :
        j.status === 'CANCELLED' ? '🛑 Cancelled' : j.status;

      const attemptInfo = j.attempts ? ` (attempt ${j.attempts}/${j.max_attempts ?? '?'})` : '';
      const startedStr = j.started_at ? ` · started ${new Date(j.started_at).toISOString().slice(11, 19)}` : '';
      const finishedStr = j.finished_at ? ` · finished ${new Date(j.finished_at).toISOString().slice(11, 19)}` : '';

      lines.push(`[${j.started_at ? new Date(j.started_at).toISOString().slice(11, 19) : new Date(created).toISOString().slice(11, 19)}] ${statusLabel} · ${j.engine_id}${attemptInfo}${startedStr}${finishedStr}`);

      if (j.progress && j.status === 'LEASED') {
        const msg = redact(j.progress.message ?? '', 120);
        const pct = typeof j.progress.percent === 'number' ? ` · ${j.progress.percent}%` : '';
        lines.push(`  └─ ${msg}${pct}`);
      }
      if (j.error) {
        lines.push(`  └─ ⚠️ ${redact(j.error, 120)}`);
      }
    }

    if (jobs.length > 8) {
      lines.push(`  … and ${jobs.length - 8} more engines`);
    }
  }

  if (terminal) {
    lines.push('');
    lines.push('<b>✅ Scan Completed</b>');
    const endTime = x.finished_at ? new Date(x.finished_at).toISOString().slice(11, 19) : new Date(nowMs).toISOString().slice(11, 19);
    lines.push(`[${endTime}] 📊 Results: ${x.findings.detected} findings (${Object.entries(x.findings.by_severity).filter(([,n])=>n>0).map(([s,n])=>`${s}:${n}`).join(', ') || 'none'})`);
    if (x.findings.verified_fixed) lines.push(`[${endTime}] ✅ Verified fixed: ${x.findings.verified_fixed}`);
    const failedEngines = jobs.filter(j => j.status === 'FAILED' || j.status === 'DEAD').map(j => j.engine_id);
    if (failedEngines.length) lines.push(`[${endTime}] ⚠️ Failed engines: ${failedEngines.join(', ')}`);
  }

  return lines;
}

export async function runCard(ctx: TgCtx, runId: string): Promise<{ html: string; buttons: TgButton[][]; status: string | null }> {
  const r = await api<RunDetail>(ctx, 'GET', `/scans/${encodeURIComponent(runId)}`);
  if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'scans' })], status: null };
  const x = r.body;
  const done = x.jobs.filter((j) => TERMINAL.has(j.status)).length;
  const total = x.jobs.length;
  const terminal = TERMINAL.has(x.status);

  // Calculate overall progress percentage
  let overallPercent = 0;
  if (total > 0) {
    // Weight: completed jobs count fully, running job counts by its progress, queued jobs count as 0
    let weightedDone = done;
    const runningJob = x.jobs.find((j) => j.status === 'LEASED');
    if (runningJob && typeof runningJob.progress?.percent === 'number') {
      weightedDone += runningJob.progress.percent / 100;
    }
    overallPercent = Math.round((weightedDone / total) * 100);
  }

  const bar = total ? `${progressBar(overallPercent)} ${overallPercent}% (${done}/${total} ${esc(ctx.t('engine đã kết thúc', 'engines finished'))})` : '';

  // Calculate elapsed time
  const createdAt = Date.parse(x.created_at);
  const finishedAt = x.finished_at ? Date.parse(x.finished_at) : Date.now();
  const elapsedMs = finishedAt - createdAt;
  const elapsed = formatDuration(elapsedMs);

  // Estimate time remaining for non-terminal scans
  const eta = !terminal && overallPercent > 0 ? estimateTimeRemaining(overallPercent, elapsedMs) : null;

  const statusLabel = terminal ? ctx.t('Kết quả quét', 'Scan result') : ctx.t('Đang quét', 'Scan in progress');
  const statusIcon = RUN_ICON[x.status] ?? '•';

  // Build terminal-style preparation & execution logs
  const terminalLogs = buildTerminalLogs(x, ctx);

  const lines = [
    `${statusIcon} ${b(statusLabel)} · ${esc(x.status)}${!terminal && overallPercent > 0 ? ` · ${overallPercent}%` : ''}`,
    `🌐 ${b(x.asset_name ?? x.asset_id)} · ⚙️ ${esc(x.profile_id)}${x.trigger === 'RESCAN' ? ` · ${esc(ctx.t('kiểm tra lại', 're-check'))}` : ''}`,
    `🕒 ${esc(x.created_at.slice(0, 16).replace('T', ' '))} UTC${x.finished_at ? ` → ${esc(x.finished_at.slice(11, 16))}` : ''}`,
    '',
    ...terminalLogs,
  ];

  if (bar) lines.push(bar);
  lines.push(`⏱ ${elapsed}${!terminal && eta ? ` · ⏳ ETA: ${eta}` : ''}`);

  if (!terminal) {
    lines.push(esc(ctx.t('Tự cập nhật theo engine; cron kiểm tra lại mỗi phút.', 'Updates on engine events; cron checks every minute.')));
  }

  const rows: TgButton[][] = [];
  if (!terminal) {
    const r1 = [await screenButton(ctx, ctx.t('🔄 Làm mới', '🔄 Refresh'), 'run', { id: x.id })];
    if (ctx.can('scan.cancel')) r1.push(await screenButton(ctx, ctx.t('⛔ Huỷ quét', '⛔ Cancel scan'), 'run.cancel', { id: x.id }));
    rows.push(r1);
  } else if (ctx.can('finding.read')) {
    rows.push([await screenButton(ctx, ctx.t('🚨 Lỗ hổng của tài sản', '🚨 Asset findings'), 'findings', { asset_id: x.asset_id })]);
  }
  if (terminal && ctx.can('report.export')) rows.push([await screenButton(ctx, ctx.t('📄 Báo cáo lần quét', '📄 Scan report'), 'report', { asset_id: x.asset_id, run_id: x.id })]);
  rows.push(await navRow(ctx, { screen: 'scans' }));
  return { html: lines.join('\n'), buttons: rows, status: x.status };
}

export const runScreen: TgScreen = {
  name: 'run', action: 'scan.read',
  async render(ctx, args) { const c = await runCard(ctx, String(args.id ?? '')); return { html: c.html, buttons: c.buttons }; },
};

/* ---------------- scans list + cancel ---------------- */
export const scansScreen: TgScreen = {
  name: 'scans', action: 'scan.read',
  async render(ctx, args) {
    const page = Math.max(1, Number(args.page) || 1);
    const r = await api<{ items: RunDetail[]; total: number }>(ctx, 'GET', `/scans?size=8&page=${page}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'main' })] };
    const lines = [`📋 ${b(ctx.t('Lần quét gần đây', 'Recent scans'))} (${r.body.total})`];
    if (!r.body.items.length) lines.push(esc(ctx.t('Chưa có lần quét nào.', 'No scans yet.')));
    const rows: TgButton[][] = [];
    for (const x of r.body.items) {
      rows.push([await screenButton(ctx, `${RUN_ICON[x.status] ?? '•'} ${short(x.asset_name ?? x.asset_id, 26)} · ${x.profile_id} · ${x.created_at.slice(5, 16).replace('T', ' ')}`, 'run', { id: x.id })]);
    }
    const pg = await pager(ctx, 'scans', {}, page, r.body.total);
    if (pg.length) rows.push(pg);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const cancelScreen: TgScreen = {
  name: 'run.cancel', action: 'scan.cancel',
  async render(ctx, args) {
    const id = String(args.id ?? '');
    const r = await api<RunDetail>(ctx, 'GET', `/scans/${encodeURIComponent(id)}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'scans' })] };
    if (TERMINAL.has(r.body.status)) return { html: esc(ctx.t('Lần quét đã kết thúc.', 'The scan has already finished.')), buttons: [await navRow(ctx, { screen: 'run', args: { id } })] };
    return {
      html: `⛔ ${b(ctx.t('Huỷ lần quét này?', 'Cancel this scan?'))}\n🌐 ${esc(r.body.asset_name ?? r.body.asset_id)} · ${esc(r.body.profile_id)} · ${esc(r.body.status)}`,
      buttons: [[await button(ctx, ctx.t('⛔ Xác nhận huỷ', '⛔ Confirm cancel'), 'scan.cancel', { id }, { singleUse: true }),
        await screenButton(ctx, ctx.t('Không', 'No'), 'run', { id })], await navRow(ctx, { screen: 'scans' })],
    };
  },
};

export const cancelAction: TgAction = {
  name: 'scan.cancel', action: 'scan.cancel', write: true,
  async handle(ctx, args) {
    const id = String(args.id ?? '');
    const r = await api(ctx, 'POST', `/scans/${encodeURIComponent(id)}/cancel`);
    if (!r.ok) { await ctx.edit(esc(errText(ctx, r.code)), [await navRow(ctx, { screen: 'run', args: { id } })]); return; }
    await ctx.audit('telegram.scan_cancel', { run_id: id });
    await menu(ctx, 'run', { id });
  },
};

/* ---------------- re-check a finding ---------------- */
/** Re-scans the finding's asset with the lightest profile containing the engine that found it (all gates apply). */
export const recheckScreen: TgScreen = {
  name: 'recheck', action: 'scan.run',
  async render(ctx, args) {
    const id = String(args.id ?? '');
    const f = await api<{ id: string; asset: { id: string } }>(ctx, 'GET', `/findings/${encodeURIComponent(id)}`);
    if (!f.ok) return { html: esc(errText(ctx, f.code)), buttons: [await navRow(ctx)] };
    // TODO(remediation): switch to the single-engine re-check (lib/remediation queueRecheck) once tasks are wired into the bot.
    const row = await ctx.db.prepare('SELECT engine_id FROM findings WHERE id = ? AND org_id = ?').bind(id, ctx.org!.orgId).first<{ engine_id: string | null }>();
    if (!row?.engine_id) {
      return { html: esc(ctx.t('Lỗ hổng này đến từ nguồn nhập (không phải công cụ quét của NoosPire): hãy chạy lại công cụ nguồn để kiểm tra.',
        'This finding came from an import, not a NoosPire engine: re-run the source tool to re-check it.')), buttons: [await navRow(ctx, { screen: 'finding', args: { id } })] };
    }
    const profiles = (await ctx.db.prepare(`SELECT id, engines FROM scan_profiles WHERE id IN ('QUICK','STANDARD','ADVANCED')`).all<{ id: string; engines: string }>()).results;
    const pick = PROFILES.find((p) => parseJson<string[]>(profiles.find((x) => x.id === p)?.engines, []).includes(row.engine_id!));
    if (!pick) return { html: esc(errText(ctx, 'no_engines')), buttons: [await navRow(ctx, { screen: 'finding', args: { id } })] };
    return confirmScreen.render(ctx, { asset_id: f.body.asset.id, profile: pick, trigger: 'RESCAN' });
  },
};

/* ---------------- commands ---------------- */
const looksLikeTarget = (s: string) => /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/\S*)?$/i.test(s) || /^\d{1,3}(\.\d{1,3}){3}$/.test(s);

/** A free-typed URL never creates a scan: it becomes an onboarding suggestion with a link to the dash. */
export async function onboardingSuggestion(ctx: TgCtx, target: string): Promise<void> {
  const dash = ctx.env.DASH_URL?.replace(/\/$/, '');
  await ctx.reply(`${esc(ctx.t(`"${short(target, 80)}" chưa là tài sản của doanh nghiệp. Bot không quét địa chỉ tự nhập: hãy thêm và xác minh quyền sở hữu trong trang quản trị.`,
    `"${short(target, 80)}" is not an asset of this organization. The bot never scans typed addresses: add it and verify ownership in the dash.`))}${dash ? `\n${esc(dash)}/assets` : ''}`);
}

export const scanCmd: TgCommand = {
  name: 'scan', aliases: ['quet'], action: 'scan.run',
  description: { vi: 'Quét: /scan <tài sản> [quick|standard|advanced]', en: 'Scan: /scan <asset> [quick|standard|advanced]' },
  async handle(ctx) {
    const a = [...ctx.args];
    if (!a.length) { await menu(ctx, 'scan'); return; }
    const last = a[a.length - 1].toLowerCase();
    const profile = PROFILE_WORDS[last];
    if (profile && a.length > 1) a.pop();
    const ref = a.join(' ');
    const asset = await findAsset(ctx, ref);
    if (!asset) {
      if (looksLikeTarget(ref)) { await onboardingSuggestion(ctx, ref); return; }
      await ctx.reply(esc(ctx.t('Không tìm thấy tài sản phù hợp. Dùng 📡 Quét để chọn từ danh sách.', 'No matching asset. Use 📡 Scan to pick from the list.')));
      return;
    }
    await menu(ctx, profile ? 'scan.confirm' : 'scan.profile', { asset_id: asset.id, ...(profile ? { profile } : {}) });
  },
};

export const scansCmd: TgCommand = {
  name: 'scans', action: 'scan.read',
  description: { vi: 'Lần quét gần đây', en: 'Recent scans' },
  async handle(ctx) { await menu(ctx, 'scans'); },
};

export const cancelCmd: TgCommand = {
  name: 'cancel', action: 'scan.cancel',
  description: { vi: 'Huỷ quét: /cancel <run id>', en: 'Cancel a scan: /cancel <run id>' },
  async handle(ctx) {
    if (!ctx.args[0]) { await menu(ctx, 'scans'); return; }
    await menu(ctx, 'run.cancel', { id: ctx.args[0] });
  },
};

export const recheckCmd: TgCommand = {
  name: 'recheck', action: 'scan.run',
  description: { vi: 'Kiểm tra lại lỗ hổng: /recheck <id>', en: 'Re-check a finding: /recheck <id>' },
  async handle(ctx) {
    if (!ctx.args[0]) { await ctx.reply(esc(ctx.t('Cú pháp: /recheck <id>', 'Usage: /recheck <id>'))); return; }
    await menu(ctx, 'recheck', { id: ctx.args[0] });
  },
};

/* ---------------- progress watches (cron) ---------------- */
export async function addWatch(ctx: TgCtx, runId: string, messageId: number | null, last: string, token = randomToken(16)): Promise<void> {
  const t = now();
  await ctx.db.prepare('INSERT OR IGNORE INTO tg_callbacks (token, chat_ref, user_id, action, args, single_use, created_at, expires_at) VALUES (?,?,?,?,?,1,?,?)')
    .bind(token, ctx.chatRef, ctx.user!.id, 'scan.watch', JSON.stringify({ run_id: runId, org_id: ctx.org!.orgId, message_id: messageId, last }), t,
      new Date(Date.now() + WATCH_TTL_H * 3600_000).toISOString()).run();
}

/** Minimal TgCtx for rendering outside an update (cron). reply/edit are not used by the card renderer. */
export function cronCtx(env: Env, link: TgChatRow, mc: NonNullable<Awaited<ReturnType<typeof memberContext>>>, chatId: string): TgCtx {
  const lang: Lang = link.locale === 'en' ? 'en' : 'vi';
  return {
    env, db: env.DB, chatId, chatRef: link.chat_ref, chatType: link.chat_type, lang, link, user: mc.user, org: mc.org, orgName: mc.orgName, emailOk: mc.emailOk,
    text: '', args: [], messageId: null, callbackId: null,
    t: (vi, en) => (lang === 'en' ? en : vi), can: (a) => can(mc.org, a),
    reply: async () => undefined, edit: async () => undefined, audit: async () => undefined,
  };
}

/** Updates progress cards in place; finished runs get their result card and the watch ends. */
export async function pollScanWatches(env: Env, max = 25, runId?: string): Promise<{ watched: number; edited: number; finished: number }> {
  const db = env.DB;
  const t = now();
  if (!runId && new Date().getUTCMinutes() === 0) await db.prepare(`DELETE FROM tg_callbacks WHERE action = 'scan.watch' AND (expires_at <= ? OR used_at IS NOT NULL) AND created_at < ?`)
    .bind(t, new Date(Date.now() - 24 * 3600_000).toISOString()).run();
  const rows = (await db.prepare(`SELECT token, chat_ref, user_id, args FROM tg_callbacks WHERE action = 'scan.watch' AND used_at IS NULL AND expires_at > ?
      ${runId ? "AND json_extract(args, '$.run_id') = ?" : ''} ORDER BY COALESCE(json_extract(args, '$.checked_at'), created_at) LIMIT ?`).bind(t, ...(runId ? [runId] : []), max).all<{ token: string; chat_ref: string; user_id: string; args: string }>()).results;
  const out = { watched: rows.length, edited: 0, finished: 0 };
  const end = (token: string) => db.prepare('UPDATE tg_callbacks SET used_at = ? WHERE token = ?').bind(now(), token).run();
  for (const w of rows) {
    const a = parseJson<{ run_id?: string; org_id?: string; message_id?: number | null; last?: string; checked_at?: string; report_enqueued?: boolean }>(w.args, {});
    try {
      const link = await db.prepare('SELECT * FROM telegram_chats WHERE chat_ref = ? AND user_id = ?').bind(w.chat_ref, w.user_id).first<TgChatRow>();
      const mc = link && a.org_id ? await memberContext(db, w.user_id, a.org_id) : null;
      if (!link || link.active_org_id !== a.org_id || !mc || !can(mc.org, 'scan.read') || !a.run_id || (a.message_id !== null && typeof a.message_id !== 'number')) { await end(w.token); continue; }
      // Same as context.chatIdOf (not imported: router → commands/index → this file would be a cycle).
      const chatId = (await openSecret(env, { id: `tgchat:${link.chat_ref}`, secret_enc: link.chat_id_enc })).chat_id ?? null;
      if (!chatId) { await end(w.token); continue; }
      const ctx = cronCtx(env, link, mc, chatId);
      const card = await runCard(ctx, a.run_id);
      const terminal = card.status === null || TERMINAL.has(card.status);
      if (!terminal && a.checked_at && Date.now() - Date.parse(a.checked_at) < 5000) continue;

      // Only enqueue report ONCE per scan run when it reaches terminal state
      // Track with report_enqueued flag in callback args to avoid duplicates
      if (terminal && !a.report_enqueued && can(mc.org, 'report.export') && mc.emailOk && mc.org.status === 'ACTIVE') {
        ctx.messageId = a.message_id ?? null;
        await enqueueReport(ctx, { kind: 'TECHNICAL', filters: { run_id: a.run_id } }, `scan:${w.token}:report`);
        a.report_enqueued = true;
      }

      if (a.message_id !== null && card.html !== a.last) {
        try {
          await tgEdit(env, chatId, a.message_id, card.html, card.buttons);
          out.edited++;
        } catch (e) {
          if (!/http_400|http_403/.test(String((e as { code?: string }).code ?? ''))) throw e; // deleted/too old → detach the card, retain automatic export
          a.message_id = null; // Keep the durable watch: a deleted progress card must not lose the final report.
        }
      }
      if (terminal) { await end(w.token); out.finished++;
        continue; }
      await db.prepare('UPDATE tg_callbacks SET args = ? WHERE token = ?').bind(JSON.stringify({ ...a, last: card.html, checked_at: now(), report_enqueued: a.report_enqueued }), w.token).run();
    } catch (e) {
      console.error('telegram scan watch', w.token.slice(0, 4), e instanceof Error ? e.message.slice(0, 120) : 'error');
    }
  }
  return out;
}
