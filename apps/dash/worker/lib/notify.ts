// OWNER: monitoring/notifications (S5). Notification dispatcher (cron) over the shared event bus
// (notification_events, migration 0010).
//
// 1. Fan-out: claims undispatched events (conditional UPDATE … WHERE dispatched_at IS NULL, so overlapping
//    cron ticks never double-claim) and creates one delivery per matching ACTIVE channel of the same org.
//    UNIQUE(channel_id, event_id) makes fan-out idempotent. Event-level dedupe (same org + dedupe_key within
//    24 h) is done by lib/events.ts at emit time.
// 2. Rule match per channel: kinds ([] = all), min_severity, IMMEDIATE vs DIGEST, optional quiet hours in the
//    channel's timezone (deliveries wait until the quiet window ends; CRITICAL bypasses quiet hours).
// 3. Send: claims due deliveries (QUEUED, or SENDING whose 5-min lease expired), sends, and on failure retries
//    with backoff 1, 5, 15, 60 min → DEAD after MAX_ATTEMPTS (non-retryable errors are DEAD at once).
//    Each failed attempt increments the channel's consecutive failure counter; at CHANNEL_MAX_FAILURES the
//    channel is DISABLED, its pending deliveries SUPPRESSED, and an `integration.disabled` event is emitted.
// 4. Digest: once per local day at digest_hour, DIGEST deliveries of a channel are sent as one message.
import type { Env, Role, Severity } from './types';
import { MATRIX } from './rbac';
import { SEVERITIES } from './types';
import { auditStmt, type AuditAction } from './audit';
import { emitEventStmt } from './events';
import { redact } from './redact';
import { parseJson } from './util';
import { ChannelError, sendToChannel, type ChannelRow, type OutMessage } from './channels';
import { dashBase } from './mailer';

export const MAX_ATTEMPTS = 5;
export const BACKOFF_MIN = [1, 5, 15, 60];
export const CHANNEL_MAX_FAILURES = 10;
export const SEND_LEASE_S = 300;
const EVENT_BATCH = 200;
const SEND_BATCH = 25;

export const notifyAudit = (a: string) => a as AuditAction; // integration.* / monitor.* actions (audit.ts union is a shared seam)

/** Event kinds the UI offers in rules (producers may emit others; [] in a rule = everything). */
export const EVENT_KINDS = [
  'finding.new', 'finding.resolved', 'finding.regressed', 'header.regressed', 'scan.failed', 'scan.completed',
  'asset.discovered', 'cert.expiring', 'ownership.lapsed', 'monitor.blocked', 'integration.disabled',
  'intel.match', 'recheck.requested',
] as const;

