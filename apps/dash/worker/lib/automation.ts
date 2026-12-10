import { cronCtx } from './telegram/commands/scan';
import { enqueueReport } from './telegram/report-jobs';
// 0015 — "scan all" batches, org-wide automatic scanning on an interval, and the security-news auto check.
//
// A batch is a queue of asset ids. pumpBatches() (every-minute engine cron) drains it by calling
// orchestrator.createRun for one asset at a time with the batch creator's CURRENT membership, so every per-run gate
// still applies (ownership VERIFIED/INHERITED, IN_SCOPE, consent version, tier, engines, MAX_ACTIVE_RUNS, daily quota).
// concurrency_limit → try again next tick; quota_scans → the batch stops and the rest is reported as skipped.
// Each run uses the idempotency key `batch:<batch>:<asset>`, so a retried tick never double-queues an asset.
//
// org_automation: when scan_enabled, runAutomationTick() starts a SCHEDULE batch every interval_hours (3/6/12/24/168)
// unless one is still active. news_enabled announces new CISA KEV advisories (and every advisory matched to the
// org's assets) to the org's linked Telegram chats — only while the org's bot key is ACTIVE.
import type { Env, OrgContext, SessionUser } from './types';
import { HttpError } from './errors';
import { id as newId, now, parseJson } from './util';
import { can, projectFilter } from './rbac';
import { CONSENT_TEXT_VERSION, createRun, hostOf, isThirdParty, type ProfileRow } from './orchestrator';
import { memberContext, type TgChatRow } from './telegram/link';
import { openSecret } from './channels';
import { isBotActive } from './botkey';
import { b, esc, tgEdit, tgSend } from './telegram/render';
import { botToken } from './telegram/token';
import { redact } from './redact';
import { localParts } from './notify';
import { nextRunAt } from './monitors';
import { batchTiming, duration } from './batch-timing';

export const INTERVALS = [3, 6, 12, 24, 168] as const;
export type IntervalHours = typeof INTERVALS[number];
export const BATCH_MAX_ASSETS = 200;
export const PUMP_BATCHES = 5;
export const AUTOMATION_TICK = 5;
export const NEWS_MAX_ITEMS = 8;
export const NEWS_HOUR = 8;
const OPEN = `('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION','REOPENED')`;
const RUN_ACTIVE = new Set(['QUEUED', 'RUNNING']);

export interface BatchRow {
  id: string; org_id: string; created_by: string | null; source: 'MANUAL' | 'SCHEDULE'; profile_id: string; engines: string | null; consent: string | null;
  pending: string; items: string; total: number; status: 'QUEUED' | 'RUNNING' | 'DONE' | 'STOPPED' | 'CANCELLED'; stop_reason: string | null;
  notify_chat_ref: string | null; notify_message_id: number | null; created_at: string; updated_at: string; finished_at: string | null;
}
export interface BatchItem { asset_id: string; run_id?: string; code?: string }
export interface AutomationRow {
  org_id: string; scan_enabled: number; interval_hours: number; profile_id: string; engines: string | null; consent: string | null; next_scan_at: string | null;
  last_batch_id: string | null; last_status: string | null; news_enabled: number; news_last_at: string | null; news_min_cvss: number | null;
  deep_enabled: number; deep_hour: number; deep_consent: string | null; deep_next_at: string | null; deep_last_status: string | null; deep_last_batch_id: string | null;
  updated_by: string | null; updated_at: string;
}

/* ---------------- assets ---------------- */
export interface ScannableAsset { id: string; name: string; type: string; identifier: string; project_id: string; tags?: string }
/** Ownership-verified, in-scope, non-archived assets the member can see and network engines can reach. */
export async function scannableAssets(db: D1Database, org: OrgContext): Promise<ScannableAsset[]> {
  const pf = projectFilter(org, 'project_id');
  const rows = (await db.prepare(
    `SELECT id, name, type, identifier, project_id, tags FROM assets
      WHERE org_id = ? AND archived_at IS NULL AND scope_status = 'IN_SCOPE' AND verification_status IN ('VERIFIED','INHERITED') AND ${pf.sql}
      ORDER BY CASE criticality WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, name LIMIT ?`,
  ).bind(org.orgId, ...pf.binds, BATCH_MAX_ASSETS).all<ScannableAsset & { criticality?: string }>()).results;
  return rows.filter((a) => !!hostOf(a as never));
}

/** Active scanning: nothing hosted by a third party, and each host once (its web/API asset, which more engines can assess). */
export function deepTargets(assets: ScannableAsset[]): ScannableAsset[] {
  const web = new Set(assets.filter((a) => a.type === 'WEB' || a.type === 'API').map((a) => hostOf(a as never)));
  return assets.filter((a) => !isThirdParty(a) && (a.type === 'WEB' || a.type === 'API' || !web.has(hostOf(a as never))));
}

