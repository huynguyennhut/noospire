// One pinned message per linked private chat that shows the system is alive. The every-minute cron edits it in
// place (an edit makes no sound), so the chat stays quiet. A NEW message is sent only for:
//   - findings of severity HIGH/CRITICAL that did not exist before (grouped in one message), and
//   - a part of the infrastructure that has been down for INFRA_BAD_TICKS minutes (once per outage).
// Finished deep scans arrive as one PDF (lib/automation.ts → report-jobs.ts).
import type { Env } from '../types';
import { can } from '../rbac';
import { isBotActive } from '../botkey';
import { openSecret } from '../channels';
import { now, parseJson } from '../util';
import { redact } from '../redact';
import { localParts } from '../notify';
import { memberContext, type TgChatRow } from './link';
import { b, esc, tgCall, tgEdit, tgSend, type TgButton } from './render';
import { botToken } from './token';
import { HOST_STALE_MS, hostSeen } from './webhook';
import type { TgCommand } from './types';

export const INFRA_BAD_TICKS = 10;
const RUNNER_STALE_MS = 5 * 60_000;
const TZ = 'Asia/Ho_Chi_Minh';
const OPEN = `('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION','REOPENED')`;
const ADMIN_URL = 'https://t.me/nhutnhd';

/** HH:MM in Viet Nam time, with the date when it is not today. */
export function vnTime(iso: string | null | undefined, at = new Date()): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const hm = new Date(d.getTime() + 7 * 3600_000).toISOString().slice(11, 16);
  const day = localParts(d, TZ).day;
  return day === localParts(at, TZ).day ? hm : `${hm} ${day.slice(8, 10)}/${day.slice(5, 7)}`;
}

export interface Infra { host: 'alive' | 'cloud'; hostAt: number; runner: 'alive' | 'down' | 'none'; runnerAt: string | null }
export async function infraState(env: Env): Promise<Infra> {
  const [seen, r] = await Promise.all([hostSeen(env),
    env.DB.prepare('SELECT MAX(last_heartbeat_at) AS at FROM runners WHERE disabled_at IS NULL').first<{ at: string | null }>()]);
  return {
    host: seen > Date.now() - HOST_STALE_MS ? 'alive' : 'cloud', hostAt: seen,
    runner: !r?.at ? 'none' : Date.parse(r.at) > Date.now() - RUNNER_STALE_MS ? 'alive' : 'down', runnerAt: r?.at ?? null,
  };
}

