// OWNER: ingest agent (round 1), tenant agent (round 2: job_runs heartbeat). Cron entry: source lateness, exception expiry, digests, retention.
import { liveTick } from '../lib/live';
import { newsTick } from '../lib/news';
import { pumpBatches, runAutomationTick } from '../lib/automation';
import { deleteReports } from '../lib/report-store';
import type { Env } from '../lib/types';
import { auditStmt } from '../lib/audit';
import { expireDueExceptions } from '../lib/exceptions-core';
import { addDays, addHours, id as newId, now } from '../lib/util';
import { runChunked } from '../lib/ingest-core';
import { redact } from '../lib/redact';
import { runWorkerJobs } from '../lib/orchestrator';
import { recheckOwnership } from '../lib/ownership';
import { runIntelCron } from '../lib/intel';
import { settleRechecks } from '../lib/remediation';
import { snapshotPostures } from '../lib/posture';
import { runMonitorTick } from '../lib/monitors'; // S5
import { dispatchNotifications } from '../lib/notify'; // S5
import { ensureWebhook, HOST_STALE_MS, hostFailover, hostSeen } from '../lib/telegram/webhook';
import { processReportJobs } from '../lib/telegram/report-jobs';
import { statusCardsTick } from '../lib/telegram/status-card';
import { pollScanWatches } from '../lib/telegram/commands/scan'; // Telegram bot scan progress
import { purgeEphemeral } from '../lib/telegram/commands/engines'; // 0014 self-deleting bot messages

const PURGE_LIMIT = 5000; // rows per table per org per run; the next run continues.

/** OK sources whose expected interval elapsed since last success → LATE. NEVER and ERROR are left alone. */
export async function markLateSources(db: D1Database, nowIso: string): Promise<number> {
  const rs = await db.prepare(
    `SELECT id, org_id, last_success_at, expected_interval_hours FROM sources
      WHERE health = 'OK' AND archived_at IS NULL AND expected_interval_hours IS NOT NULL AND last_success_at IS NOT NULL`,
  ).all<{ id: string; org_id: string; last_success_at: string; expected_interval_hours: number }>();
  const late = rs.results.filter((s) => addHours(s.last_success_at, s.expected_interval_hours) < nowIso);
  await runChunked(db, late.map((s) =>
    db.prepare(`UPDATE sources SET health = 'LATE' WHERE id = ? AND org_id = ? AND health = 'OK'`).bind(s.id, s.org_id)));
  return late.length;
}

/** One source_digests row per org per UTC day (INSERT OR IGNORE on UNIQUE(org_id, day)). */
export async function writeDigests(db: D1Database, nowIso: string): Promise<number> {
  const day = nowIso.slice(0, 10);
  const orgs = (await db.prepare(
    'SELECT o.id FROM organizations o WHERE NOT EXISTS (SELECT 1 FROM source_digests d WHERE d.org_id = o.id AND d.day = ?)',
  ).bind(day).all<{ id: string }>()).results;
  if (!orgs.length) return 0;
  const since = addDays(nowIso, -1);
  const [health, sev, flags, imps] = await db.batch([
    db.prepare(`SELECT org_id, health, COUNT(*) AS n FROM sources WHERE archived_at IS NULL GROUP BY org_id, health`),
    db.prepare(`SELECT org_id, severity, COUNT(*) AS n FROM findings
                 WHERE status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION') GROUP BY org_id, severity`),
    db.prepare(`SELECT org_id,
                  SUM(CASE WHEN due_at IS NOT NULL AND due_at < ? AND status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION') THEN 1 ELSE 0 END) AS overdue,
                  SUM(CASE WHEN needs_review = 1 THEN 1 ELSE 0 END) AS needs_review
                 FROM findings GROUP BY org_id`).bind(nowIso),
    db.prepare(`SELECT org_id, status, COUNT(*) AS n FROM imports WHERE received_at >= ? GROUP BY org_id, status`).bind(since),
  ]);
  type Row = Record<string, string | number>;
  const pick = (rows: unknown[], orgId: string) => (rows as Row[]).filter((x) => x.org_id === orgId);
  const stmts = orgs.map((o) => {
    const sources: Record<string, number> = { NEVER: 0, OK: 0, LATE: 0, ERROR: 0 };
    for (const x of pick(health.results, o.id)) sources[String(x.health)] = Number(x.n);
    const open: Record<string, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };
    for (const x of pick(sev.results, o.id)) open[String(x.severity)] = Number(x.n);
    const f = pick(flags.results, o.id)[0];
    const imports: Record<string, number> = { SUCCEEDED: 0, FAILED: 0, PROCESSING: 0 };
    for (const x of pick(imps.results, o.id)) imports[String(x.status)] = Number(x.n);
    const body = { day, generated_at: nowIso, sources, open_by_severity: open, overdue: Number(f?.overdue ?? 0),
      needs_review: Number(f?.needs_review ?? 0), imports_24h: imports };
    return db.prepare('INSERT OR IGNORE INTO source_digests (id, org_id, day, body, created_at) VALUES (?,?,?,?,?)')
      .bind(newId('dig'), o.id, day, JSON.stringify(body), nowIso);
  });
  await runChunked(db, stmts);
  return stmts.length;
}