/* ---------------- views ---------------- */
export function batchView(r: BatchRow) {
  const items = parseJson<BatchItem[]>(r.items, []);
  return {
    id: r.id, source: r.source, profile_id: r.profile_id, engines: parseJson<string[] | null>(r.engines, null), status: r.status, stop_reason: r.stop_reason,
    total: r.total, queued: items.filter((x) => x.run_id).length, refused: items.filter((x) => x.code).length,
    pending: parseJson<string[]>(r.pending, []).length, items, created_at: r.created_at, finished_at: r.finished_at,
  };
}
export function automationView(r: AutomationRow | null) {
  return {
    scan_enabled: r?.scan_enabled === 1, interval_hours: (r?.interval_hours ?? 6) as IntervalHours, profile_id: r?.profile_id ?? 'QUICK',
    engines: parseJson<string[] | null>(r?.engines ?? null, null), consent_recorded: !!r?.consent, next_scan_at: r?.next_scan_at ?? null,
    last_batch_id: r?.last_batch_id ?? null, last_status: r?.last_status ?? null, news_enabled: r?.news_enabled === 1, news_last_at: r?.news_last_at ?? null,
    news_min_cvss: r?.news_min_cvss ?? null, deep_enabled: r?.deep_enabled === 1, deep_hour: r?.deep_hour ?? 1, deep_next_at: r?.deep_next_at ?? null, deep_last_status: r?.deep_last_status ?? null, updated_at: r?.updated_at ?? null,
  };
}

/* ---------------- start a batch ---------------- */
export interface StartBatch {
  profile_id: string; engines?: string[] | null; consent?: { accepted: boolean; text_version: string } | null; asset_ids?: string[] | null;
  source?: 'MANUAL' | 'SCHEDULE'; notify?: { chat_ref: string; message_id?: number | null } | null;
}

export async function startBatch(env: Env, org: OrgContext, user: SessionUser, o: StartBatch): Promise<ReturnType<typeof batchView>> {
  const db = env.DB;
  if (org.status !== 'ACTIVE') throw new HttpError(403, 'org_inactive', 'Organization is not active');
  const profile = await db.prepare('SELECT * FROM scan_profiles WHERE id = ?').bind(o.profile_id).first<ProfileRow>();
  if (!profile) throw new HttpError(422, 'validation', 'Unknown scan profile', [{ path: ['profile_id'], message: 'unknown profile' }]);
  if (profile.max_tier === 'L2') throw new HttpError(422, 'tier_unavailable', 'L2 testing is not available');
  const needsConsent = profile.max_tier !== 'L0' || profile.requires_consent === 1;
  if (needsConsent && !(o.consent?.accepted === true && o.consent.text_version === CONSENT_TEXT_VERSION)) {
    throw new HttpError(422, 'consent_required', 'This profile sends active traffic; consent is required', { text_version: CONSENT_TEXT_VERSION });
  }
  if (o.engines?.length) {
    const inProfile = new Set(parseJson<string[]>(profile.engines, []));
    if (!o.engines.some((e) => inProfile.has(e))) throw new HttpError(422, 'no_engines', 'None of the selected engines belongs to this profile');
  }
  const active = await db.prepare(`SELECT id FROM scan_batches WHERE org_id = ? AND status IN ('QUEUED','RUNNING') LIMIT 1`).bind(org.orgId).first<{ id: string }>();
  if (active) throw new HttpError(409, 'batch_active', 'A scan-all batch is already running for this organization', { batch_id: active.id });
  let assets = await scannableAssets(db, org);
  if (o.asset_ids?.length) { const want = new Set(o.asset_ids); assets = assets.filter((a) => want.has(a.id)); }
  else if (needsConsent) assets = deepTargets(assets);
  if (!assets.length) throw new HttpError(422, 'no_assets', 'No ownership-verified, in-scope asset to scan');
  const t = now();
  const id = newId('bat');
  const consent = needsConsent ? JSON.stringify({ text_version: CONSENT_TEXT_VERSION, accepted_by: user.id, accepted_at: t }) : null;
  await db.batch([
    db.prepare(`INSERT INTO scan_batches (id, org_id, created_by, source, profile_id, engines, consent, pending, items, total, status, notify_chat_ref, notify_message_id, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?, '[]', ?, 'QUEUED', ?, ?, ?, ?)`)
      .bind(id, org.orgId, user.id, o.source ?? 'MANUAL', profile.id, o.engines?.length ? JSON.stringify(o.engines) : null, consent,
        JSON.stringify(assets.map((a) => a.id)), assets.length, o.notify?.chat_ref ?? null, o.notify?.message_id ?? null, t, t),
    db.prepare(`INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at) VALUES (?,?,?,?, 'scan.batch', 'scan_batch', ?, ?, ?)`)
      .bind(newId('aud'), org.orgId, o.source === 'SCHEDULE' ? 'system' : `user:${user.id}`, o.source === 'SCHEDULE' ? 'automation' : user.name, id,
        JSON.stringify({ profile_id: profile.id, engines: o.engines ?? null, assets: assets.length, source: o.source ?? 'MANUAL', consent_version: needsConsent ? CONSENT_TEXT_VERSION : null }), t),
  ]);
  const row = (await db.prepare('SELECT * FROM scan_batches WHERE id = ?').bind(id).first<BatchRow>())!;
  return batchView(await pumpOne(env, row));
}

export async function cancelBatch(db: D1Database, orgId: string, id: string): Promise<boolean> {
  const t = now();
  const r = await db.prepare(`UPDATE scan_batches SET status = 'CANCELLED', stop_reason = 'cancelled', pending = '[]', finished_at = ?, updated_at = ?
                               WHERE id = ? AND org_id = ? AND status IN ('QUEUED','RUNNING')`).bind(t, t, id, orgId).run();
  return (r.meta.changes ?? 0) > 0;
}

