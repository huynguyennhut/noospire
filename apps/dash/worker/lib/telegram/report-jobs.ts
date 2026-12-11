// Durable export + delivery, retried by cron. Same current membership/project gates as interactive exports.
// Telegram offers no idempotency key: a lost acknowledgement after sendDocument can cause a duplicate delivery.
import type { Env } from '../types';
import type { ReportFilters } from '../report-data';
import { isBotActive } from '../botkey';
import { createReport } from '../report-create';
import { gatherBugReport, bugReportMarkdown } from '../bugreport';
import { buildBugReportPdf } from '../pdf';
import { getReport, putReport } from '../report-store';
import { memberContext, type TgChatRow } from './link';
import { can, requirePerm, requireProject } from '../rbac';
import { HttpError, notFound } from '../errors';
import { ChannelError, openSecret } from '../channels';
import { id, now, parseJson, randomToken } from '../util';
import { audit } from '../audit';
import { tgEdit, tgEditToDocument, tgSendDocument, esc } from './render';
import type { TgCtx } from './types';
import { errText } from './commands/api';
import { groupFindings, type Groupable } from '../finding-catalog';

export type ReportRequest = { kind: 'EXECUTIVE' | 'TECHNICAL'; filters: ReportFilters; format?: 'PDF' }
  | { kind: 'BUG'; finding_id: string; format: 'PDF' | 'MD' };
interface Artifact { key: string; filename: string; mime: string; report_id: string; caption?: string }
interface Job {
  id: string; org_id: string; user_id: string; chat_ref: string; message_id: number | null; request: string;
  stage: string; attempts: number; lease_token: string; artifact: string | null; created_at: string;
}
const STAGES: Record<string, [string, string]> = {
  QUEUED: ['Đã nhận yêu cầu; chờ tạo báo cáo', 'Request saved; waiting to generate'],
  COLLECTING: ['1/4 · Thu thập kết quả và bằng chứng', '1/4 · Collecting results and evidence'],
  RENDERING: ['2/4 · Dàn trang báo cáo', '2/4 · Rendering report'],
  STORING: ['3/4 · Lưu tệp báo cáo', '3/4 · Saving report file'],
  SENDING: ['4/4 · Gửi tệp vào Telegram', '4/4 · Uploading file to Telegram'],
  RETRY: ['Tạm lỗi; đã lưu yêu cầu, sẽ thử lại', 'Temporary failure; saved for retry'],
  SENT: ['Đã gửi báo cáo', 'Report sent'],
  FAILED: ['Không thể hoàn tất báo cáo', 'Report could not be completed'],
};

// Stage progress weights for percentage calculation
const STAGE_WEIGHTS: Record<string, number> = {
  QUEUED: 0,
  COLLECTING: 15,
  RENDERING: 50,
  STORING: 75,
  SENDING: 90,
  RETRY: 0,
  SENT: 100,
  FAILED: 100,
};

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

// Estimate time remaining based on current stage and elapsed time
function estimateTimeRemaining(stage: string, elapsedMs: number): string | null {
  const weight = STAGE_WEIGHTS[stage] ?? 0;
  if (weight === 0 || weight >= 100) return null;
  // Simple linear estimation based on progress so far
  const estimatedTotalMs = (elapsedMs / weight) * 100;
  const remainingMs = estimatedTotalMs - elapsedMs;
  if (remainingMs <= 0) return null;
  return formatDuration(remainingMs);
}

function logStage(jobId: string, stage: string, detail?: string) {
  const ts = new Date().toISOString();
  const msg = detail ? `${stage}: ${detail}` : stage;
  console.log(`[${ts}] REPORT_JOB ${jobId} ${msg}`);
}

