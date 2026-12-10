// OWNER: monitoring/notifications (S5). Scheduled monitors.
//
// - SCAN monitors run a scan profile on one asset through lib/orchestrator.ts createRun — the very same gates as
//   a manual run (org ACTIVE, project scope, ownership VERIFIED/INHERITED, scope IN_SCOPE, consent for L1,
//   per-org concurrency, daily quota, engine selection). Nothing here bypasses them. The run is attributed to
//   the member who created the monitor; it must still be a member allowed to run scans, else the monitor pauses.
//   L1 profiles (STANDARD/ADVANCED) need a standing consent recorded on the monitor (text version must still be
//   current: when the consent text changes, the monitor stops until someone re-consents).
// - CT_DISCOVERY monitors (auto-provisioned weekly for every VERIFIED DOMAIN) re-run Certificate Transparency
//   discovery: new names become SUBDOMAIN assets with scope_status PENDING_APPROVAL (never auto-approved) and an
//   `asset.discovered` event each. The same crt.sh answer gives each known host's newest certificate not_after,
//   which drives `cert.expiring` (see CERT_* below; Workers cannot read the served TLS certificate, so CT is the
//   expiry source — it reflects the newest *issued* certificate, not necessarily the one deployed).
// - The cron picks due monitors in small batches; every slot gets a stable per-monitor jitter (0–9 min) so
//   monitors with the same hour do not all start in the same minute. A slot is claimed with a conditional
//   UPDATE so overlapping cron ticks never start it twice; the scan idempotency key is `mon:<id>:<slot>`.
import type { Env, OrgContext, OrgLimits, OrgStatus, Role, SessionUser } from './types';
import { DEFAULT_LIMITS } from './types';
import { HttpError } from './errors';
import { can } from './rbac';
import { auditStmt } from './audit';
import { emitEventStmt } from './events';
import { createRun, hostOf } from './orchestrator';
import { CT_MAX_BYTES, MAX_NEW_NAMES, parseCtNames } from './discovery';
import { assetHostname, netDeps, recomputeOrg, runStmts } from './ownership';
import { safeFetch } from './net';
import { localParts, localToUtc, TZ_OFFSET_MIN } from './notify';
import { id as newId, parseJson } from './util';
import { redact } from './redact';

export const TICK_BATCH = 5;
export const JITTER_MAX_MIN = 9;
export const CT_PROVISION_BATCH = 50;
export const CT_RETRY_HOURS = 6;
export const CERT_WARN_DAYS = 21;
export const CERT_HIGH_DAYS = 7;
const MAX_DISCOVERED_EVENTS = 20;

export interface MonitorRow {
  id: string; org_id: string; project_id: string; asset_id: string; kind: 'SCAN' | 'CT_DISCOVERY'; profile_id: string;
  cadence: 'DAILY' | 'WEEKLY'; hour: number; weekday: number | null; timezone: string; enabled: number; consent: string | null;
  next_run_at: string | null; last_run_at: string | null; last_run_id: string | null; last_status: string | null; last_error: string | null;
  consecutive_failures: number; created_by: string | null; created_at: string; updated_at: string;
}

/* ---------------- schedule ---------------- */
/** Stable 0..JITTER_MAX_MIN minute offset (+ seconds) per monitor id. */
export function jitterMs(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % ((JITTER_MAX_MIN + 1) * 60)) * 1000;
}

/** Next scheduled instant strictly after `after` (local hour/weekday in the monitor's timezone, plus jitter). */
export function nextRunAt(m: Pick<MonitorRow, 'id' | 'cadence' | 'hour' | 'weekday' | 'timezone'>, after: Date): string {
  const tz = TZ_OFFSET_MIN[m.timezone] !== undefined ? m.timezone : 'Asia/Ho_Chi_Minh';
  const j = jitterMs(m.id);
  const p = localParts(after, tz);
  for (let d = 0; d <= 8; d++) {
    const day = new Date(Date.parse(`${p.day}T00:00:00.000Z`) + d * 86400_000).toISOString().slice(0, 10);
    if (m.cadence === 'WEEKLY' && new Date(`${day}T00:00:00.000Z`).getUTCDay() !== (m.weekday ?? 1)) continue;
    const at = new Date(localToUtc(day, m.hour, tz).getTime() + j);
    if (at.getTime() > after.getTime()) return at.toISOString();
  }
  return new Date(after.getTime() + 7 * 86400_000).toISOString();
}