/* ---------------- pump ---------------- */
async function pumpOne(env: Env, r: BatchRow): Promise<BatchRow> {
  const db = env.DB;
  const pending = parseJson<string[]>(r.pending, []);
  const items = parseJson<BatchItem[]>(r.items, []);
  let status: BatchRow['status'] = r.status === 'QUEUED' ? 'RUNNING' : r.status;
  let stop = r.stop_reason;
  const mc = r.created_by ? await memberContext(db, r.created_by, r.org_id) : null;
  if (!mc || !can(mc.org, 'scan.run')) { stop = 'creator_not_member'; for (const a of pending.splice(0)) items.push({ asset_id: a, code: stop }); }
  else {
    const consent = parseJson<{ text_version?: string } | null>(r.consent, null);
    const engines = parseJson<string[] | null>(r.engines, null);
    while (pending.length) {
      const assetId = pending[0];
      try {
        const { run } = await createRun(env, mc.org, mc.user, {
          asset_id: assetId, profile_id: r.profile_id, engines: engines ?? undefined,
          consent: consent?.text_version ? { accepted: true, text_version: consent.text_version } : null,
        }, `batch:${r.id}:${assetId}`, r.source === 'SCHEDULE' ? 'SCHEDULE' : 'MANUAL');
        items.push({ asset_id: assetId, run_id: run.id });
        pending.shift();
      } catch (e) {
        const code = e instanceof HttpError ? e.code : 'error';
        if (code === 'concurrency_limit') break;
        if (code === 'quota_scans' || code === 'org_inactive') { stop = code; for (const a of pending.splice(0)) items.push({ asset_id: a, code }); break; }
        if (!(e instanceof HttpError)) console.error('batch pump', redact(e instanceof Error ? e.message : String(e), 200));
        items.push({ asset_id: assetId, code });
        pending.shift();
      }
    }
  }
  let finished: string | null = null;
  if (!pending.length) {
    const runIds = items.filter((x) => x.run_id).map((x) => x.run_id!);
    let busy = 0;
    for (let i = 0; i < runIds.length; i += 90) {
      const part = runIds.slice(i, i + 90);
      busy += (await db.prepare(`SELECT COUNT(*) AS n FROM scan_runs WHERE id IN (${part.map(() => '?').join(',')}) AND status IN ('QUEUED','RUNNING')`)
        .bind(...part).first<{ n: number }>())?.n ?? 0;
    }
    if (!busy) { status = stop ? 'STOPPED' : 'DONE'; finished = now(); }
  }
  const t = now();
  // Guarded on the status we read so a concurrent cancel wins.
  const u = await db.prepare(`UPDATE scan_batches SET pending = ?, items = ?, status = ?, stop_reason = ?, finished_at = ?, updated_at = ?
                               WHERE id = ? AND status IN ('QUEUED','RUNNING')`)
    .bind(JSON.stringify(pending), JSON.stringify(items), status, stop, finished, t, r.id).run();
  const next = { ...r, pending: JSON.stringify(pending), items: JSON.stringify(items), status, stop_reason: stop, finished_at: finished, updated_at: t };
  if (!finished && u.meta.changes && r.notify_chat_ref && r.notify_message_id) await announceBatch(env, next).catch(() => undefined);
  if (finished && u.meta.changes) {
    await announceBatch(env, next).catch((e) => console.error('batch notify', redact(String(e), 200)));
    await queueBatchReport(env, next).catch((e) => console.error('batch report', redact(String(e), 200)));
  }
  return next;
}

export async function pumpBatches(env: Env): Promise<{ batches: number; finished: number }> {
  const rows = (await env.DB.prepare(`SELECT * FROM scan_batches WHERE status IN ('QUEUED','RUNNING') ORDER BY created_at LIMIT ?`).bind(PUMP_BATCHES).all<BatchRow>()).results;
  let finished = 0;
  for (const r of rows) { const n = await pumpOne(env, r); if (n.finished_at) finished++; }
  return { batches: rows.length, finished };
}

/* ---------------- results ---------------- */
export async function batchResults(db: D1Database, r: BatchRow) {
  const items = parseJson<BatchItem[]>(r.items, []);
  const runIds = items.filter((x) => x.run_id).map((x) => x.run_id!);
  const runs: Record<string, number> = {};
  const sev: Record<string, number> = {};
  for (let i = 0; i < runIds.length; i += 90) {
    const part = runIds.slice(i, i + 90);
    const q = part.map(() => '?').join(',');
    for (const x of (await db.prepare(`SELECT status, COUNT(*) AS n FROM scan_runs WHERE id IN (${q}) GROUP BY status`).bind(...part).all<{ status: string; n: number }>()).results) runs[x.status] = (runs[x.status] ?? 0) + x.n;
    for (const x of (await db.prepare(`SELECT severity, COUNT(*) AS n FROM findings WHERE org_id = ? AND last_scan_run_id IN (${q}) AND status IN ${OPEN} GROUP BY severity`)
      .bind(r.org_id, ...part).all<{ severity: string; n: number }>()).results) sev[x.severity] = (sev[x.severity] ?? 0) + x.n;
  }
  const refused: Record<string, number> = {};
  for (const x of items) if (x.code) refused[x.code] = (refused[x.code] ?? 0) + 1;
  return { runs, open_by_severity: sev, refused };
}