export interface PurgeCounts { imports: number; finding_events: number; audit_log: number; reports: number; r2_objects: number }

/** Deletes imports / finding_events / audit_log / reports (+ R2 objects) older than each org's retention_days. */
export async function purgeRetention(env: Env, nowIso: string): Promise<{ orgs: number } & PurgeCounts> {
  const db = env.DB;
  const total: { orgs: number } & PurgeCounts = { orgs: 0, imports: 0, finding_events: 0, audit_log: 0, reports: 0, r2_objects: 0 };
  const orgs = (await db.prepare('SELECT id, retention_days FROM organizations').all<{ id: string; retention_days: number }>()).results;
  for (const o of orgs) {
    const days = Math.max(1, Number(o.retention_days) || 365);
    const cutoff = addDays(nowIso, -days);
    const counts: PurgeCounts = { imports: 0, finding_events: 0, audit_log: 0, reports: 0, r2_objects: 0 };

    const deliveries = (await db.prepare('SELECT id, artifact, request FROM telegram_report_jobs WHERE org_id = ? AND created_at < ? AND status IN (\'SENT\',\'FAILED\') LIMIT 500')
      .bind(o.id, cutoff).all<{ id: string; artifact: string | null; request: string }>()).results;
    for (const delivery of deliveries) {
      const req = JSON.parse(delivery.request) as { kind: string };
      const artifact = delivery.artifact ? JSON.parse(delivery.artifact) as { key?: string } : null;
      if (req.kind === 'BUG' && artifact?.key?.startsWith(`orgs/${o.id}/reports/`)) await deleteReports(env, [artifact.key]);
      await db.prepare('DELETE FROM telegram_report_jobs WHERE id = ? AND org_id = ?').bind(delivery.id, o.id).run();
    }
    const reports = (await db.prepare('SELECT id, r2_key FROM reports WHERE org_id = ? AND created_at < ? LIMIT 500')
      .bind(o.id, cutoff).all<{ id: string; r2_key: string }>()).results;
    if (reports.length) {
      const keys = reports.map((x) => x.r2_key).filter((k) => k.startsWith(`orgs/${o.id}/`));
      if (keys.length) { await deleteReports(env, keys); counts.r2_objects = keys.length; }
      const del = await runDeletes(db, reports.map((x) => db.prepare('DELETE FROM reports WHERE id = ? AND org_id = ?').bind(x.id, o.id)));
      counts.reports = del;
    }

    const res = await db.batch([
      db.prepare(`DELETE FROM finding_events WHERE id IN (SELECT id FROM finding_events WHERE org_id = ? AND at < ? LIMIT ${PURGE_LIMIT})`).bind(o.id, cutoff),
      db.prepare(`UPDATE findings SET last_import_id = NULL WHERE org_id = ? AND last_import_id IN
                    (SELECT id FROM imports WHERE org_id = ? AND received_at < ?)`).bind(o.id, o.id, cutoff),
      db.prepare(`DELETE FROM imports WHERE id IN (SELECT id FROM imports WHERE org_id = ? AND received_at < ? LIMIT ${PURGE_LIMIT})`).bind(o.id, cutoff),
      db.prepare(`DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE org_id = ? AND at < ? LIMIT ${PURGE_LIMIT})`).bind(o.id, cutoff),
    ]);
    counts.finding_events = res[0].meta.changes ?? 0;
    counts.imports = res[2].meta.changes ?? 0;
    counts.audit_log = res[3].meta.changes ?? 0;

    const sum = counts.imports + counts.finding_events + counts.audit_log + counts.reports;
    if (sum > 0) {
      await auditStmt(db, { orgId: o.id, actor: 'system', actorLabel: 'retention', action: 'retention.purge', objectType: 'organization', objectId: o.id,
        meta: { retention_days: days, cutoff, ...counts } }).run();
      total.orgs++;
    }
    for (const k of Object.keys(counts) as (keyof PurgeCounts)[]) total[k] += counts[k];
  }
  return total;
}

async function runDeletes(db: D1Database, stmts: D1PreparedStatement[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < stmts.length; i += 50) {
    const res = await db.batch(stmts.slice(i, i + 50));
    n += res.reduce((a, r) => a + (r.meta.changes ?? 0), 0);
  }
  return n;
}