/* ---------------- system org context for scheduled runs ---------------- */
async function contextFor(db: D1Database, m: MonitorRow): Promise<{ org: OrgContext; user: SessionUser } | { blocked: string; disable: boolean }> {
  const o = await db.prepare('SELECT status, plan, limits, settings FROM organizations WHERE id = ?').bind(m.org_id)
    .first<{ status: OrgStatus; plan: string; limits: string; settings: string }>();
  if (!o) return { blocked: 'org_missing', disable: true };
  if (!m.created_by) return { blocked: 'creator_not_member', disable: true };
  const mem = await db.prepare(
    `SELECT m.role, m.project_ids, u.id, u.email, u.name, u.locale, u.disabled_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND m.user_id = ?`,
  ).bind(m.org_id, m.created_by).first<{ role: Role; project_ids: string | null; id: string; email: string; name: string; locale: string; disabled_at: string | null }>();
  if (!mem || mem.disabled_at) return { blocked: 'creator_not_member', disable: true };
  const org: OrgContext = {
    orgId: m.org_id, role: mem.role, projectIds: mem.project_ids ? parseJson<string[]>(mem.project_ids, []) : null,
    settings: parseJson(o.settings, {}), status: o.status, plan: o.plan,
    limits: { ...DEFAULT_LIMITS, ...parseJson<Partial<OrgLimits>>(o.limits, {}) },
  };
  if (!can(org, 'scan.run')) return { blocked: 'creator_cannot_scan', disable: true };
  return { org, user: { id: mem.id, email: mem.email, name: mem.name, locale: mem.locale } };
}

const PERMANENT = new Set(['not_found', 'invalid_target', 'no_engines']);
const RETRY_SOON = new Set(['concurrency_limit']);

async function block(env: Env, m: MonitorRow, code: string, at: Date, disable: boolean): Promise<void> {
  const db = env.DB;
  const t = at.toISOString();
  const asset = await db.prepare('SELECT name FROM assets WHERE id = ? AND org_id = ?').bind(m.asset_id, m.org_id).first<{ name: string }>();
  const where = asset?.name ?? m.asset_id;
  await db.batch([
    db.prepare(`UPDATE monitors SET last_status = 'BLOCKED', last_error = ?, consecutive_failures = consecutive_failures + 1, last_run_at = ?,
                       enabled = CASE WHEN ? THEN 0 ELSE enabled END, updated_at = ? WHERE id = ? AND org_id = ?`)
      .bind(code, t, disable ? 1 : 0, t, m.id, m.org_id),
    emitEventStmt(db, {
      orgId: m.org_id, assetId: m.asset_id, kind: 'monitor.blocked', severity: 'MEDIUM', objectType: 'monitor', objectId: m.id,
      title: `Lịch giám sát ${m.kind === 'SCAN' ? m.profile_id : 'CT'} cho ${where} không chạy được (${code})${disable ? ' và đã tạm dừng' : ''}`,
      data: { title_en: `Scheduled ${m.kind === 'SCAN' ? m.profile_id : 'CT discovery'} for ${where} could not run (${code})${disable ? ' and was paused' : ''}`, code, disabled: disable },
      dedupeKey: `monitor.blocked:${m.id}:${code}`,
    }),
  ]);
}