interface BatchLite { id: string; source: string; profile_id: string; status: string; items: string; pending: string; total: number; finished_at: string | null }
export async function statusText(env: Env, orgId: string, orgName: string, lang: 'vi' | 'en', infra: Infra, at = new Date()): Promise<string> {
  const t = (vi: string, en: string) => (lang === 'en' ? en : vi);
  const db = env.DB;
  const [auto, batch, runs, sev, feed, assets] = await Promise.all([
    db.prepare('SELECT scan_enabled, next_scan_at, deep_enabled, deep_next_at FROM org_automation WHERE org_id = ?').bind(orgId)
      .first<{ scan_enabled: number; next_scan_at: string | null; deep_enabled: number; deep_next_at: string | null }>(),
    db.prepare('SELECT id, source, profile_id, status, items, pending, total, finished_at FROM scan_batches WHERE org_id = ? ORDER BY created_at DESC LIMIT 1').bind(orgId).first<BatchLite>(),
    db.prepare(`SELECT r.id, a.name, r.profile_id, (SELECT j.engine_id FROM scan_jobs j WHERE j.run_id = r.id AND j.status = 'LEASED' LIMIT 1) AS engine
                  FROM scan_runs r JOIN assets a ON a.id = r.asset_id WHERE r.org_id = ? AND r.status IN ('QUEUED','RUNNING') ORDER BY r.created_at LIMIT 4`)
      .bind(orgId).all<{ id: string; name: string; profile_id: string; engine: string | null }>(),
    db.prepare(`SELECT severity, COUNT(*) AS n FROM findings WHERE org_id = ? AND status IN ${OPEN} GROUP BY severity`).bind(orgId).all<{ severity: string; n: number }>(),
    db.prepare(`SELECT MAX(updated_at) AS at FROM intel_advisories`).first<{ at: string | null }>().catch(() => null),
    db.prepare(`SELECT COUNT(*) AS n FROM assets WHERE org_id = ? AND archived_at IS NULL AND scope_status = 'IN_SCOPE' AND verification_status IN ('VERIFIED','INHERITED')`).bind(orgId).first<{ n: number }>(),
  ]);
  const ok = infra.runner !== 'down';
  const by = Object.fromEntries(sev.results.map((x) => [x.severity, x.n])) as Record<string, number>;
  const lines = [
    `${ok ? '🟢' : '🟠'} ${b(ok ? t('NoosPire đang chạy', 'NoosPire is running') : t('NoosPire đang chạy, có phần gặp sự cố', 'NoosPire is running with a problem'))} · ${esc(vnTime(at.toISOString(), at))}`,
    `🏢 ${esc(orgName)} · ${esc(t(`${assets?.n ?? 0} tài sản trong phạm vi`, `${assets?.n ?? 0} assets in scope`))}`,
    '',
    `🤖 Bot: ${esc(infra.host === 'alive' ? t('đang chạy', 'running') : t('đang chạy (máy dự phòng)', 'running (standby)'))}`,
    `🛰 ${esc(t('Máy quét', 'Scanner'))}: ${esc(infra.runner === 'alive' ? t('đang chạy', 'running') : infra.runner === 'none' ? t('chưa cài', 'not installed') : t(`mất kết nối từ ${vnTime(infra.runnerAt, at)}`, `offline since ${vnTime(infra.runnerAt, at)}`))}`,
  ];
  const active = runs.results;
  const live = batch && (batch.status === 'QUEUED' || batch.status === 'RUNNING') ? batch : null;
  if (active.length || live) {
    lines.push('', `📡 ${b(t('Đang quét', 'Scanning'))}${live ? ` · ${esc(live.profile_id === 'QUICK' ? t('kiểm tra cấu hình', 'configuration check') : t('quét sâu', 'deep scan'))}` : ''}`);
    if (live) {
      const items = parseJson<{ run_id?: string }[]>(live.items, []);
      const runIds = new Set(items.map((x) => x.run_id));
      const done = Math.max(0, items.length - active.filter((x) => runIds.has(x.id)).length);
      const p = live.total ? Math.round((done / live.total) * 10) : 0;
      lines.push(`${'▰'.repeat(p)}${'▱'.repeat(10 - p)} ${done}/${live.total}`);
    }
    for (const r of active) lines.push(`• ${esc(r.name)}${r.engine ? ` · <i>${esc(r.engine)}</i>` : ''}`);
  } else {
    lines.push('', `💤 ${esc(t('Không có lượt quét nào đang chạy', 'No scan is running'))}`);
    if (batch?.finished_at) lines.push(`✅ ${esc(t('Quét xong gần nhất', 'Last finished'))}: ${esc(vnTime(batch.finished_at, at))}`);
  }
  if (auto?.scan_enabled && auto.next_scan_at) lines.push(`⏱ ${esc(t('Kiểm tra cấu hình kế tiếp', 'Next configuration check'))}: ${esc(vnTime(auto.next_scan_at, at))}`);
  if (auto?.deep_enabled && auto.deep_next_at) lines.push(`🌙 ${esc(t('Quét sâu kế tiếp', 'Next deep scan'))}: ${esc(vnTime(auto.deep_next_at, at))}`);
  lines.push('', `🚨 ${esc(t('Lỗ hổng đang mở', 'Open findings'))}: 🔴 ${by.CRITICAL ?? 0}  🟠 ${by.HIGH ?? 0}  🟡 ${by.MEDIUM ?? 0}  🟢 ${by.LOW ?? 0}`);
  if (feed?.at) lines.push(`📰 ${esc(t('Tin bảo mật cập nhật', 'Security news updated'))}: ${esc(vnTime(feed.at, at))}`);
  lines.push('', `<i>${esc(t('Tin ghim này tự cập nhật mỗi phút.', 'This pinned message updates every minute.'))}</i>`);
  return lines.join('\n');
}