export const JOB_NAME = 'scheduled';
export const ENGINE_CRON = '* * * * *';
/** PDF reports need more CPU than a Worker may use (exceededCpu, 2026-12-10): a live bot host makes them instead. */
export const reportsTick = async (env: Env) => (env.APP_ENV === 'production' && (await hostSeen(env)) > Date.now() - HOST_STALE_MS ? 'bot_host' as const : processReportJobs(env));
export async function runScheduled(env: Env, when: Date, cron?: string): Promise<Record<string, unknown>> {
  // Additive (orchestrator): the every-minute trigger only drives Worker scan jobs (no job_runs heartbeat row).
  if (cron === ENGINE_CRON) {
    // S5: due monitors → runs, then engines, then notification dispatch. Each step is isolated.
    const out: Record<string, unknown> = { at: when.toISOString() };
    out.monitors = await runMonitorTick(env, when).catch((e) => ({ error: redact(String(e), 200) }));
    out.batches = await pumpBatches(env).catch(() => ({ error: 'batch_dispatch_failed' }));
    out.engines = await runWorkerJobs(env, 20_000, runId => pollScanWatches(env, 25, runId).then(() => undefined));
    // Telegram bot: in-place progress/result cards for scans started from a chat (lib/telegram/commands/scan.ts).
    out.telegram = await pollScanWatches(env).catch((e) => ({ error: redact(String(e), 200) }));
    out.batches = await pumpBatches(env).catch(() => ({ error: 'batch_dispatch_failed' }));
    out.reports = await reportsTick(env).catch(() => ({ error: 'report_dispatch_failed' }));
    out.notifications = await dispatchNotifications(env, when, 5_000).catch((e) => ({ error: redact(String(e), 200) }));
    out.tg_ephemeral = await purgeEphemeral(env).catch((e) => ({ error: redact(String(e), 200) }));
    if (env.APP_ENV === 'production') out.bot_host = await hostFailover(env).catch(() => ({ error: 'bot_host' }));
    out.status_cards = await statusCardsTick(env, when).catch((e) => ({ error: redact(String(e), 200) }));
    out.live = await liveTick(env, when).catch((e) => ({ error: redact(String(e), 200) }));
    out.news = await newsTick(env, when).catch((e) => ({ error: redact(String(e), 200) }));
    out.automation = await runAutomationTick(env, when).catch((e) => ({ error: redact(String(e), 200) })); // 0015
    return out;
  }

  const nowIso = (isNaN(when.getTime()) ? new Date() : when).toISOString();
  const startedAt = now();
  const summary: Record<string, unknown> = { at: nowIso, started_at: startedAt };
  const errors: string[] = [];
  // Heartbeat row (admin plane shows scheduler health). Failure to write it must not stop the jobs.
  const runId = newId('job');
  const heartbeat = await env.DB.prepare('INSERT INTO job_runs (id, job, started_at, ok, summary) VALUES (?,?,?,0,?)')
    .bind(runId, JOB_NAME, startedAt, '{}').run().then(() => true, () => false);
  const step = async <T>(name: string, fn: () => Promise<T>) => {
    try { summary[name] = await fn(); } catch (e) { errors.push(`${name}: ${redact(e instanceof Error ? e.message : String(e), 300)}`); }
  };
  await step('late_sources', () => markLateSources(env.DB, nowIso));
  await step('exceptions', () => expireDueExceptions(env.DB, nowIso));
  await step('digests', () => writeDigests(env.DB, nowIso));
  await step('retention', () => purgeRetention(env, nowIso));
  await step('engines', () => runWorkerJobs(env, 10_000, runId => pollScanWatches(env, 25, runId).then(() => undefined)));
  await step('telegram', () => pollScanWatches(env));
  await step('reports', () => reportsTick(env)); // orchestrator: also drains Worker scan jobs
  await step('ownership_recheck', () => recheckOwnership(env, new Date(nowIso)));
  // Additive (intel, S4): feed sync (gated by intelCronEnabled), re-check results, daily posture snapshots.
  await step('intel', () => runIntelCron(env, new Date(nowIso)));
  await step('rechecks', () => settleRechecks(env.DB));
  await step('posture_snapshots', () => snapshotPostures(env.DB, nowIso));
  await step('monitors', () => runMonitorTick(env, new Date(nowIso))); // S5
  await step('telegram_webhook', async () => (env.APP_ENV === 'production' ? ensureWebhook(env) : 'skipped'));
  await step('notifications', () => dispatchNotifications(env, new Date(nowIso))); // S5
  if (errors.length) summary.errors = errors;
  const finishedAt = now();
  summary.finished_at = finishedAt;
  if (heartbeat) {
    await env.DB.prepare('UPDATE job_runs SET finished_at = ?, ok = ?, summary = ? WHERE id = ?')
      .bind(finishedAt, errors.length ? 0 : 1, JSON.stringify(summary), runId).run().catch(() => undefined);
  }
  summary.job_run_id = heartbeat ? runId : null;
  return summary;
}