/* ---------------- SCAN monitor ---------------- */
async function runScanMonitor(env: Env, m: MonitorRow, slot: string, at: Date): Promise<string> {
  const ctx = await contextFor(env.DB, m);
  if ('blocked' in ctx) { await block(env, m, ctx.blocked, at, ctx.disable); return ctx.blocked; }
  const consent = parseJson<{ text_version?: string } | null>(m.consent, null);
  try {
    const { run } = await createRun(env, ctx.org, ctx.user, {
      asset_id: m.asset_id, profile_id: m.profile_id, consent: consent?.text_version ? { accepted: true, text_version: consent.text_version } : null,
    }, `mon:${m.id}:${slot}`, 'SCHEDULE');
    await env.DB.prepare(`UPDATE monitors SET last_run_id = ?, last_run_at = ?, last_status = ?, last_error = NULL, updated_at = ? WHERE id = ? AND org_id = ?`)
      .bind(run.id, at.toISOString(), run.status, at.toISOString(), m.id, m.org_id).run();
    return 'started';
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (RETRY_SOON.has(e.code)) {
      await env.DB.prepare(`UPDATE monitors SET next_run_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND org_id = ?`)
        .bind(new Date(at.getTime() + 10 * 60_000).toISOString(), e.code, at.toISOString(), m.id, m.org_id).run();
      return e.code;
    }
    await block(env, m, e.code, at, PERMANENT.has(e.code));
    return e.code;
  }
}

/* ---------------- CT discovery monitor ---------------- */
interface CtEntry { name_value?: string; common_name?: string; not_after?: string; not_before?: string }

/** Newest not_after per host among CT entries that cover it (exact name or a matching *.parent wildcard). */
export function certExpiry(body: string, hosts: string[]): Map<string, string> {
  let entries: CtEntry[] = [];
  try { const j = JSON.parse(body); if (Array.isArray(j)) entries = j as CtEntry[]; } catch { return new Map(); }
  const out = new Map<string, string>();
  const want = new Set(hosts);
  for (const e of entries) {
    if (!e?.not_after) continue;
    const na = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(e.not_after) ? `${e.not_after.slice(0, 19)}Z` : null;
    if (!na) continue;
    const names = `${e.name_value ?? ''}\n${e.common_name ?? ''}`.toLowerCase().split(/\s+/).filter(Boolean);
    for (const n of names) {
      const covered = n.startsWith('*.') ? hosts.filter((h) => h.endsWith(n.slice(1)) && h.split('.').length === n.split('.').length) : want.has(n) ? [n] : [];
      for (const h of covered) if (!out.has(h) || out.get(h)! < na) out.set(h, na);
    }
  }
  return out;
}