/* ---------------- time zones (fixed offsets; none of the supported zones observe DST) ---------------- */
export const TZ_OFFSET_MIN: Record<string, number> = {
  'Asia/Ho_Chi_Minh': 420, 'Asia/Bangkok': 420, 'Asia/Jakarta': 420, 'Asia/Singapore': 480, 'Asia/Kuala_Lumpur': 480,
  'Asia/Manila': 480, 'Asia/Tokyo': 540, 'Asia/Seoul': 540, UTC: 0,
};
export const TIMEZONES = Object.keys(TZ_OFFSET_MIN);
const off = (tz: string) => (TZ_OFFSET_MIN[tz] ?? 420) * 60_000;
/** Local wall-clock parts in tz. */
export function localParts(at: Date, tz: string): { day: string; hour: number; minute: number; weekday: number } {
  const l = new Date(at.getTime() + off(tz));
  return { day: l.toISOString().slice(0, 10), hour: l.getUTCHours(), minute: l.getUTCMinutes(), weekday: l.getUTCDay() };
}
/** UTC instant of local `day` (YYYY-MM-DD) at `hour`:00 in tz. */
export function localToUtc(day: string, hour: number, tz: string): Date {
  return new Date(new Date(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`).getTime() - off(tz));
}

export function inQuiet(at: Date, ch: Pick<ChannelRow, 'quiet_start' | 'quiet_end' | 'timezone'>): boolean {
  if (ch.quiet_start === null || ch.quiet_end === null || ch.quiet_start === ch.quiet_end) return false;
  const h = localParts(at, ch.timezone).hour;
  return ch.quiet_start < ch.quiet_end ? h >= ch.quiet_start && h < ch.quiet_end : h >= ch.quiet_start || h < ch.quiet_end;
}
/** First instant at/after `at` outside the quiet window. */
export function quietEnd(at: Date, ch: Pick<ChannelRow, 'quiet_start' | 'quiet_end' | 'timezone'>): Date {
  if (!inQuiet(at, ch)) return at;
  const p = localParts(at, ch.timezone);
  let end = localToUtc(p.day, ch.quiet_end!, ch.timezone);
  if (end.getTime() <= at.getTime()) end = new Date(end.getTime() + 86400_000);
  return end;
}

export const sevRank = (s: string) => { const i = SEVERITIES.indexOf(s as Severity); return i < 0 ? SEVERITIES.length : i; };
export function ruleMatches(ch: Pick<ChannelRow, 'kinds' | 'min_severity'>, ev: { kind: string; severity: string }): boolean {
  const kinds = parseJson<string[]>(ch.kinds, []);
  if (kinds.length && !kinds.includes(ev.kind)) return false;
  // Platform health events about the channel itself always pass the severity floor.
  if (ev.kind === 'integration.disabled') return true;
  return sevRank(ev.severity) <= sevRank(ch.min_severity);
}

interface EventRow {
  id: string; org_id: string; kind: string; severity: string; title: string; body: string | null; object_type: string | null;
  object_id: string | null; asset_id: string | null; data: string; created_at: string; dispatched_at: string | null;
}
interface DeliveryRow { id: string; org_id: string; channel_id: string; event_id: string | null; status: string; attempts: number; next_attempt_at: string }

const iso = (d: Date) => d.toISOString();
const addMin = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

function linkFor(env: Env, ev: Pick<EventRow, 'org_id' | 'object_type' | 'object_id' | 'asset_id' | 'kind'>): string | null {
  const base = dashBase(env);
  if (!base) return null;
  const o = `${base}/o/${ev.org_id}`;
  if (ev.object_type === 'scan_run' && ev.object_id) return `${o}/scans/${ev.object_id}`;
  if (ev.kind === 'asset.discovered') return `${o}/assets/scope`;
  if (ev.asset_id) return `${o}/assets/${ev.asset_id}`;
  return `${o}/notifications`;
}

export function messageFor(env: Env, ev: EventRow, orgName?: string): OutMessage {
  const data = parseJson<Record<string, unknown>>(ev.data, {});
  return {
    kind: ev.kind, severity: ev.severity, title: ev.title, title_en: typeof data.title_en === 'string' ? data.title_en : null,
    body: ev.body, link: linkFor(env, ev), event_id: ev.id, created_at: ev.created_at, org_name: orgName,
    object_type: ev.object_type, object_id: ev.object_id, asset_id: ev.asset_id,
  };
}

/* ---------------- 1. fan-out ---------------- */
export async function fanOut(env: Env, at: Date): Promise<{ events: number; deliveries: number }> {
  const db = env.DB;
  const pending = (await db.prepare(`SELECT id FROM notification_events WHERE dispatched_at IS NULL ORDER BY created_at LIMIT ${EVENT_BATCH}`)
    .all<{ id: string }>()).results;
  if (!pending.length) return { events: 0, deliveries: 0 };
  const t = iso(at);
  const claimed = (await db.prepare(
    `UPDATE notification_events SET dispatched_at = ? WHERE id IN (${pending.map(() => '?').join(',')}) AND dispatched_at IS NULL RETURNING *`,
  ).bind(t, ...pending.map((p) => p.id)).all<EventRow>()).results;
  const orgIds = [...new Set(claimed.map((e) => e.org_id))];
  if (!orgIds.length) return { events: 0, deliveries: 0 };
  const channels = (await db.prepare(
    `SELECT * FROM notification_channels WHERE status = 'ACTIVE' AND org_id IN (${orgIds.map(() => '?').join(',')})`,
  ).bind(...orgIds).all<ChannelRow>()).results;
  const stmts: D1PreparedStatement[] = [];
  // Personal channels (a user-bound Telegram chat) only receive what that user may see in the dash:
  // finding.read in the org and, for project-scoped members, events on assets of their projects.
  const memberCache = new Map<string, { ok: boolean; projectIds: string[] | null } >();
  const assetProject = new Map<string, string | null>();
  const personalOk = async (ch: ChannelRow, ev: EventRow): Promise<boolean> => {
    const cfg = parseJson<{ user_id?: string; personal?: boolean }>(ch.config, {});
    if (!cfg.personal || !cfg.user_id) return true;
    const key = `${ch.org_id}:${cfg.user_id}`;
    if (!memberCache.has(key)) {
      const m = await db.prepare(`SELECT m.role, m.project_ids FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.user_id = ? AND u.disabled_at IS NULL`)
        .bind(ch.org_id, cfg.user_id).first<{ role: Role; project_ids: string | null }>();
      memberCache.set(key, { ok: !!m && MATRIX[m.role].includes('finding.read'), projectIds: m?.project_ids ? parseJson<string[]>(m.project_ids, []) : null });
    }
    const mem = memberCache.get(key)!;
    if (!mem.ok) return false;
    if (mem.projectIds === null) return true;
    if (!ev.asset_id) return false;
    if (!assetProject.has(ev.asset_id)) {
      assetProject.set(ev.asset_id, (await db.prepare('SELECT project_id FROM assets WHERE id = ? AND org_id = ?').bind(ev.asset_id, ev.org_id).first<{ project_id: string }>())?.project_id ?? null);
    }
    const pid = assetProject.get(ev.asset_id);
    return !!pid && mem.projectIds.includes(pid);
  };
  for (const ev of claimed) {
    for (const ch of channels) {
      if (ch.org_id !== ev.org_id || !ruleMatches(ch, ev)) continue;
      if (!(await personalOk(ch, ev))) continue;
      const digest = ch.mode === 'DIGEST' && ev.kind !== 'integration.disabled';
      const when = digest || ev.severity === 'CRITICAL' ? at : quietEnd(at, ch);
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO notification_deliveries (id, org_id, channel_id, event_id, status, attempts, next_attempt_at, created_at)
         VALUES (?,?,?,?,?,0,?,?)`,
      ).bind(`ndl_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`, ev.org_id, ch.id, ev.id, digest ? 'DIGEST' : 'QUEUED', iso(when), t));
    }
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return { events: claimed.length, deliveries: stmts.length };
}