const SEV_ICON: Record<string, string> = { CRITICAL: '🔴', HIGH: '🟠', MEDIUM: '🟡', LOW: '🟢', INFO: '⚪' };
const CODE_VI: Record<string, string> = {
  quota_scans: 'hết hạn mức quét trong ngày', ownership_required: 'chưa xác minh quyền sở hữu', scope_required: 'ngoài phạm vi', no_engines: 'không có engine phù hợp',
  invalid_target: 'không quét được loại tài sản này', creator_not_member: 'người tạo không còn quyền quét', org_inactive: 'doanh nghiệp tạm dừng', not_found: 'tài sản đã bị xoá',
};

export async function batchText(db: D1Database, r: BatchRow, lang: 'vi' | 'en'): Promise<string> {
  const t = (vi: string, en: string) => (lang === 'en' ? en : vi);
  const v = batchView(r);
  const res = await batchResults(db, r);
  const terminal = !RUN_ACTIVE.has(r.status) && r.status !== 'QUEUED' && r.status !== 'RUNNING';
  const head = terminal
    ? (r.status === 'DONE' ? `✅ ${b(t('Hoàn tất quét tất cả', 'Scan-all finished'))}` : `⛔ ${b(t('Quét tất cả đã dừng', 'Scan-all stopped'))}`)
    : `🔄 ${b(t('Đang quét tất cả tài sản', 'Scanning all assets'))}`;
  const done = Object.entries(res.runs).filter(([s]) => !RUN_ACTIVE.has(s)).reduce((s, [, n]) => s + n, 0);
  const pct = v.total ? Math.round(((done + v.refused) / v.total) * 10) : 10;
  const lines = [
    `${head}${r.source === 'SCHEDULE' ? ` · ${esc(t('tự động', 'scheduled'))}` : ''}`,
    `⚙️ ${esc(r.profile_id)}${v.engines ? ` · 🧩 ${esc(v.engines.join(', '))}` : ''}`,
    `${'▰'.repeat(pct)}${'▱'.repeat(10 - pct)} ${done + v.refused}/${v.total}`,
    `📡 ${esc(t('Đã đưa vào hàng đợi', 'Queued'))}: ${v.queued} · ⏳ ${esc(t('Chờ', 'Waiting'))}: ${v.pending}${v.refused ? ` · ⚠️ ${esc(t('Bỏ qua', 'Skipped'))}: ${v.refused}` : ''}`,
  ];
  const time = await batchTiming(db, r);
  lines.push(terminal ? `⏱ ${esc(t('Tổng thời gian', 'Total time'))}: ${b(duration(time.elapsed_ms, lang))}`
    : `⏱ ${esc(t('Đã chạy', 'Elapsed'))}: ${esc(duration(time.elapsed_ms, lang))}${time.eta_ms !== null ? ` · ${esc(t('còn khoảng', 'about'))} ${esc(duration(time.eta_ms, lang))}${lang === 'en' ? ' left' : ''}` : ''}`);
  for (const [status, n] of Object.entries(res.runs)) lines.push(`• ${esc(status)}: ${n}`);
  for (const [code, n] of Object.entries(res.refused)) lines.push(`   • ${esc(lang === 'en' ? code : CODE_VI[code] ?? code)}: ${n}`);
  if (terminal) {
    const sev = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'].filter((s) => res.open_by_severity[s]);
    lines.push('', b(t('Lỗ hổng đang mở từ các lần quét này', 'Open findings from these scans')));
    lines.push(sev.length ? sev.map((s) => `${SEV_ICON[s]} ${res.open_by_severity[s]}`).join('  ') : esc(t('Không có lỗ hổng đang mở.', 'No open findings.')));
    if (r.stop_reason === 'quota_scans') lines.push('', esc(t('Đã đạt hạn mức quét trong ngày. Liên hệ quản trị NoosPire để nâng hạn mức.', 'Daily scan quota reached. Ask the NoosPire admin to raise it.')));
  } else lines.push(esc(t('Tự cập nhật theo tiến độ. Quét xong, tin nhắn này sẽ đổi thành báo cáo PDF.', 'Updates with progress. When done, this message becomes the PDF report.')));
  return lines.join('\n');
}

/* ---------------- Telegram recipients ---------------- */
/** Linked private chats whose active org is `orgId` and whose user still holds `perm` there. Bot key must be ACTIVE. */
export async function orgBotChats(env: Env, orgId: string, perm: Parameters<typeof can>[1]): Promise<{ chatId: string; chatRef: string; lang: 'vi' | 'en' }[]> {
  if (!(await isBotActive(env.DB, orgId))) return [];
  const rows = (await env.DB.prepare(`SELECT * FROM telegram_chats WHERE active_org_id = ? AND chat_type = 'private' LIMIT 50`).bind(orgId).all<TgChatRow>()).results;
  const out: { chatId: string; chatRef: string; lang: 'vi' | 'en' }[] = [];
  for (const c of rows) {
    const mc = await memberContext(env.DB, c.user_id, orgId);
    if (!mc || !can(mc.org, perm)) continue;
    const id = (await openSecret(env, { id: `tgchat:${c.chat_ref}`, secret_enc: c.chat_id_enc })).chat_id;
    if (id) out.push({ chatId: String(id), chatRef: c.chat_ref, lang: c.locale === 'en' ? 'en' : 'vi' });
  }
  return out;
}