async function runCtMonitor(env: Env, m: MonitorRow, at: Date): Promise<string> {
  const db = env.DB;
  const t = at.toISOString();
  const d = await db.prepare(
    `SELECT a.id, a.project_id, a.type, a.identifier, a.verification_status, a.archived_at, o.status AS org_status, o.limits
       FROM assets a JOIN organizations o ON o.id = a.org_id WHERE a.id = ? AND a.org_id = ?`,
  ).bind(m.asset_id, m.org_id).first<{ id: string; project_id: string; type: string; identifier: string; verification_status: string; archived_at: string | null; org_status: string; limits: string }>();
  if (!d || d.archived_at || d.type !== 'DOMAIN') { await block(env, m, 'not_found', at, true); return 'not_found'; }
  if (d.org_status !== 'ACTIVE') { await block(env, m, 'org_inactive', at, false); return 'org_inactive'; }
  if (d.verification_status !== 'VERIFIED') { await block(env, m, 'ownership_required', at, false); return 'ownership_required'; }
  const domain = d.identifier;
  let body: string;
  let truncated = false;
  try {
    const r = await safeFetch(`https://crt.sh/?q=${encodeURIComponent(`%.${domain}`)}&output=json`, {
      allowHosts: ['crt.sh'], maxBytes: CT_MAX_BYTES, timeoutMs: 20000, maxRedirects: 2,
      headers: { accept: 'application/json' }, resolve: netDeps.resolve, fetchImpl: netDeps.fetchImpl,
    });
    if (r.stoppedAt || r.status !== 200) throw new Error(`ct_unavailable_${r.status}`);
    body = r.body; truncated = r.truncated;
  } catch (e) {
    const fails = m.consecutive_failures + 1;
    await db.prepare(`UPDATE monitors SET last_status = 'FAILED', last_error = ?, last_run_at = ?, consecutive_failures = ?,
                             next_run_at = CASE WHEN ? < 3 THEN ? ELSE next_run_at END, updated_at = ? WHERE id = ? AND org_id = ?`)
      .bind(redact(e instanceof Error ? e.message : String(e), 200), t, fails, fails, new Date(at.getTime() + CT_RETRY_HOURS * 3600_000).toISOString(), t, m.id, m.org_id).run();
    return 'ct_unavailable';
  }
  const ct = parseCtNames(body, domain);
  const existingRows = (await db.prepare(`SELECT id, type, identifier, scope_status, archived_at FROM assets WHERE org_id = ?`).bind(m.org_id)
    .all<{ id: string; type: string; identifier: string; scope_status: string; archived_at: string | null }>()).results;
  // A name is new only if no asset already stands for that host (SUBDOMAIN, or a WEB/API asset on it).
  const known = new Set(existingRows.map((x) => assetHostname(x.type, x.identifier) ?? '').filter(Boolean));
  const fresh = ct.names.filter((n) => !known.has(n));
  const limits = { ...DEFAULT_LIMITS, ...parseJson<Partial<OrgLimits>>(d.limits, {}) };
  const active = existingRows.filter((x) => !x.archived_at).length;
  const room = Math.max(0, limits.max_assets - active);
  const toCreate = fresh.slice(0, Math.min(MAX_NEW_NAMES, room));
  const stmts: D1PreparedStatement[] = [];
  const created: { id: string; name: string }[] = [];
  for (const name of toCreate) {
    const aid = newId('ast');
    created.push({ id: aid, name });
    stmts.push(db.prepare(`INSERT OR IGNORE INTO assets (id, org_id, project_id, name, type, identifier, environment, criticality, exposure, tags, created_at, updated_at,
                             scope_status, parent_asset_id, discovered_by, discovered_at)
                           VALUES (?,?,?,?, 'SUBDOMAIN', ?, 'production', 'MEDIUM', 'UNKNOWN', '["discovered"]', ?, ?, 'PENDING_APPROVAL', ?, 'ct_discovery', ?)`)
      .bind(aid, m.org_id, d.project_id, name, name, t, t, d.id, t));
  }
  for (const c of created.slice(0, MAX_DISCOVERED_EVENTS)) {
    // Each new name waits in the scope approval queue (PENDING_APPROVAL); nothing scans it until a member approves it.
    stmts.push(emitEventStmt(db, {
      orgId: m.org_id, assetId: c.id, objectType: 'asset', objectId: c.id, kind: 'asset.discovered', severity: 'LOW',
      title: `Phát hiện tên miền con mới: ${c.name} (chờ duyệt phạm vi)`,
      data: { title_en: `New subdomain discovered: ${c.name} (awaiting scope approval)`, hostname: c.name, parent_domain: domain, scope_status: 'PENDING_APPROVAL' },
      dedupeKey: `asset.discovered:${c.name}`,
    }));
  }
  if (created.length > MAX_DISCOVERED_EVENTS) {
    stmts.push(emitEventStmt(db, {
      orgId: m.org_id, assetId: d.id, objectType: 'asset', objectId: d.id, kind: 'asset.discovered', severity: 'LOW',
      title: `Thêm ${created.length - MAX_DISCOVERED_EVENTS} tên miền con mới dưới ${domain} chờ duyệt phạm vi`,
      data: { title_en: `${created.length - MAX_DISCOVERED_EVENTS} more new subdomains under ${domain} await scope approval`, count: created.length - MAX_DISCOVERED_EVENTS },
      dedupeKey: `asset.discovered:summary:${domain}:${t.slice(0, 10)}`,
    }));
  }
  // Certificate expiry for hosts the org tracks under this domain (in scope, not archived).
  const tracked = new Map<string, string>();
  for (const x of existingRows) {
    if (x.archived_at || x.scope_status !== 'IN_SCOPE') continue;
    const h = hostOf({ type: x.type, identifier: x.identifier });
    if (h && (h === domain || h.endsWith(`.${domain}`)) && !tracked.has(h)) tracked.set(h, x.id);
  }
  const expiry = certExpiry(body, [...tracked.keys()]);
  let expiring = 0;
  for (const [host, notAfter] of expiry) {
    const days = (Date.parse(notAfter) - at.getTime()) / 86400_000;
    if (days <= 0 || days > CERT_WARN_DAYS) continue;
    expiring++;
    stmts.push(emitEventStmt(db, {
      orgId: m.org_id, assetId: tracked.get(host)!, objectType: 'asset', objectId: tracked.get(host)!, kind: 'cert.expiring',
      severity: days <= CERT_HIGH_DAYS ? 'HIGH' : 'MEDIUM',
      title: `Chứng chỉ TLS mới nhất của ${host} hết hạn sau ${Math.ceil(days)} ngày`,
      body: `Theo nhật ký Certificate Transparency, chứng chỉ mới nhất được cấp cho ${host} hết hạn lúc ${notAfter}. Hãy gia hạn hoặc kiểm tra cơ chế tự gia hạn.`,
      data: { title_en: `Newest TLS certificate of ${host} expires in ${Math.ceil(days)} days`, hostname: host, not_after: notAfter, source: 'crt.sh' },
      dedupeKey: `cert.expiring:${host}:${notAfter.slice(0, 10)}`,
    }));
  }
  const summary = { domain, ct_names: ct.names.length, created: created.length, skipped_quota: Math.max(0, fresh.length - toCreate.length),
    truncated, cert_expiring: expiring, trigger: 'schedule' };
  stmts.push(auditStmt(db, { orgId: m.org_id, actor: 'system', actorLabel: 'monitor', action: 'discovery.run', objectType: 'asset', objectId: d.id, meta: { ...summary, ok: true } }));
  stmts.push(db.prepare(`UPDATE monitors SET last_status = 'SUCCEEDED', last_error = NULL, last_run_at = ?, consecutive_failures = 0, updated_at = ? WHERE id = ? AND org_id = ?`)
    .bind(t, t, m.id, m.org_id));
  await runStmts(db, stmts);
  if (created.length) await recomputeOrg(db, m.org_id);
  return 'discovered';
}