/* ---------------- failure accounting ---------------- */
async function recordFailure(env: Env, ch: ChannelRow, err: ChannelError, at: Date): Promise<boolean> {
  const db = env.DB;
  const msg = redact(`${err.code}: ${err.message}`, 300);
  const row = await db.prepare(
    `UPDATE notification_channels SET failure_count = failure_count + 1, last_error = ?, updated_at = ? WHERE id = ? AND org_id = ? RETURNING failure_count, status`,
  ).bind(msg, iso(at), ch.id, ch.org_id).first<{ failure_count: number; status: string }>();
  if (!row || row.status !== 'ACTIVE' || row.failure_count < CHANNEL_MAX_FAILURES) return false;
  const res = await db.prepare(
    `UPDATE notification_channels SET status = 'DISABLED', disabled_reason = 'too_many_failures', updated_at = ? WHERE id = ? AND org_id = ? AND status = 'ACTIVE'`,
  ).bind(iso(at), ch.id, ch.org_id).run();
  if (!res.meta.changes) return false;
  await db.batch([
    db.prepare(`UPDATE notification_deliveries SET status = 'SUPPRESSED', last_error = 'channel_disabled' WHERE channel_id = ? AND status IN ('QUEUED','DIGEST')`).bind(ch.id),
    auditStmt(db, { orgId: ch.org_id, actor: 'system', actorLabel: 'notification-dispatcher', action: notifyAudit('integration.auto_disable'),
      objectType: 'notification_channel', objectId: ch.id, meta: { kind: ch.kind, failures: row.failure_count, last_error: msg } }),
    emitEventStmt(db, {
      orgId: ch.org_id, kind: 'integration.disabled', severity: 'HIGH', objectType: 'notification_channel', objectId: ch.id,
      title: `Kênh thông báo "${ch.name}" đã bị tắt sau ${row.failure_count} lần gửi lỗi liên tiếp`,
      body: `Lỗi gần nhất: ${msg}. Kiểm tra cấu hình rồi bật lại kênh trong Cài đặt thông báo.`,
      data: { title_en: `Notification channel "${ch.name}" was disabled after ${row.failure_count} consecutive failures`, channel_kind: ch.kind },
      dedupeKey: `integration.disabled:${ch.id}`,
    }),
  ]);
  return true;
}