async function announceBatch(env: Env, r: BatchRow): Promise<void> {
  if (!(await botToken(env))) return;
  if (r.notify_chat_ref) {
    const c = await env.DB.prepare('SELECT * FROM telegram_chats WHERE chat_ref = ?').bind(r.notify_chat_ref).first<TgChatRow>();
    if (!c || c.active_org_id !== r.org_id || c.user_id !== r.created_by) return;
    const mc = await memberContext(env.DB, c.user_id, r.org_id);
    if (!mc || !can(mc.org, 'scan.read')) return;
    const id = (await openSecret(env, { id: `tgchat:${c.chat_ref}`, secret_enc: c.chat_id_enc })).chat_id;
    if (!id) return;
    const html = await batchText(env.DB, r, c.locale === 'en' ? 'en' : 'vi');
    if (r.notify_message_id) { try { await tgEdit(env, String(id), r.notify_message_id, html); return; } catch { /* fall through */ } }
    await tgSend(env, String(id), html);
    return;
  }
  // Scheduled batches say nothing here: the pinned status card shows them, and a deep scan ends with one PDF.
}

/** One whole-infrastructure report per finished batch: in the requester's progress message, or (nightly deep scan) to every linked member. */
async function queueBatchReport(env: Env, r: BatchRow): Promise<void> {
  const ran = parseJson<BatchItem[]>(r.items, []).some((x) => x.run_id);
  if (!ran || !(await botToken(env)) || (r.source === 'SCHEDULE' && r.profile_id === 'QUICK')) return;
  if (r.source === 'MANUAL' && !r.notify_chat_ref) return; // started in the dash
  const links = (await env.DB.prepare(`SELECT * FROM telegram_chats WHERE active_org_id = ? AND chat_type = 'private' ${r.notify_chat_ref ? 'AND chat_ref = ? AND user_id = ?' : ''} LIMIT 20`)
    .bind(r.org_id, ...(r.notify_chat_ref ? [r.notify_chat_ref, r.created_by] : [])).all<TgChatRow>()).results;
  for (const link of links) {
    const mc = await memberContext(env.DB, link.user_id, r.org_id);
    if (!mc || !mc.emailOk || mc.org.status !== 'ACTIVE' || !can(mc.org, 'report.export')) continue;
    const ctx = { ...cronCtx(env, link, mc, ''), messageId: r.notify_chat_ref ? r.notify_message_id : null };
    await enqueueReport(ctx, { kind: 'TECHNICAL', filters: {} }, `batch:${r.id}:${link.chat_ref}`);
  }
}

/* ---------------- automation settings ---------------- */
export async function loadAutomation(db: D1Database, orgId: string): Promise<AutomationRow | null> {
  return db.prepare('SELECT * FROM org_automation WHERE org_id = ?').bind(orgId).first<AutomationRow>();
}

export interface AutomationPatch {
  scan_enabled?: boolean; interval_hours?: IntervalHours; profile_id?: string; engines?: string[] | null;
  consent?: { accepted: boolean; text_version: string } | null; news_enabled?: boolean; news_min_cvss?: number | null;
}