/** Weekly CT discovery for every VERIFIED, non-archived DOMAIN that has no CT monitor yet (system-created). */
export async function provisionCtMonitors(db: D1Database, at: Date): Promise<number> {
  const rows = (await db.prepare(
    `SELECT a.id, a.org_id, a.project_id FROM assets a JOIN organizations o ON o.id = a.org_id AND o.status = 'ACTIVE'
      WHERE a.type = 'DOMAIN' AND a.verification_status = 'VERIFIED' AND a.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM monitors m WHERE m.org_id = a.org_id AND m.asset_id = a.id AND m.kind = 'CT_DISCOVERY')
      LIMIT ${CT_PROVISION_BATCH}`,
  ).all<{ id: string; org_id: string; project_id: string }>()).results;
  if (!rows.length) return 0;
  const t = at.toISOString();
  await db.batch(rows.map((a) => {
    const id = newId('mon');
    const m = { id, cadence: 'WEEKLY' as const, hour: 3, weekday: at.getUTCDay(), timezone: 'Asia/Ho_Chi_Minh' };
    return db.prepare(
      `INSERT OR IGNORE INTO monitors (id, org_id, project_id, asset_id, kind, profile_id, cadence, hour, weekday, timezone, enabled, next_run_at, created_by, created_at, updated_at)
       VALUES (?,?,?,?, 'CT_DISCOVERY', 'QUICK', 'WEEKLY', ?, ?, ?, 1, ?, NULL, ?, ?)`,
    ).bind(id, a.org_id, a.project_id, a.id, m.hour, m.weekday, m.timezone, nextRunAt(m, at), t, t);
  }));
  return rows.length;
}

/** Cron entry: provisions CT monitors, then runs up to `max` due monitors. */
export async function runMonitorTick(env: Env, at = new Date(), max = TICK_BATCH): Promise<Record<string, number>> {
  const db = env.DB;
  const out: Record<string, number> = { provisioned: 0, due: 0, started: 0, blocked: 0, discovery: 0 };
  out.provisioned = await provisionCtMonitors(db, at);
  const t = at.toISOString();
  const due = (await db.prepare(`SELECT * FROM monitors WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?`)
    .bind(t, max).all<MonitorRow>()).results;
  out.due = due.length;
  for (const m of due) {
    const slot = m.next_run_at!;
    const claim = await db.prepare(`UPDATE monitors SET next_run_at = ?, updated_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?`)
      .bind(nextRunAt(m, at), t, m.id, slot).run();
    if (!claim.meta.changes) continue;
    try {
      const r = m.kind === 'CT_DISCOVERY' ? await runCtMonitor(env, m, at) : await runScanMonitor(env, m, slot, at);
      if (r === 'started') out.started++; else if (r === 'discovered') out.discovery++; else out.blocked++;
    } catch (e) {
      out.blocked++;
      await db.prepare(`UPDATE monitors SET last_status = 'FAILED', last_error = ?, updated_at = ? WHERE id = ?`)
        .bind(redact(e instanceof Error ? e.message : String(e), 200), t, m.id).run().catch(() => undefined);
    }
  }
  return out;
}