async function recordSuccess(env: Env, ch: ChannelRow, at: Date): Promise<void> {
  await env.DB.prepare(`UPDATE notification_channels SET failure_count = 0, last_error = NULL, last_success_at = ?, retry_after = NULL WHERE id = ? AND org_id = ?`)
    .bind(iso(at), ch.id, ch.org_id).run();
}

/* ---------------- 2. send due deliveries ---------------- */
export async function sendDue(env: Env, at: Date, deadline: number): Promise<{ sent: number; failed: number; dead: number; disabled: number; suppressed: number }> {
  const db = env.DB;
  const t = iso(at);
  const out = { sent: 0, failed: 0, dead: 0, disabled: 0, suppressed: 0 };
  const due = (await db.prepare(
    `UPDATE notification_deliveries SET status = 'SENDING', next_attempt_at = ?
      WHERE id IN (SELECT id FROM notification_deliveries WHERE status IN ('QUEUED','SENDING') AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ${SEND_BATCH})
        AND status IN ('QUEUED','SENDING') AND next_attempt_at <= ?
      RETURNING *`,
  ).bind(iso(new Date(at.getTime() + SEND_LEASE_S * 1000)), t, t).all<DeliveryRow>()).results;
  const chCache = new Map<string, ChannelRow | null>();
  const orgName = new Map<string, string>();
  for (const d of due) {
    if (Date.now() > deadline) {
      await db.prepare(`UPDATE notification_deliveries SET status = 'QUEUED', next_attempt_at = ? WHERE id = ? AND status = 'SENDING'`).bind(t, d.id).run();
      continue;
    }
    if (!chCache.has(d.channel_id)) {
      chCache.set(d.channel_id, await db.prepare('SELECT * FROM notification_channels WHERE id = ? AND org_id = ?').bind(d.channel_id, d.org_id).first<ChannelRow>());
    }
    const ch = chCache.get(d.channel_id);
    const ev = d.event_id ? await db.prepare('SELECT * FROM notification_events WHERE id = ? AND org_id = ?').bind(d.event_id, d.org_id).first<EventRow>() : null;
    if (!ch || ch.status !== 'ACTIVE' || !ev) {
      out.suppressed++;
      await db.prepare(`UPDATE notification_deliveries SET status = 'SUPPRESSED', last_error = ? WHERE id = ?`).bind(!ev ? 'event_missing' : 'channel_inactive', d.id).run();
      continue;
    }
    if (!orgName.has(d.org_id)) orgName.set(d.org_id, (await db.prepare('SELECT name FROM organizations WHERE id = ?').bind(d.org_id).first<{ name: string }>())?.name ?? '');
    try {
      await sendToChannel(env, ch, messageFor(env, ev, orgName.get(d.org_id)));
      await db.prepare(`UPDATE notification_deliveries SET status = 'SENT', attempts = attempts + 1, sent_at = ?, last_error = NULL WHERE id = ?`).bind(iso(new Date()), d.id).run();
      await recordSuccess(env, ch, at);
      out.sent++;
    } catch (e) {
      const err = e instanceof ChannelError ? e : new ChannelError('error', String(e), true);
      const attempts = d.attempts + 1;
      const dead = !err.retryable || attempts >= MAX_ATTEMPTS;
      const next = addMin(at, BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1]);
      await db.prepare(`UPDATE notification_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?`)
        .bind(dead ? 'DEAD' : 'QUEUED', attempts, iso(next), redact(`${err.code}: ${err.message}`, 300), d.id).run();
      if (dead) out.dead++; else out.failed++;
      if (await recordFailure(env, ch, err, at)) { out.disabled++; chCache.set(ch.id, { ...ch, status: 'DISABLED' }); }
    }
  }
  return out;
}