export async function enqueueReport(ctx: TgCtx, request: ReportRequest, dedupeKey = `manual:${randomToken(20)}`): Promise<string> {
  if (!ctx.org || !ctx.user || !ctx.emailOk || ctx.org.status !== 'ACTIVE') throw new HttpError(403, 'forbidden', 'Not available');
  requirePerm(ctx.org, request.kind === 'BUG' ? 'finding.read' : 'report.export');
  const existing = await ctx.db.prepare('SELECT id FROM telegram_report_jobs WHERE dedupe_key = ? AND org_id = ? AND user_id = ? AND chat_ref = ?')
    .bind(dedupeKey, ctx.org.orgId, ctx.user.id, ctx.chatRef).first<{ id: string }>();
  if (existing) return existing.id;
  const active = await ctx.db.prepare("SELECT COUNT(*) AS n FROM telegram_report_jobs WHERE chat_ref = ? AND status IN ('QUEUED','RUNNING')")
    .bind(ctx.chatRef).first<{ n: number }>();
  if ((active?.n ?? 0) >= 20) throw new HttpError(429, 'rate_limited', 'Report queue is full');
  const jobId = id('tgr'); const t = now();
  await ctx.db.prepare(`INSERT OR IGNORE INTO telegram_report_jobs
    (id, dedupe_key, org_id, user_id, chat_ref, message_id, request, available_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(jobId, dedupeKey, ctx.org.orgId, ctx.user.id, ctx.chatRef, ctx.messageId, JSON.stringify(request), t, t, t).run();
  const row = await ctx.db.prepare('SELECT id FROM telegram_report_jobs WHERE dedupe_key = ? AND org_id = ? AND user_id = ? AND chat_ref = ?')
    .bind(dedupeKey, ctx.org.orgId, ctx.user.id, ctx.chatRef).first<{ id: string }>();
  if (!row) throw notFound();
  await ctx.audit('telegram.report_queued', { job_id: row.id, kind: request.kind });
  return row.id;
}

async function actor(env: Env, job: Job, req: ReportRequest) {
  const link = await env.DB.prepare('SELECT * FROM telegram_chats WHERE chat_ref = ? AND user_id = ?')
    .bind(job.chat_ref, job.user_id).first<TgChatRow>();
  const mc = link ? await memberContext(env.DB, job.user_id, job.org_id) : null;
  if (!(await isBotActive(env.DB, job.org_id))) throw new HttpError(403, 'forbidden', 'Bot access revoked');
  if (!link || link.active_org_id !== job.org_id || !mc || !mc.emailOk || mc.org.status !== 'ACTIVE'
      || !can(mc.org, req.kind === 'BUG' ? 'finding.read' : 'report.export')) throw new HttpError(403, 'forbidden', 'Access revoked');
  // Every attempt, including cached artifacts and the final send, rechecks object scope.
  if (req.kind === 'BUG') {
    const f = await env.DB.prepare('SELECT project_id FROM findings WHERE id = ? AND org_id = ?').bind(req.finding_id, job.org_id).first<{ project_id: string }>();
    if (!f) throw notFound();
    requireProject(mc.org, f.project_id);
  } else {
    const f = req.filters;
    if (f.project_id) requireProject(mc.org, f.project_id);
    for (const [table, objectId] of [['assets', f.asset_id], ['scan_runs', f.run_id]] as const) {
      if (!objectId) continue;
      const obj = await env.DB.prepare(`SELECT project_id FROM ${table} WHERE id = ? AND org_id = ?`).bind(objectId, job.org_id).first<{ project_id: string }>();
      if (!obj) throw notFound();
      requireProject(mc.org, obj.project_id);
    }
    // A broad cached report must still fit the original project grants on delivery.
    if (job.artifact) {
      const art = parseJson<Artifact>(job.artifact, {} as Artifact);
      const row = await env.DB.prepare('SELECT filters FROM reports WHERE id = ? AND org_id = ?').bind(art.report_id, job.org_id).first<{ filters: string }>();
      const stored = parseJson<ReportFilters & { scope_project_ids?: string[] | null }>(row?.filters, {});
      const scope = stored.project_id ? [stored.project_id] : stored.scope_project_ids;
      if (!row || (mc.org.projectIds !== null && (!Array.isArray(scope) || scope.some(p => !mc.org.projectIds!.includes(p)))))
        throw new HttpError(403, 'forbidden', 'Report scope changed');
    }
  }
  const chatId = (await openSecret(env, { id: `tgchat:${link.chat_ref}`, secret_enc: link.chat_id_enc })).chat_id;
  if (!chatId) throw notFound();
  return { ...mc, link, chatId, lang: link.locale === 'en' ? 'en' : 'vi' };
}

/** The result in two lines, so the chat shows what happened without opening the file. */
export async function reportCaption(env: Env, orgId: string, orgName: string, f: ReportFilters, lang: string): Promise<string> {
  const t = (vi: string, en: string) => (lang === 'en' ? en : vi);
  // Counted like the PDF (grouped issues, NoosPire rating): the chat and the file must never disagree.
  const where = f.run_id ? 'AND f.last_scan_run_id = ?' : f.asset_id ? 'AND f.asset_id = ?' : '';
  const rows = (await env.DB.prepare(`SELECT f.title, f.severity, f.status, f.rule_id, f.cvss, f.location, a.name AS asset_name, a.identifier AS asset_identifier
      FROM findings f JOIN assets a ON a.id = f.asset_id WHERE f.org_id = ? ${where}`)
    .bind(orgId, ...(f.run_id ? [f.run_id] : f.asset_id ? [f.asset_id] : [])).all<Groupable>()).results;
  const by: Record<string, number> = {};
  for (const g of groupFindings(rows)) by[g.severity] = (by[g.severity] ?? 0) + 1;
  const host = f.run_id ? (await env.DB.prepare('SELECT a.name FROM scan_runs r JOIN assets a ON a.id = r.asset_id WHERE r.id = ? AND r.org_id = ?').bind(f.run_id, orgId).first<{ name: string }>())?.name
    : f.asset_id ? (await env.DB.prepare('SELECT name FROM assets WHERE id = ? AND org_id = ?').bind(f.asset_id, orgId).first<{ name: string }>())?.name : null;
  return `✅ <b>${esc(t('Báo cáo bảo mật', 'Security report'))}</b> · ${esc(host ?? orgName)}\n🔴 ${by.CRITICAL ?? 0}  🟠 ${by.HIGH ?? 0}  🟡 ${by.MEDIUM ?? 0}  🟢 ${by.LOW ?? 0}  ⚪ ${by.INFO ?? 0}`;
}

export async function processReportJobs(env: Env, options: { jobId?: string; chatRef?: string; max?: number } = {}) {
  const db = env.DB;
  // Recover abandoned workers; fence every subsequent write with a fresh lease token.
  await db.prepare(`UPDATE telegram_report_jobs SET status = 'QUEUED', stage = 'RETRY', lease_token = NULL, lease_until = NULL, error = 'worker_interrupted', updated_at = ?
    WHERE status = 'RUNNING' AND lease_until < ?`).bind(now(), now()).run();
  const pending = (await db.prepare(`SELECT id FROM telegram_report_jobs WHERE status = 'QUEUED' AND available_at <= ?
    ${options.jobId ? 'AND id = ?' : ''} ${options.chatRef ? 'AND chat_ref = ?' : ''} ORDER BY created_at LIMIT ?`)
    .bind(now(), ...(options.jobId ? [options.jobId] : []), ...(options.chatRef ? [options.chatRef] : []), options.max ?? 2).all<{ id: string }>()).results;
  let sent = 0;
  for (const candidate of pending) {
    const token = randomToken(24);
    const job = await db.prepare(`UPDATE telegram_report_jobs SET status = 'RUNNING', attempts = attempts + 1, lease_token = ?, lease_until = ?, updated_at = ?
      WHERE id = ? AND status = 'QUEUED' RETURNING *`).bind(token, new Date(Date.now() + 180_000).toISOString(), now(), candidate.id).first<Job>();
    if (!job) continue;
    const req = parseJson<ReportRequest>(job.request, {} as ReportRequest);
    let who: Awaited<ReturnType<typeof actor>> | null = null;
    const startTime = Date.parse(job.created_at);
    const progress = async (stage: string, error?: string) => {
      const changed = await db.prepare(`UPDATE telegram_report_jobs SET stage = ?, updated_at = ?, lease_until = ? WHERE id = ? AND lease_token = ? AND status = 'RUNNING'`)
        .bind(stage, now(), new Date(Date.now() + 180_000).toISOString(), job.id, token).run();
      if (!changed.meta.changes) throw new Error('report_lease_lost');
      if (!who) return;
      const label = STAGES[stage]?.[who.lang === 'en' ? 1 : 0] ?? stage;
      const detail = error ? `\n${esc(errText({ t: (vi, en) => who!.lang === 'en' ? en : vi } as TgCtx, error))}` : '';
      // Calculate progress metrics
      const elapsedMs = Date.now() - startTime;
      const elapsed = formatDuration(elapsedMs);
      const percent = STAGE_WEIGHTS[stage] ?? 0;
      const eta = estimateTimeRemaining(stage, elapsedMs);
      const bar = progressBar(percent);
      const statusIcon = stage === 'SENT' ? '✅' : stage === 'FAILED' ? '⚠️' : '📄';
      const html = `${statusIcon} <b>${esc(label)}</b>\n<code>${esc(job.id)}</code>${detail}\n${bar} ${percent}% · ⏱ ${elapsed}${eta ? ` · ⏳ ETA: ${eta}` : ''}`;
      try {
        if (job.message_id !== null) await tgEdit(env, who.chatId, job.message_id, html);
      } catch { /* Telegram progress must never prevent creation or delivery. */ }
    };
    try {
      who = await actor(env, job, req);
      logStage(job.id, 'START', `kind=${req.kind} attempt=${job.attempts}`);
      if (job.attempts > 4) throw new HttpError(410, 'report_interrupted', 'Report worker interrupted repeatedly');
      let artifact = parseJson<Artifact | null>(job.artifact, null);
      if (!artifact) {
        if (req.kind === 'BUG') {
          logStage(job.id, 'COLLECTING');
          await progress('COLLECTING');
          const data = await gatherBugReport(db, who.org, who.orgName, req.finding_id);
          logStage(job.id, 'RENDERING');
          await progress('RENDERING');
          const bytes = req.format === 'MD' ? new TextEncoder().encode(bugReportMarkdown(data)) : await buildBugReportPdf(data);
          const ext = req.format === 'MD' ? 'md' : 'pdf';
          // Use report_id from data which now includes timestamp: NP-VR-YYYYMMDD-HHMMSS-FINDINGID
          artifact = { key: `orgs/${job.org_id}/reports/${job.id}.${ext}`, filename: `${data.report_id}.${ext}`,
            mime: req.format === 'MD' ? 'text/markdown; charset=utf-8' : 'application/pdf', report_id: data.report_id };
          logStage(job.id, 'STORING');
          await progress('STORING');
          await putReport(env, artifact.key, job.org_id, bytes, { contentType: artifact.mime, custom: { org_id: job.org_id } });
        } else {
          logStage(job.id, 'COLLECTING');
          const report = await createReport(env, who.org, who.user, req.kind, 'PDF', req.filters, { reportId: job.id, progress: async (stage: string, error?: string) => {
            logStage(job.id, stage, error);
            return progress(stage, error);
          } });
          // Use timestamp in filename for all report types
          const ts = new Date().toISOString().slice(0, 19).replace('T', '-').replace(/:/g, '');
          const kindLabel = req.kind === 'TECHNICAL' ? 'technical' : 'executive';
          artifact = { key: `orgs/${job.org_id}/reports/${report.id}.pdf`, filename: `noospire-${kindLabel}-${ts}-${report.id}.pdf`, mime: 'application/pdf', report_id: report.id,
            caption: await reportCaption(env, job.org_id, who.orgName, req.filters, who.lang) };
        }
        job.artifact = JSON.stringify(artifact);
        const saved = await db.prepare('UPDATE telegram_report_jobs SET artifact = ? WHERE id = ? AND lease_token = ? AND status = ?')
          .bind(job.artifact, job.id, token, 'RUNNING').run();
        if (!saved.meta.changes) throw new Error('report_lease_lost');
      }
      const obj = await getReport(env, artifact.key, job.org_id);
      if (!obj) throw new Error('report_file_missing');
      logStage(job.id, 'SENDING');
      await progress('SENDING');
      who = await actor(env, job, req); // revoked while rendering? Never send the cached file.
      const held = await db.prepare(`SELECT 1 FROM telegram_report_jobs WHERE id = ? AND lease_token = ? AND status = 'RUNNING' AND lease_until > ?`).bind(job.id, token, now()).first();
      if (!held) throw new Error('report_lease_lost');
      const bytes = new Uint8Array(await new Response(obj.body).arrayBuffer());
      const meta = { mime: artifact.mime, caption: `${artifact.caption ?? `📄 ${esc(who.orgName)}`}\n<code>${esc(artifact.report_id)}</code>` };
      // The progress message becomes the file, so a report is one message. Deleted or too old → a new message.
      let placed = false;
      if (job.message_id !== null) placed = await tgEditToDocument(env, who.chatId, job.message_id, bytes, artifact.filename, meta).then(() => true, (e) => { if (e instanceof ChannelError && /http_(400|403)/.test(e.code)) return false; throw e; });
      if (!placed) await tgSendDocument(env, who.chatId, bytes, artifact.filename, meta);
      // Persist success before best-effort UI/audit so a cosmetic failure never re-sends the document.
      await db.prepare(`UPDATE telegram_report_jobs SET status = 'SENT', stage = 'SENT', error = NULL, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_token = ?`)
        .bind(now(), job.id, token).run();
      logStage(job.id, 'SENT', `report_id=${artifact.report_id}`);
      sent++;
      if (!placed && job.message_id !== null) await tgEdit(env, who.chatId, job.message_id, `✅ ${esc(STAGES.SENT[who.lang === 'en' ? 1 : 0])}`).catch(() => undefined);
      await audit(db, { orgId: job.org_id, actor: `telegram:${job.user_id}`, actorLabel: who.user.name, action: 'telegram.report', objectType: 'report', objectId: artifact.report_id,
        meta: { kind: req.kind, job_id: job.id } }).catch(() => undefined);
    } catch (e) {
      const error = e instanceof HttpError || e instanceof ChannelError ? e.code : 'report_failed';
      const retry = job.attempts < 4 && !(e instanceof HttpError && e.status < 500) && !(e instanceof ChannelError && !e.retryable);
      await progress(retry ? 'RETRY' : 'FAILED', error).catch(() => undefined);
      await db.prepare(`UPDATE telegram_report_jobs SET status = ?, error = ?, available_at = ?, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_token = ?`)
        .bind(retry ? 'QUEUED' : 'FAILED', error, new Date(Date.now() + 60_000 * job.attempts).toISOString(), now(), job.id, token).run();
    }
  }
  return { checked: pending.length, sent };
}