export async function saveAutomation(env: Env, org: OrgContext, user: SessionUser, p: AutomationPatch): Promise<ReturnType<typeof automationView>> {
  const db = env.DB;
  const cur = await loadAutomation(db, org.orgId);
  const t = now();
  const next = {
    scan_enabled: p.scan_enabled ?? cur?.scan_enabled === 1, interval_hours: p.interval_hours ?? ((cur?.interval_hours ?? 6) as IntervalHours),
    profile_id: p.profile_id ?? cur?.profile_id ?? 'QUICK', engines: p.engines !== undefined ? p.engines : parseJson<string[] | null>(cur?.engines ?? null, null),
    news_enabled: p.news_enabled ?? cur?.news_enabled === 1, news_min_cvss: p.news_min_cvss !== undefined ? p.news_min_cvss : cur?.news_min_cvss ?? null,
  };
  if (!INTERVALS.includes(next.interval_hours)) throw new HttpError(422, 'validation', 'interval_hours must be one of 3, 6, 12, 24, 168');
  const profile = await db.prepare('SELECT * FROM scan_profiles WHERE id = ?').bind(next.profile_id).first<ProfileRow>();
  if (!profile || profile.max_tier === 'L2') throw new HttpError(422, 'validation', 'Unknown scan profile', [{ path: ['profile_id'], message: 'unknown profile' }]);
  const needsConsent = profile.max_tier !== 'L0' || profile.requires_consent === 1;
  const fresh = p.consent?.accepted === true && p.consent.text_version === CONSENT_TEXT_VERSION;
  const kept = !!cur?.consent && cur.profile_id === next.profile_id && parseJson<{ text_version?: string }>(cur.consent, {}).text_version === CONSENT_TEXT_VERSION;
  let consent: string | null = fresh ? JSON.stringify({ text_version: CONSENT_TEXT_VERSION, accepted_by: user.id, accepted_at: t }) : kept ? cur!.consent : null;
  if (next.scan_enabled && needsConsent && !consent) throw new HttpError(422, 'consent_required', 'This profile sends active traffic; consent is required', { text_version: CONSENT_TEXT_VERSION });
  if (!needsConsent) consent = null;
  if (next.engines?.length) {
    const inProfile = new Set(parseJson<string[]>(profile.engines, []));
    next.engines = next.engines.filter((e) => inProfile.has(e));
    if (!next.engines.length) throw new HttpError(422, 'no_engines', 'None of the selected engines belongs to this profile');
  }
  // First run: 2 minutes after enabling (gives the user a quick confirmation), afterwards every interval.
  const wasOn = cur?.scan_enabled === 1;
  const intervalChanged = cur?.interval_hours !== next.interval_hours;
  const nextScan = !next.scan_enabled ? null : (!wasOn || intervalChanged || !cur?.next_scan_at) ? new Date(Date.now() + 2 * 60_000).toISOString() : cur.next_scan_at;
  const newsLast = next.news_enabled ? (cur?.news_enabled === 1 && cur.news_last_at ? cur.news_last_at : t) : cur?.news_last_at ?? null;
  await db.batch([
    db.prepare(`INSERT INTO org_automation (org_id, scan_enabled, interval_hours, profile_id, engines, consent, next_scan_at, news_enabled, news_last_at, news_min_cvss, updated_by, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(org_id) DO UPDATE SET scan_enabled = excluded.scan_enabled, interval_hours = excluded.interval_hours, profile_id = excluded.profile_id,
                  engines = excluded.engines, consent = excluded.consent, next_scan_at = excluded.next_scan_at, news_enabled = excluded.news_enabled,
                  news_last_at = excluded.news_last_at, news_min_cvss = excluded.news_min_cvss, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .bind(org.orgId, next.scan_enabled ? 1 : 0, next.interval_hours, next.profile_id, next.engines?.length ? JSON.stringify(next.engines) : null, consent, nextScan,
        next.news_enabled ? 1 : 0, newsLast, next.news_min_cvss, user.id, t),
    db.prepare(`INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at) VALUES (?,?,?,?, 'automation.update', 'org', ?, ?, ?)`)
      .bind(newId('aud'), org.orgId, `user:${user.id}`, user.name, org.orgId, JSON.stringify({ ...next, consent_version: consent ? CONSENT_TEXT_VERSION : null }), t),
  ]);
  return automationView(await loadAutomation(db, org.orgId));
}

/* ---------------- nightly deep scan ---------------- */
export const DEEP_PROFILE = 'ADVANCED';
const deepNext = (orgId: string, hour: number, after: Date) => nextRunAt({ id: orgId, cadence: 'DAILY', hour, weekday: null, timezone: 'Asia/Ho_Chi_Minh' }, after);

/** Turning it on needs consent to the current text; the person who consents is the one the runs are attributed to. */
export async function saveDeepScan(env: Env, org: OrgContext, user: SessionUser, p: { enabled: boolean; hour?: number; consent?: { accepted: boolean; text_version: string } | null }): Promise<ReturnType<typeof automationView>> {
  const db = env.DB;
  const cur = await loadAutomation(db, org.orgId);
  const hour = p.hour ?? cur?.deep_hour ?? 1;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new HttpError(422, 'validation', 'hour must be 0–23');
  const t = now();
  let consent = cur?.deep_consent ?? null;
  if (p.consent?.accepted === true && p.consent.text_version === CONSENT_TEXT_VERSION) consent = JSON.stringify({ text_version: CONSENT_TEXT_VERSION, accepted_by: user.id, accepted_at: t });
  if (p.enabled && parseJson<{ text_version?: string }>(consent, {}).text_version !== CONSENT_TEXT_VERSION) throw new HttpError(422, 'consent_required', 'Deep scanning sends active traffic; consent is required', { text_version: CONSENT_TEXT_VERSION });
  if (!cur) await saveAutomation(env, org, user, {});
  const next = p.enabled ? deepNext(org.orgId, hour, new Date()) : null;
  await db.batch([
    db.prepare('UPDATE org_automation SET deep_enabled = ?, deep_hour = ?, deep_consent = ?, deep_next_at = ?, updated_at = ? WHERE org_id = ?').bind(p.enabled ? 1 : 0, hour, p.enabled ? consent : null, next, t, org.orgId),
    db.prepare(`INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at) VALUES (?,?,?,?, 'automation.update', 'org', ?, ?, ?)`)
      .bind(newId('aud'), org.orgId, `user:${user.id}`, user.name, org.orgId, JSON.stringify({ deep_enabled: p.enabled, deep_hour: hour, consent_version: p.enabled ? CONSENT_TEXT_VERSION : null }), t),
  ]);
  return automationView(await loadAutomation(db, org.orgId));
}

/* ---------------- proposed checks for new vulnerabilities ---------------- */
export interface ProposalRow { id: string; org_id: string; advisory_id: string; cve: string | null; title: string; product: string | null; assets: string; status: 'PROPOSED' | 'APPROVED' | 'REJECTED'; created_at: string; decided_at: string | null }
async function proposeChecks(db: D1Database, orgId: string, rows: NewsRow[], at: Date): Promise<void> {
  for (const r of rows.slice(0, 20)) {
    const m = (await db.prepare('SELECT asset_id FROM intel_matches WHERE org_id = ? AND advisory_id = ? LIMIT 50').bind(orgId, r.id).all<{ asset_id: string }>()).results;
    await db.prepare('INSERT OR IGNORE INTO engine_proposals (id, org_id, advisory_id, cve, title, product, assets, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .bind(newId('epr'), orgId, r.id, r.cve, (r.title ?? r.cve ?? r.id).slice(0, 300), [r.vendor, r.product_name].filter(Boolean).join(' ') || null, JSON.stringify(m.map((x) => x.asset_id)), at.toISOString()).run();
  }
}
export async function decideProposal(env: Env, org: OrgContext, user: SessionUser, id: string, approve: boolean): Promise<{ batch_id: string | null; code: string | null }> {
  const db = env.DB;
  const p = await db.prepare(`UPDATE engine_proposals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND org_id = ? AND status = 'PROPOSED' RETURNING *`)
    .bind(approve ? 'APPROVED' : 'REJECTED', user.id, now(), id, org.orgId).first<ProposalRow>();
  if (!p) throw new HttpError(409, 'not_found', 'This proposal was already decided');
  await db.prepare(`INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at) VALUES (?,?,?,?, 'automation.update', 'engine_proposal', ?, ?, ?)`)
    .bind(newId('aud'), org.orgId, `user:${user.id}`, user.name, p.id, JSON.stringify({ cve: p.cve, approved: approve }), now()).run();
  if (!approve) return { batch_id: null, code: null };
  // Approval IS the consent for this one scan of the affected assets; every per-run gate still applies.
  try {
    const v = await startBatch(env, org, user, { profile_id: DEEP_PROFILE, source: 'MANUAL', asset_ids: parseJson<string[]>(p.assets, []), consent: { accepted: true, text_version: CONSENT_TEXT_VERSION } });
    return { batch_id: v.id, code: null };
  } catch (e) { return { batch_id: null, code: e instanceof HttpError ? e.code : 'error' }; }
}

/* ---------------- cron ---------------- */
export async function runAutomationTick(env: Env, at = new Date()): Promise<Record<string, number>> {
  const db = env.DB;
  const out = { due: 0, started: 0, skipped: 0, news_sent: 0 };
  const t = at.toISOString();
  const due = (await db.prepare(`SELECT * FROM org_automation WHERE scan_enabled = 1 AND next_scan_at IS NOT NULL AND next_scan_at <= ? ORDER BY next_scan_at LIMIT ?`)
    .bind(t, AUTOMATION_TICK).all<AutomationRow>()).results;
  out.due = due.length;
  for (const a of due) {
    const nextAt = new Date(at.getTime() + a.interval_hours * 3600_000).toISOString();
    const claim = await db.prepare('UPDATE org_automation SET next_scan_at = ? WHERE org_id = ? AND next_scan_at = ?').bind(nextAt, a.org_id, a.next_scan_at).run();
    if (!claim.meta.changes) continue;
    let status = 'STARTED';
    let batchId: string | null = a.last_batch_id;
    const mc = a.updated_by ? await memberContext(db, a.updated_by, a.org_id) : null;
    if (!mc || !can(mc.org, 'scan.run')) status = 'owner_not_member';
    else {
      try {
        const consent = parseJson<{ text_version?: string } | null>(a.consent, null);
        const v = await startBatch(env, mc.org, mc.user, {
          profile_id: a.profile_id, engines: parseJson<string[] | null>(a.engines, null), source: 'SCHEDULE',
          consent: consent?.text_version ? { accepted: true, text_version: consent.text_version } : null,
        });
        batchId = v.id;
      } catch (e) { status = e instanceof HttpError ? e.code : 'error'; }
    }
    if (status === 'STARTED') out.started++; else out.skipped++;
    await db.prepare('UPDATE org_automation SET last_status = ?, last_batch_id = ? WHERE org_id = ?').bind(status, batchId, a.org_id).run();
  }
  // Nightly deep scan. Retries every 10 minutes while another batch is running.
  const deep = (await db.prepare(`SELECT * FROM org_automation WHERE deep_enabled = 1 AND deep_next_at IS NOT NULL AND deep_next_at <= ? ORDER BY deep_next_at LIMIT ?`)
    .bind(t, AUTOMATION_TICK).all<AutomationRow>()).results;
  out.due += deep.length;
  for (const a of deep) {
    const claim = await db.prepare('UPDATE org_automation SET deep_next_at = ? WHERE org_id = ? AND deep_next_at = ?').bind(deepNext(a.org_id, a.deep_hour, at), a.org_id, a.deep_next_at).run();
    if (!claim.meta.changes) continue;
    let status = 'STARTED';
    let batchId = a.deep_last_batch_id;
    const c = parseJson<{ text_version?: string; accepted_by?: string } | null>(a.deep_consent, null);
    const mc = c?.accepted_by ? await memberContext(db, c.accepted_by, a.org_id) : null;
    if (!mc || !can(mc.org, 'scan.run')) status = 'owner_not_member';
    else {
      try {
        batchId = (await startBatch(env, mc.org, mc.user, { profile_id: DEEP_PROFILE, source: 'SCHEDULE', consent: { accepted: true, text_version: c!.text_version ?? '' } })).id;
      } catch (e) { status = e instanceof HttpError ? e.code : 'error'; }
    }
    if (status === 'batch_active') await db.prepare('UPDATE org_automation SET deep_next_at = ? WHERE org_id = ?').bind(new Date(at.getTime() + 10 * 60_000).toISOString(), a.org_id).run();
    if (status === 'STARTED') out.started++; else out.skipped++;
    await db.prepare('UPDATE org_automation SET deep_last_status = ?, deep_last_batch_id = ? WHERE org_id = ?').bind(status, batchId, a.org_id).run();
  }
  if (at.getUTCMinutes() % 10 === 0) out.news_sent = await runNewsCheck(env, at);
  return out;
}

interface NewsRow { id: string; cve: string | null; title: string | null; vendor: string | null; product_name: string | null; cvss: number | null; kev: number; kev_ransomware: number; created_at: string; matched: number }

/** Announces advisories created since news_last_at: every new KEV entry (≥ news_min_cvss when set) and any advisory matched to the org. */
export async function runNewsCheck(env: Env, at = new Date()): Promise<number> {
  const db = env.DB;
  if (!(await botToken(env))) return 0;
  const orgs = (await db.prepare(`SELECT * FROM org_automation WHERE news_enabled = 1 LIMIT 50`).all<AutomationRow>()).results;
  let sent = 0;
  for (const a of orgs) {
    const since = a.news_last_at ?? at.toISOString();
    const rows = (await db.prepare(
      `SELECT v.id, v.cve, v.title, v.vendor, v.product_name, v.cvss, v.kev, v.kev_ransomware, v.created_at,
              EXISTS (SELECT 1 FROM intel_matches m WHERE m.org_id = ? AND m.advisory_id = v.id) AS matched
         FROM intel_advisories v
        WHERE v.created_at > ? AND (EXISTS (SELECT 1 FROM intel_matches m WHERE m.org_id = ? AND m.advisory_id = v.id)
              OR (v.kev = 1 AND (? IS NULL OR COALESCE(v.cvss, 10) >= ?)))
        ORDER BY matched DESC, v.created_at DESC LIMIT 40`,
    ).bind(a.org_id, since, a.org_id, a.news_min_cvss, a.news_min_cvss).all<NewsRow>()).results;
    await proposeChecks(db, a.org_id, rows.filter((r) => r.matched), at);
    // Little noise: what concerns the org goes out at once, general news once a day (08:00 Viet Nam time).
    if (!rows.some((r) => r.matched) && localParts(at, 'Asia/Ho_Chi_Minh').hour !== NEWS_HOUR) continue;
    const newest = (await db.prepare('SELECT MAX(created_at) AS m FROM intel_advisories WHERE created_at > ?').bind(since).first<{ m: string | null }>())?.m;
    if (newest) await db.prepare('UPDATE org_automation SET news_last_at = ? WHERE org_id = ?').bind(newest, a.org_id).run();
    if (!rows.length) continue;
    for (const c of await orgBotChats(env, a.org_id, 'intel.read')) {
      await tgSend(env, c.chatId, newsDigest(rows, c.lang)).catch(() => undefined);
      sent++;
    }
  }
  return sent;
}

export function newsDigest(rows: NewsRow[], lang: 'vi' | 'en'): string {
  const t = (vi: string, en: string) => (lang === 'en' ? en : vi);
  const matched = rows.filter((r) => r.matched).length;
  const lines = [`📰 ${b(t(`Tin bảo mật mới: ${rows.length}`, `New security advisories: ${rows.length}`))}`];
  if (matched) lines.push(`🎯 ${b(t(`${matched} tin liên quan tài sản của bạn`, `${matched} affect your assets`))}`);
  lines.push('');
  for (const r of rows.slice(0, NEWS_MAX_ITEMS)) {
    const tags = [r.matched ? '🎯' : '', r.kev ? 'KEV' : '', r.kev_ransomware ? 'ransomware' : '', r.cvss != null ? `CVSS ${r.cvss}` : ''].filter(Boolean).join(' · ');
    lines.push(`• <b>${esc(r.cve ?? r.id)}</b> ${esc([r.vendor, r.product_name].filter(Boolean).join(' '))}${tags ? ` — ${esc(tags)}` : ''}`);
    if (r.title) lines.push(`  <i>${esc(r.title.slice(0, 140))}</i>`);
  }
  if (rows.length > NEWS_MAX_ITEMS) lines.push(esc(t(`… và ${rows.length - NEWS_MAX_ITEMS} tin khác.`, `… and ${rows.length - NEWS_MAX_ITEMS} more.`)));
  lines.push('', esc(matched ? t('Đã có đề xuất kiểm tra, chờ bạn duyệt: /proposals', 'A check is proposed and waits for your approval: /proposals') : t('Không tin nào khớp hạ tầng của bạn. Chi tiết: /news', 'None matches your infrastructure. Details: /news')));
  return lines.join('\n');
}