interface Card { chat_ref: string; org_id: string; message_id: number | null; infra_state: string; bad_ticks: number; alerts_since: string }
interface NewFinding { id: string; title: string; severity: string; confidence: string | null; asset: string; created_at: string }

const buttonsFor = (env: Env, lang: 'vi' | 'en'): TgButton[][] => (env.DASH_URL?.startsWith('https://')
  ? [[{ text: lang === 'en' ? '🌐 Open dash' : '🌐 Mở trang quản trị', url: env.DASH_URL }, { text: lang === 'en' ? '👤 Admin' : '👤 Liên hệ admin', url: ADMIN_URL }]] : []);

/** Cron, every minute. Errors in one chat never affect another. */
export async function statusCardsTick(env: Env, at = new Date()): Promise<{ cards: number; alerts: number }> {
  const out = { cards: 0, alerts: 0 };
  if (!(await botToken(env))) return out;
  const db = env.DB;
  const chats = (await db.prepare(
    `SELECT c.* FROM telegram_chats c JOIN organizations o ON o.id = c.active_org_id AND o.status = 'ACTIVE' WHERE c.chat_type = 'private' LIMIT 50`,
  ).all<TgChatRow>()).results;
  if (!chats.length) return out;
  const infra = await infraState(env);
  const bad = infra.runner === 'down' ? 'runner' : 'ok';
  for (const link of chats) {
    try {
      const orgId = link.active_org_id!;
      if (!(await isBotActive(db, orgId))) continue;
      const mc = await memberContext(db, link.user_id, orgId);
      if (!mc || !can(mc.org, 'scan.read')) continue;
      const chatId = (await openSecret(env, { id: `tgchat:${link.chat_ref}`, secret_enc: link.chat_id_enc })).chat_id;
      if (!chatId) continue;
      const lang = link.locale === 'en' ? 'en' : 'vi';
      const t = (vi: string, en: string) => (lang === 'en' ? en : vi);
      const stamp = at.toISOString();
      await db.prepare(`INSERT OR IGNORE INTO tg_status_cards (chat_ref, org_id, infra_state, alerts_since, updated_at) VALUES (?,?,?,?,?)`).bind(link.chat_ref, orgId, bad, stamp, stamp).run();
      const card = (await db.prepare('SELECT * FROM tg_status_cards WHERE chat_ref = ? AND org_id = ?').bind(link.chat_ref, orgId).first<Card>())!;

      // 1. the card itself
      const html = await statusText(env, orgId, mc.orgName, lang, infra, at);
      const buttons = buttonsFor(env, lang);
      let messageId = card.message_id;
      if (messageId !== null) {
        try { await tgEdit(env, chatId, messageId, html, buttons); }
        catch (e) { if (!/http_400/.test(String((e as { code?: string }).code ?? ''))) throw e; messageId = null; } // deleted by the user → new card
      }
      if (messageId === null) {
        messageId = await tgSend(env, chatId, html, { buttons });
        if (messageId !== null) await tgCall(env, 'pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: true }).catch(() => undefined);
      }
      out.cards++;

      // 2. new serious findings, once
      let since = card.alerts_since;
      if (can(mc.org, 'finding.read') && mc.org.projectIds === null) {
        const rows = (await db.prepare(`SELECT f.id, f.title, f.severity, f.confidence, f.created_at, a.name AS asset FROM findings f JOIN assets a ON a.id = f.asset_id
            WHERE f.org_id = ? AND f.created_at > ? AND f.severity IN ('CRITICAL','HIGH') AND f.status IN ${OPEN} ORDER BY f.created_at LIMIT 50`).bind(orgId, since).all<NewFinding>()).results;
        // A personal notification channel already announces findings to this chat.
        const own = rows.length ? await db.prepare(`SELECT 1 FROM notification_channels WHERE org_id = ? AND kind = 'TELEGRAM' AND status = 'ACTIVE' AND json_extract(config, '$.chat_ref') = ?`).bind(orgId, link.chat_ref).first() : null;
        if (rows.length) {
          since = rows[rows.length - 1].created_at;
          // Saved before sending: a retry must not repeat the alert.
          await db.prepare('UPDATE tg_status_cards SET alerts_since = ? WHERE chat_ref = ? AND org_id = ?').bind(since, link.chat_ref, orgId).run();
          if (!own) { await tgSend(env, chatId, alertText(rows, t)); out.alerts++; }
        }
      }

      // 3. infrastructure trouble, once per outage
      let { infra_state: told, bad_ticks: ticks } = card;
      if (bad === 'ok') { ticks = 0; told = 'ok'; }
      else if (told !== bad && ++ticks >= INFRA_BAD_TICKS) {
        told = bad;
        await tgSend(env, chatId, `⚠️ ${b(t('Máy quét mất kết nối', 'The scanner is offline'))}\n${esc(t(`Từ ${vnTime(infra.runnerAt, at)}. Quét sâu tạm dừng; bot và kiểm tra cấu hình vẫn chạy.`, `Since ${vnTime(infra.runnerAt, at)}. Deep scans are paused; the bot and configuration checks still run.`))}`);
        out.alerts++;
      }
      await db.prepare('UPDATE tg_status_cards SET message_id = ?, infra_state = ?, bad_ticks = ?, updated_at = ? WHERE chat_ref = ? AND org_id = ?')
        .bind(messageId, told, ticks, now(), link.chat_ref, orgId).run();
    } catch (e) { console.error('status card', redact(e instanceof Error ? e.message : String(e), 160)); }
  }
  return out;
}

export function alertText(rows: Pick<NewFinding, 'id' | 'title' | 'severity' | 'asset' | 'confidence'>[], t: (vi: string, en: string) => string): string {
  const seen = new Map<string, { n: number; r: typeof rows[number] }>();
  for (const r of rows) { const k = `${r.title}|${r.asset}`; const x = seen.get(k); if (x) x.n++; else seen.set(k, { n: 1, r }); }
  const list = [...seen.values()];
  const lines = [`🚨 ${b(t(`Phát hiện mới mức Cao trở lên: ${list.length}`, `New high or critical findings: ${list.length}`))}`];
  for (const { r, n } of list.slice(0, 8)) {
    lines.push(`${r.severity === 'CRITICAL' ? '🔴' : '🟠'} ${esc(redact(r.title, 140))}${n > 1 ? ` (×${n})` : ''}\n   ${esc(r.asset)}${r.confidence && r.confidence !== 'HIGH' && r.confidence !== 'CONFIRMED' ? ` · <i>${esc(t('cần xác minh', 'needs verification'))}</i>` : ''}`);
  }
  if (list.length > 8) lines.push(esc(t(`… và ${list.length - 8} mục khác`, `… and ${list.length - 8} more`)));
  lines.push('', esc(t('Xem: /findings', 'See: /findings')));
  return lines.join('\n');
}

/** /live — a fresh status card at the bottom of the chat (the old one stops updating). */
export const liveCmd: TgCommand = {
  name: 'live', aliases: ['trangthai'], action: 'scan.read',
  description: { vi: 'Ghim thẻ trạng thái hệ thống', en: 'Pin the live status card' },
  async handle(ctx) {
    await ctx.db.prepare('UPDATE tg_status_cards SET message_id = NULL WHERE chat_ref = ? AND org_id = ?').bind(ctx.chatRef, ctx.org!.orgId).run();
    await ctx.reply(`📌 ${esc(ctx.t('Thẻ trạng thái mới sẽ xuất hiện trong một phút.', 'A new status card appears within a minute.'))}`);
  },
};