/* ---------------- trend ---------------- */
const SEVS = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;
const OPEN = new Set(['NEW', 'CONFIRMED', 'IN_PROGRESS', 'PENDING_VERIFICATION']);
export const TREND_MAX_FINDINGS = 10000;

/**
 * Open findings by severity at the end of each local day (Asia/Ho_Chi_Minh by default) for the last `days` days,
 * reconstructed from findings.first_seen_at and the time each closed finding last changed status
 * (finding_events STATUS, else updated_at), plus scan runs per day.
 */
export async function trend(db: D1Database, orgId: string, o: { days: number; tz: string; assetId?: string | null; project: { sql: string; binds: string[] }; at?: Date }) {
  const at = o.at ?? new Date();
  const days = Math.max(7, Math.min(180, o.days));
  const p = localParts(at, o.tz);
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(new Date(Date.parse(`${p.day}T00:00:00.000Z`) - i * 86400_000).toISOString().slice(0, 10));
  const ends = dayList.map((d) => localToUtc(new Date(Date.parse(`${d}T00:00:00.000Z`) + 86400_000).toISOString().slice(0, 10), 0, o.tz).toISOString());
  const start = localToUtc(dayList[0], 0, o.tz).toISOString();
  const assetSql = o.assetId ? 'AND f.asset_id = ?' : '';
  const binds = o.assetId ? [o.assetId] : [];
  const rows = (await db.prepare(
    `SELECT f.severity, f.status, f.first_seen_at,
            CASE WHEN f.status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION') THEN NULL
                 ELSE COALESCE((SELECT MAX(e.at) FROM finding_events e WHERE e.org_id = f.org_id AND e.finding_id = f.id AND e.kind = 'STATUS'), f.updated_at) END AS closed_at
       FROM findings f
      WHERE f.org_id = ? AND ${o.project.sql.replace(/\bproject_id\b/g, 'f.project_id')} ${assetSql}
        AND (f.status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION') OR f.updated_at >= ?)
      LIMIT ${TREND_MAX_FINDINGS}`,
  ).bind(orgId, ...o.project.binds, ...binds, start).all<{ severity: string; status: string; first_seen_at: string; closed_at: string | null }>()).results;
  const series = dayList.map((day, i) => {
    const end = ends[i];
    const open: Record<string, number> = Object.fromEntries(SEVS.map((s) => [s, 0]));
    for (const f of rows) {
      if (f.first_seen_at >= end) continue;
      const stillOpen = OPEN.has(f.status) || (f.closed_at !== null && f.closed_at >= end);
      if (stillOpen && f.severity in open) open[f.severity]++;
    }
    return { day, open };
  });
  const runs = (await db.prepare(
    `SELECT created_at, status FROM scan_runs WHERE org_id = ? AND created_at >= ? ${o.assetId ? 'AND asset_id = ?' : ''} AND ${o.project.sql} LIMIT 5000`,
  ).bind(orgId, start, ...binds, ...o.project.binds).all<{ created_at: string; status: string }>()).results;
  const runsByDay = new Map<string, { total: number; failed: number }>();
  for (const r of runs) {
    const day = localParts(new Date(r.created_at), o.tz).day;
    const cur = runsByDay.get(day) ?? { total: 0, failed: 0 };
    cur.total++; if (r.status === 'FAILED') cur.failed++;
    runsByDay.set(day, cur);
  }
  return { timezone: o.tz, days: series.map((s) => ({ ...s, runs: runsByDay.get(s.day) ?? { total: 0, failed: 0 } })), truncated: rows.length >= TREND_MAX_FINDINGS };
}