/* ---------------- 3. digests ---------------- */
export async function sendDigests(env: Env, at: Date, deadline: number): Promise<{ digests: number; items: number }> {
  const db = env.DB;
  const chans = (await db.prepare(`SELECT * FROM notification_channels WHERE status = 'ACTIVE' AND mode = 'DIGEST' AND (retry_after IS NULL OR retry_after <= ?) LIMIT 50`)
    .bind(iso(at)).all<ChannelRow>()).results;
  const out = { digests: 0, items: 0 };
  for (const ch of chans) {
    if (Date.now() > deadline) break;
    const p = localParts(at, ch.timezone);
    if (p.hour < ch.digest_hour || ch.last_digest_day === p.day) continue;
    const rows = (await db.prepare(
      `SELECT d.id AS delivery_id, e.* FROM notification_deliveries d JOIN notification_events e ON e.id = d.event_id AND e.org_id = d.org_id
        WHERE d.channel_id = ? AND d.status = 'DIGEST' ORDER BY e.created_at LIMIT 200`,
    ).bind(ch.id).all<EventRow & { delivery_id: string }>()).results;
    if (!rows.length) {
      await db.prepare('UPDATE notification_channels SET last_digest_day = ? WHERE id = ?').bind(p.day, ch.id).run();
      continue;
    }
    const org = await db.prepare('SELECT name FROM organizations WHERE id = ?').bind(ch.org_id).first<{ name: string }>();
    rows.sort((a, b) => sevRank(a.severity) - sevRank(b.severity));
    const msg: OutMessage = {
      kind: 'digest', severity: rows[0].severity, title: 'Bản tin hằng ngày', title_en: 'Daily digest', org_name: org?.name,
      link: dashBase(env) ? `${dashBase(env)}/o/${ch.org_id}/notifications` : null,
      items: rows.map((r) => ({ kind: r.kind, severity: r.severity, title: r.title, title_en: parseJson<{ title_en?: string }>(r.data, {}).title_en ?? null, created_at: r.created_at })),
    };
    try {
      await sendToChannel(env, ch, msg);
      const ids = rows.map((r) => r.delivery_id);
      const t = iso(new Date());
      for (let i = 0; i < ids.length; i += 90) {
        const chunk = ids.slice(i, i + 90);
        await db.prepare(`UPDATE notification_deliveries SET status = 'SENT', attempts = attempts + 1, sent_at = ? WHERE id IN (${chunk.map(() => '?').join(',')}) AND status = 'DIGEST'`)
          .bind(t, ...chunk).run();
      }
      await db.prepare('UPDATE notification_channels SET last_digest_day = ? WHERE id = ?').bind(p.day, ch.id).run();
      await recordSuccess(env, ch, at);
      out.digests++; out.items += rows.length;
    } catch (e) {
      const err = e instanceof ChannelError ? e : new ChannelError('error', String(e), true);
      const disabled = await recordFailure(env, ch, err, at);
      if (!disabled) {
        const fresh = await db.prepare('SELECT failure_count FROM notification_channels WHERE id = ?').bind(ch.id).first<{ failure_count: number }>();
        const n = Math.max(1, fresh?.failure_count ?? 1);
        await db.prepare('UPDATE notification_channels SET retry_after = ? WHERE id = ?')
          .bind(iso(addMin(at, BACKOFF_MIN[Math.min(n, BACKOFF_MIN.length) - 1])), ch.id).run();
      }
    }
  }
  return out;
}

/** Cron entry: fan-out, immediate sends, digests. `budgetMs` bounds the send loop. */
export async function dispatchNotifications(env: Env, at = new Date(), budgetMs = 8000): Promise<Record<string, number>> {
  const deadline = Date.now() + budgetMs;
  const f = await fanOut(env, at);
  const s = await sendDue(env, at, deadline);
  const d = await sendDigests(env, at, deadline);
  return { ...f, ...s, ...d };
}

/* ---------------- in-app visibility ---------------- */
/** SQL restricting notification_events (alias e) to what a member may see (project-scoped members: own projects' assets only). */
export function eventVisibility(projectIds: string[] | null): { sql: string; binds: string[] } {
  if (projectIds === null) return { sql: '1=1', binds: [] };
  if (!projectIds.length) return { sql: '1=0', binds: [] };
  return {
    sql: `e.asset_id IS NOT NULL AND EXISTS (SELECT 1 FROM assets a WHERE a.id = e.asset_id AND a.org_id = e.org_id AND a.project_id IN (${projectIds.map(() => '?').join(',')}))`,
    binds: projectIds,
  };
}
