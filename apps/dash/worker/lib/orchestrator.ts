// Scan orchestration (docs/PLATFORM_API.md § S3). OWNER: orchestrator.
// Runs → jobs (one per engine), leasing with expiry/requeue, retries with backoff (1, 5, 25 min),
// DEAD after max_attempts, cancellation, run roll-up and Worker execution from the cron.
import { z } from 'zod';
import type { Env, OrgContext, OrgSettings, SessionUser } from './types';
import { HttpError, notFound } from './errors';
import { requireProject } from './rbac';
import { auditStmt, type AuditAction } from './audit';
import { assertPublicHostname, UnsafeTargetError } from './net';
import { redact } from './redact';
import { utcDayStart } from './quotas';
import { id as newId, now, parseJson } from './util';
import { WORKER_ENGINES } from '../engines';
import { buildContext } from '../engines/ctx';
import { BudgetExceeded, type EngineInput, type EngineManifest, type EngineResult } from '../engines/types';
import { ingestEngineResult } from './engine-ingest';
import { onRunTerminal } from './monitors-changes'; // S5

export const CONSENT_TEXT_VERSION = '2026-12-v1';
export const CONSENT_TEXT = {
  vi: 'Tôi xác nhận doanh nghiệp của tôi sở hữu hoặc được ủy quyền đánh giá tài sản này. Tôi đồng ý để NoosPire gửi lưu lượng kiểm tra chủ động ở mức thấp (không tấn công phá hoại, không brute force) tới tài sản trong phạm vi đã duyệt, và hiểu rằng việc này có thể xuất hiện trong nhật ký hoặc hệ thống cảnh báo của chúng tôi.',
  en: 'I confirm my organization owns or is authorized to assess this asset. I consent to NoosPire sending low-volume active test traffic (no destructive attacks, no brute force) to the approved in-scope asset, and understand it may appear in our logs or alerting systems.',
};
export const MAX_ACTIVE_RUNS = 2;
export const WORKER_LEASE_S = 120;
export const RUNNER_LEASE_GRACE_S = 120;
export const BACKOFF_MIN = [1, 5, 25];
/** RUNNER jobs nobody leased for this long become DEAD (no runner advertises the engine). */
export const QUEUED_MAX_HOURS = 6;
const ACTIVE_ASSET_TYPES = new Set(['WEB', 'API', 'DOMAIN', 'SUBDOMAIN']);
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'DEAD', 'CANCELLED']);

export const scanAudit = (a: string) => a as AuditAction; // scan.* actions (audit.ts union is a shared seam)

/* ---------------- rows ---------------- */
export interface ProfileRow { id: string; name_vi: string; name_en: string; explain_vi: string; explain_en: string; max_tier: 'L0' | 'L1' | 'L2'; engines: string; requires_consent: number }
export interface RegistryRow { id: string; name: string; category: string; tier: string; execution: 'WORKER' | 'RUNNER'; manifest: string; current_version: string | null; enabled: number; health: string; health_checked_at: string | null; updated_at: string }
export interface RunRow {
  id: string; org_id: string; project_id: string; asset_id: string; profile_id: string; status: string; trigger: string; consent: string | null;
  requested_by: string | null; idempotency_key: string | null; priority: number; summary: string; created_at: string; started_at: string | null;
  finished_at: string | null; cancelled_by: string | null;
}
export interface JobRow {
  id: string; run_id: string; org_id: string; engine_id: string; execution: 'WORKER' | 'RUNNER'; status: string; priority: number; input: string;
  attempts: number; max_attempts: number; available_at: string; leased_by: string | null; lease_expires_at: string | null; timeout_s: number;
  progress?: string | null; result_summary: string | null; error: string | null; created_at: string; started_at: string | null; finished_at: string | null;
}
interface AssetRow { id: string; org_id: string; project_id: string; name: string; type: string; identifier: string; archived_at: string | null; verification_status: string; scope_status: string; tags?: string }

const addSec = (iso: string, s: number) => new Date(new Date(iso).getTime() + s * 1000).toISOString();

/* ---------------- registry ---------------- */
let synced = false;
/** Upserts Worker engine manifests from code (keeps the admin `enabled` switch). Once per isolate. */
export async function syncWorkerEngines(db: D1Database, force = false): Promise<void> {
  if (synced && !force) return;
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  for (const e of Object.values(WORKER_ENGINES)) {
    const m = JSON.stringify(e.manifest);
    stmts.push(db.prepare(
      `INSERT INTO engine_registry (id, name, category, tier, execution, manifest, current_version, enabled, health, health_checked_at, updated_at)
       VALUES (?,?,?,?, 'WORKER', ?,?, 1, 'HEALTHY', ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, category = excluded.category, tier = excluded.tier, execution = 'WORKER',
         manifest = excluded.manifest, current_version = excluded.current_version, health = 'HEALTHY', health_checked_at = excluded.health_checked_at,
         updated_at = excluded.updated_at
       WHERE engine_registry.manifest <> excluded.manifest OR engine_registry.execution <> 'WORKER'`,
    ).bind(e.manifest.id, e.manifest.name, e.manifest.category, e.manifest.tier, m, e.manifest.version, t, t));
    stmts.push(db.prepare('INSERT OR IGNORE INTO engine_versions (engine_id, version, manifest, registered_at) VALUES (?,?,?,?)')
      .bind(e.manifest.id, e.manifest.version, m, t));
  }
  await db.batch(stmts);
  synced = true;
}

export function manifestOf(row: Pick<RegistryRow, 'id' | 'manifest' | 'execution'>): Partial<EngineManifest> {
  if (row.execution === 'WORKER' && WORKER_ENGINES[row.id]) return WORKER_ENGINES[row.id].manifest;
  return parseJson<Partial<EngineManifest>>(row.manifest, {});
}

export const THIRD_PARTY_TAG = 'third-party';
export const isThirdParty = (a: { tags?: string | null }) => parseJson<string[]>(a.tags ?? null, []).includes(THIRD_PARTY_TAG);

/* ---------------- targets ---------------- */
/** Hostname an asset is assessed at (null when the asset type has no network target). */
export function hostOf(a: Pick<AssetRow, 'type' | 'identifier'>): string | null {
  if (!ACTIVE_ASSET_TYPES.has(a.type)) return null;
  const raw = a.identifier.trim();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return assertPublicHostname(new URL(raw).hostname);
    return assertPublicHostname(raw.split('/')[0].split(':')[0]);
  } catch { return null; }
}

function targetUrlOf(a: Pick<AssetRow, 'type' | 'identifier'>, host: string): string {
  if (/^https?:\/\//i.test(a.identifier.trim())) {
    try { const u = new URL(a.identifier.trim()); if (u.hostname === host) return `https://${host}${u.pathname}${u.search}`; } catch { /* fall through */ }
  }
  return `https://${host}/`;
}

export function buildInput(asset: AssetRow, host: string, m: Partial<EngineManifest>, extra: { settings: OrgSettings; knownHosts?: string[]; cveIds?: string[] }): EngineInput {
  const allow = new Set([host]);
  if (asset.type === 'DOMAIN') {
    // Ownership of a DOMAIN (DNS proof) covers its own www./mta-sts. names; nothing else.
    if (m.id === 'http_config' || m.id === 'uptime') allow.add(`www.${host}`);
    if (m.id === 'email_security') allow.add(`mta-sts.${host}`);
  }
  const rl = m.rate_limit ?? { rps: 2, max_requests: 100 };
  const selectors = (extra.settings as OrgSettings & { dkim_selectors?: unknown }).dkim_selectors;
  return {
    target_url: targetUrlOf(asset, host),
    host,
    asset_type: asset.type,
    allow_hosts: [...allow],
    resolved_policy: 'public_only',
    limits: { max_requests: rl.max_requests, max_minutes: Math.max(1, Math.ceil((m.timeout_s ?? 600) / 60)), rps: rl.rps },
    config: {
      ...(Array.isArray(selectors) ? { dkim_selectors: selectors.filter((s): s is string => typeof s === 'string').slice(0, 10) } : {}),
      // CVE checks a person approved (engine_proposals); the runner still only has detection templates for them.
      ...(m.id === 'nuclei_safe' && extra.cveIds?.length ? { cve_ids: extra.cveIds } : {}),
      ...(m.id === 'ct_discovery' && extra.knownHosts ? { known_hosts: extra.knownHosts } : {}),
    },
  };
}

/* ---------------- views ---------------- */
export function runView(r: RunRow & { asset_name?: string | null; asset_identifier?: string | null; requested_by_name?: string | null }) {
  return {
    id: r.id, asset_id: r.asset_id, asset_name: r.asset_name ?? null, asset_identifier: r.asset_identifier ?? null, project_id: r.project_id,
    profile_id: r.profile_id, status: r.status, trigger: r.trigger, consent: parseJson(r.consent, null), requested_by: r.requested_by,
    requested_by_name: r.requested_by_name ?? null, summary: parseJson<Record<string, unknown>>(r.summary, {}),
    created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at,
  };
}
export function jobView(j: JobRow) {
  return {
    id: j.id, run_id: j.run_id, engine_id: j.engine_id, execution: j.execution, status: j.status, attempts: j.attempts, max_attempts: j.max_attempts,
    available_at: j.available_at, lease_expires_at: j.lease_expires_at, result_summary: parseJson(j.result_summary, null),
    progress: parseJson(j.progress, null), error: j.error, created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at,
  };
}

/* ---------------- create ---------------- */
export const CreateScanSchema = z.object({
  asset_id: z.string().min(1).max(64),
  profile_id: z.string().min(1).max(32),
  consent: z.object({ accepted: z.boolean(), text_version: z.string().max(40) }).nullish(),
  // 0015: optional subset of the profile's engines. Can only narrow a profile, never add engines or raise the tier.
  engines: z.array(z.string().regex(/^[a-z0-9_]{2,40}$/)).min(1).max(30).nullish(),
});
export type CreateScan = z.infer<typeof CreateScanSchema>;

export async function createRun(env: Env, org: OrgContext, user: SessionUser, b: CreateScan, idemKey: string | null,
  trigger: 'MANUAL' | 'SCHEDULE' | 'RESCAN' | 'ONBOARDING' = 'MANUAL'): Promise<{ run: ReturnType<typeof runView>; replayed: boolean }> {
  const db = env.DB;
  await syncWorkerEngines(db);

  if (idemKey) {
    const prior = await db.prepare('SELECT * FROM scan_runs WHERE org_id = ? AND idempotency_key = ?').bind(org.orgId, idemKey).first<RunRow>();
    if (prior) {
      if (prior.asset_id !== b.asset_id || prior.profile_id !== b.profile_id) throw new HttpError(409, 'idempotency_conflict', 'Idempotency-Key was already used for a different scan');
      return { run: runView(prior), replayed: true };
    }
  }

  // 1. org ACTIVE; asset in project scope.
  if (org.status !== 'ACTIVE') throw new HttpError(403, 'org_inactive', 'Organization is not active');
  const asset = await db.prepare(
    'SELECT id, org_id, project_id, name, type, identifier, archived_at, verification_status, scope_status, tags FROM assets WHERE id = ? AND org_id = ?',
  ).bind(b.asset_id, org.orgId).first<AssetRow>();
  if (!asset || asset.archived_at) throw notFound();
  requireProject(org, asset.project_id);
  // 2. ownership + scope.
  if (asset.verification_status !== 'VERIFIED' && asset.verification_status !== 'INHERITED') {
    throw new HttpError(409, 'ownership_required', 'Asset ownership must be verified before scanning', { verification_status: asset.verification_status });
  }
  if (asset.scope_status !== 'IN_SCOPE') throw new HttpError(409, 'scope_required', 'Asset is not approved as in scope', { scope_status: asset.scope_status });
  // 3. consent for L1+.
  const profile = await db.prepare('SELECT * FROM scan_profiles WHERE id = ?').bind(b.profile_id).first<ProfileRow>();
  if (!profile) throw new HttpError(422, 'validation', 'Unknown scan profile', [{ path: ['profile_id'], message: 'unknown profile' }]);
  const needsConsent = profile.max_tier !== 'L0' || profile.requires_consent === 1;
  if (needsConsent && !(b.consent?.accepted === true && b.consent.text_version === CONSENT_TEXT_VERSION)) {
    throw new HttpError(422, 'consent_required', 'This profile sends active traffic; consent is required', { text_version: CONSENT_TEXT_VERSION });
  }
  if (profile.max_tier === 'L2') throw new HttpError(422, 'tier_unavailable', 'L2 testing is not available');
  // Hosted by someone else (CDN, SaaS): the customer's consent does not cover that provider's machines.
  if (needsConsent && isThirdParty(asset)) throw new HttpError(422, 'third_party', 'This host is run by a third party; only the configuration check is allowed');
  const host = hostOf(asset);
  if (!host) throw new HttpError(422, 'invalid_target', 'This asset type or identifier cannot be assessed by network engines');

  // 6 (computed before 4/5 so a run with no engines never consumes quota).
  const registry = (await db.prepare('SELECT * FROM engine_registry').all<RegistryRow>()).results;
  const inProfile = parseJson<string[]>(profile.engines, []);
  const only = b.engines?.length ? new Set(b.engines) : null;
  const wanted = only ? inProfile.filter((id) => only.has(id)) : inProfile;
  if (only && !wanted.length) throw new HttpError(422, 'no_engines', 'None of the selected engines belongs to this profile', { profile_engines: inProfile });
  const picked: { id: string; execution: 'WORKER' | 'RUNNER'; manifest: Partial<EngineManifest> }[] = [];
  const skipped: { engine_id: string; reason: string }[] = [];
  for (const id of wanted) {
    const row = registry.find((r) => r.id === id);
    if (!row) { skipped.push({ engine_id: id, reason: 'not_registered' }); continue; }
    if (!row.enabled) { skipped.push({ engine_id: id, reason: 'disabled' }); continue; }
    const m = manifestOf(row);
    if (m.tier === 'L2' || (m.tier === 'L1' && profile.max_tier === 'L0')) { skipped.push({ engine_id: id, reason: 'tier' }); continue; }
    if (!(m.asset_types ?? []).includes(asset.type)) { skipped.push({ engine_id: id, reason: 'asset_type' }); continue; }
    picked.push({ id, execution: row.execution, manifest: m });
  }
  if (!picked.length) throw new HttpError(422, 'no_engines', 'No enabled engine in this profile supports this asset type', { skipped });

  // 4 + 5 enforced atomically by a conditional insert; on refusal re-read to pick the right error.
  const t = now();
  const runId = newId('run');
  const consent = needsConsent ? JSON.stringify({ tier: profile.max_tier, accepted_by: user.id, accepted_at: t, text_version: CONSENT_TEXT_VERSION }) : null;
  const limit = org.limits.max_scans_per_day;
  const day = utcDayStart(t);
  const settings = org.settings;
  const knownHosts = picked.some((p) => p.id === 'ct_discovery')
    ? (await db.prepare('SELECT type, identifier FROM assets WHERE org_id = ? AND archived_at IS NULL LIMIT 2000').bind(org.orgId).all<AssetRow>()).results
      .map((a) => hostOf(a)).filter((x): x is string => !!x)
    : undefined;
  const cveIds = picked.some((p) => p.id === 'nuclei_safe')
    ? (await db.prepare(`SELECT cve FROM engine_proposals WHERE org_id = ? AND status = 'APPROVED' AND cve IS NOT NULL ORDER BY decided_at DESC LIMIT 50`).bind(org.orgId).all<{ cve: string }>()).results
      .map((x) => x.cve).filter((x) => /^CVE-\d{4}-\d{4,7}$/.test(x))
    : undefined;
  const summary = { host, engines: picked.map((p) => p.id), skipped };
  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO scan_runs (id, org_id, project_id, asset_id, profile_id, status, trigger, consent, requested_by, idempotency_key, priority, summary, created_at)
       SELECT ?,?,?,?,?, 'QUEUED', ?,?,?,?, 5, ?, ?
        WHERE (SELECT COUNT(*) FROM scan_runs WHERE org_id = ? AND status IN ('QUEUED','RUNNING')) < ?
          AND (SELECT COUNT(*) FROM scan_runs WHERE org_id = ? AND created_at >= ?) < ?`,
    ).bind(runId, org.orgId, asset.project_id, asset.id, profile.id, trigger, consent, user.id, idemKey, JSON.stringify(summary), t,
      org.orgId, MAX_ACTIVE_RUNS, org.orgId, day, limit),
  ];
  for (const p of picked) {
    const input = buildInput(asset, host, p.manifest, { settings, knownHosts, cveIds });
    stmts.push(db.prepare(
      `INSERT INTO scan_jobs (id, run_id, org_id, engine_id, execution, status, priority, input, attempts, max_attempts, available_at, timeout_s, created_at)
       SELECT ?,?,?,?,?, 'QUEUED', 5, ?, 0, 3, ?, ?, ? WHERE EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`,
    ).bind(newId('job'), runId, org.orgId, p.id, p.execution, JSON.stringify(input), t, Math.min(3600, p.manifest.timeout_s ?? 600), t, runId));
  }
  stmts.push(db.prepare(
    `INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at)
     SELECT ?,?,?,?,?, 'scan_run', ?, ?, ? WHERE EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`,
  ).bind(newId('aud'), org.orgId, `user:${user.id}`, user.name, 'scan.create', runId,
    JSON.stringify({ asset_id: asset.id, profile_id: profile.id, engines: summary.engines, consent_version: needsConsent ? CONSENT_TEXT_VERSION : null }), t, runId));
  let res: D1Result[];
  try { res = await db.batch(stmts); } catch (e) {
    if (idemKey && /UNIQUE/i.test(String(e))) {
      const prior = await db.prepare('SELECT * FROM scan_runs WHERE org_id = ? AND idempotency_key = ?').bind(org.orgId, idemKey).first<RunRow>();
      if (prior) return { run: runView(prior), replayed: true };
    }
    throw e;
  }
  if (!res[0].meta.changes) {
    const c = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM scan_runs WHERE org_id = ?1 AND status IN ('QUEUED','RUNNING')) AS active,
              (SELECT COUNT(*) FROM scan_runs WHERE org_id = ?1 AND created_at >= ?2) AS today`,
    ).bind(org.orgId, day).first<{ active: number; today: number }>();
    if ((c?.active ?? 0) >= MAX_ACTIVE_RUNS) throw new HttpError(429, 'concurrency_limit', `At most ${MAX_ACTIVE_RUNS} scans may run at once`, { limit: MAX_ACTIVE_RUNS, active: c?.active });
    throw new HttpError(429, 'quota_scans', `Daily scan limit reached (${c?.today}/${limit})`, { limit, used: c?.today });
  }
  const run = await db.prepare('SELECT * FROM scan_runs WHERE id = ?').bind(runId).first<RunRow>();
  return { run: runView({ ...run!, asset_name: asset.name, asset_identifier: asset.identifier }), replayed: false };
}

/* ---------------- cancel ---------------- */
export async function cancelRun(db: D1Database, orgId: string, runId: string, actor: { actor: string; label: string | null; userId?: string | null; platform?: boolean }) {
  const t = now();
  const res = await db.batch([
    db.prepare(`UPDATE scan_runs SET status = 'CANCELLED', finished_at = ?, cancelled_by = ? WHERE id = ? AND org_id = ? AND status IN ('QUEUED','RUNNING')`)
      .bind(t, actor.userId ?? actor.actor, runId, orgId),
    db.prepare(`UPDATE scan_jobs SET status = 'CANCELLED', finished_at = ?, lease_expires_at = NULL, error = COALESCE(error, 'cancelled')
                 WHERE run_id = ? AND org_id = ? AND status IN ('QUEUED','LEASED')`).bind(t, runId, orgId),
  ]);
  const changed = (res[0].meta.changes ?? 0) > 0;
  if (changed && !actor.platform) {
    await auditStmt(db, { orgId, actor: actor.actor, actorLabel: actor.label, action: scanAudit('scan.cancel'), objectType: 'scan_run', objectId: runId,
      meta: { jobs_cancelled: res[1].meta.changes ?? 0 } }).run();
  }
  return changed;
}

/* ---------------- queue ---------------- */
/** Expired leases → QUEUED (backoff) or DEAD; stale unleased RUNNER jobs → DEAD. Returns counts. */
export async function requeueExpired(db: D1Database, nowIso = now()): Promise<{ requeued: number; dead: number; stale: number }> {
  const expired = (await db.prepare(
    `SELECT id, run_id, attempts, max_attempts FROM scan_jobs WHERE status = 'LEASED' AND lease_expires_at < ? LIMIT 200`,
  ).bind(nowIso).all<Pick<JobRow, 'id' | 'run_id' | 'attempts' | 'max_attempts'>>()).results;
  const stmts: D1PreparedStatement[] = [];
  let dead = 0;
  for (const j of expired) {
    if (j.attempts >= j.max_attempts) {
      dead++;
      stmts.push(db.prepare(`UPDATE scan_jobs SET status = 'DEAD', finished_at = ?, lease_expires_at = NULL, leased_by = NULL, error = 'lease_expired'
                              WHERE id = ? AND status = 'LEASED' AND lease_expires_at < ?`).bind(nowIso, j.id, nowIso));
    } else {
      stmts.push(db.prepare(`UPDATE scan_jobs SET status = 'QUEUED', available_at = ?, lease_expires_at = NULL, leased_by = NULL, error = 'lease_expired'
                              WHERE id = ? AND status = 'LEASED' AND lease_expires_at < ?`).bind(addSec(nowIso, backoffS(j.attempts)), j.id, nowIso));
    }
  }
  const staleCut = addSec(nowIso, -QUEUED_MAX_HOURS * 3600);
  const stale = (await db.prepare(
    `SELECT id, run_id FROM scan_jobs WHERE status = 'QUEUED' AND execution = 'RUNNER' AND attempts = 0 AND created_at < ? LIMIT 200`,
  ).bind(staleCut).all<{ id: string; run_id: string }>()).results;
  for (const j of stale) {
    stmts.push(db.prepare(`UPDATE scan_jobs SET status = 'DEAD', finished_at = ?, error = 'no_runner_available' WHERE id = ? AND status = 'QUEUED'`).bind(nowIso, j.id));
  }
  if (stmts.length) await db.batch(stmts);
  for (const runId of new Set([...expired.map((j) => j.run_id), ...stale.map((j) => j.run_id)])) await rollUpRun(db, runId);
  return { requeued: expired.length - dead, dead, stale: stale.length };
}

export const backoffS = (attempts: number) => 60 * (BACKOFF_MIN[Math.min(Math.max(attempts, 1), BACKOFF_MIN.length) - 1]);

/** Atomically leases up to `max` QUEUED jobs of the given engines (enabled in the registry). */
export async function leaseJobs(db: D1Database, o: { execution: 'WORKER' | 'RUNNER'; leasedBy: string; engines: string[]; max: number; leaseS?: number }): Promise<JobRow[]> {
  if (!o.engines.length) return [];
  const t = now();
  const ph = o.engines.map(() => '?').join(',');
  const leaseExpr = o.leaseS ? `?` : `strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (timeout_s + ${RUNNER_LEASE_GRACE_S}) || ' seconds')`;
  const rs = await db.prepare(
    `UPDATE scan_jobs SET status = 'LEASED', progress = NULL, leased_by = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?),
            lease_expires_at = ${leaseExpr}, error = NULL
      WHERE id IN (SELECT j.id FROM scan_jobs j JOIN engine_registry e ON e.id = j.engine_id AND e.enabled = 1 AND e.execution = j.execution
                    WHERE j.execution = ? AND j.status = 'QUEUED' AND j.available_at <= ? AND j.engine_id IN (${ph})
                    ORDER BY j.priority, j.available_at LIMIT ?)
        AND status = 'QUEUED'
      RETURNING *`,
  ).bind(o.leasedBy, t, o.leaseS ? addSec(t, o.leaseS) : t, o.execution, t, ...o.engines, Math.max(1, Math.min(4, o.max))).all<JobRow>();
  const jobs = rs.results;
  const runIds = [...new Set(jobs.map((j) => j.run_id))];
  if (runIds.length) {
    await db.prepare(`UPDATE scan_runs SET status = 'RUNNING', started_at = COALESCE(started_at, ?) WHERE id IN (${runIds.map(() => '?').join(',')}) AND status = 'QUEUED'`)
      .bind(t, ...runIds).run();
  }
  // Re-check eligibility at execution time (org still ACTIVE, asset still verified + in scope).
  const ok: JobRow[] = [];
  for (const j of jobs) {
    const reason = await ineligible(db, j);
    if (!reason) { ok.push(j); continue; }
    await db.prepare(`UPDATE scan_jobs SET status = 'CANCELLED', finished_at = ?, lease_expires_at = NULL, error = ? WHERE id = ? AND status = 'LEASED'`)
      .bind(now(), reason, j.id).run();
    await rollUpRun(db, j.run_id);
  }
  return ok;
}

async function ineligible(db: D1Database, j: JobRow): Promise<string | null> {
  const r = await db.prepare(
    `SELECT o.status AS org_status, r.status AS run_status, a.archived_at, a.verification_status, a.scope_status
       FROM scan_runs r JOIN organizations o ON o.id = r.org_id LEFT JOIN assets a ON a.id = r.asset_id AND a.org_id = r.org_id
      WHERE r.id = ? AND r.org_id = ?`,
  ).bind(j.run_id, j.org_id).first<{ org_status: string; run_status: string; archived_at: string | null; verification_status: string | null; scope_status: string | null }>();
  if (!r) return 'run_missing';
  if (r.run_status === 'CANCELLED') return 'cancelled';
  if (r.org_status !== 'ACTIVE') return 'org_inactive';
  if (!r.verification_status || r.archived_at) return 'asset_missing';
  if (r.verification_status !== 'VERIFIED' && r.verification_status !== 'INHERITED') return 'ownership_lapsed';
  if (r.scope_status !== 'IN_SCOPE') return 'scope_revoked';
  return null;
}

/* ---------------- completion ---------------- */
export interface CompleteOutcome { job_status: string; run_status: string | null; counts?: Record<string, number>; verified_fixed?: number; still_present?: number }

/**
 * Applies an engine result to a LEASED job held by `leasedBy`. SUCCEEDED → findings via the ingest core
 * (bound to the job's org/asset) + rescan verification; FAILED → backoff or FAILED/DEAD.
 * Returns null when the lease is no longer held (cancelled / expired / someone else).
 */
export async function completeJob(env: Env, job: JobRow, leasedBy: string, result: EngineResult, actor: string): Promise<CompleteOutcome | null> {
  const db = env.DB;
  const cur = await db.prepare('SELECT * FROM scan_jobs WHERE id = ?').bind(job.id).first<JobRow>();
  if (!cur || cur.status !== 'LEASED' || cur.leased_by !== leasedBy) return null;
  const t = now();
  const summary = sanitizeSummary(result.summary);
  if (result.status === 'SUCCEEDED') {
    const run = await db.prepare('SELECT * FROM scan_runs WHERE id = ? AND org_id = ?').bind(cur.run_id, cur.org_id).first<RunRow>();
    if (!run) return null;
    const out = await ingestEngineResult(env, { job: cur, run, result, actor });
    const res = await db.prepare(
      `UPDATE scan_jobs SET status = 'SUCCEEDED', finished_at = ?, lease_expires_at = NULL, result_summary = ?, error = NULL
        WHERE id = ? AND status = 'LEASED' AND leased_by = ?`,
    ).bind(t, JSON.stringify({ ...summary, findings: result.findings.length, ...out }), cur.id, leasedBy).run();
    if (!res.meta.changes) return null;
    const rs = await rollUpRun(db, cur.run_id);
    return { job_status: 'SUCCEEDED', run_status: rs, ...out };
  }
  const err = redact(String(summary.error ?? 'engine_failed'), 300) ?? 'engine_failed';
  const retry = summary.retryable !== false && cur.attempts < cur.max_attempts;
  const status = retry ? 'QUEUED' : cur.attempts >= cur.max_attempts && summary.retryable !== false ? 'DEAD' : 'FAILED';
  const res = await db.prepare(
    `UPDATE scan_jobs SET status = ?, available_at = ?, finished_at = ?, lease_expires_at = NULL, leased_by = CASE WHEN ? = 'QUEUED' THEN NULL ELSE leased_by END,
            result_summary = ?, error = ? WHERE id = ? AND status = 'LEASED' AND leased_by = ?`,
  ).bind(status, retry ? addSec(t, backoffS(cur.attempts)) : cur.available_at, retry ? null : t, status, JSON.stringify(summary), err, cur.id, leasedBy).run();
  if (!res.meta.changes) return null;
  const rs = await rollUpRun(db, cur.run_id);
  return { job_status: status, run_status: rs };
}

function sanitizeSummary(s: unknown): Record<string, unknown> {
  const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
  const text = JSON.stringify(o);
  if (text.length > 8192) return { truncated: true, error: typeof o.error === 'string' ? o.error.slice(0, 300) : undefined, retryable: o.retryable };
  return o;
}

/** Recomputes a run's status from its jobs. */
export async function rollUpRun(db: D1Database, runId: string): Promise<string | null> {
  const run = await db.prepare('SELECT status FROM scan_runs WHERE id = ?').bind(runId).first<{ status: string }>();
  if (!run) return null;
  if (run.status === 'CANCELLED') return run.status;
  const rows = (await db.prepare('SELECT status, COUNT(*) AS n FROM scan_jobs WHERE run_id = ? GROUP BY status').bind(runId).all<{ status: string; n: number }>()).results;
  const c = Object.fromEntries(rows.map((r) => [r.status, r.n])) as Record<string, number>;
  const total = rows.reduce((s, r) => s + r.n, 0);
  const done = rows.filter((r) => TERMINAL.has(r.status)).reduce((s, r) => s + r.n, 0);
  const t = now();
  let status: string;
  if (total && done === total) {
    const ok = c.SUCCEEDED ?? 0;
    status = ok === total ? 'SUCCEEDED' : ok > 0 ? 'PARTIAL' : (c.CANCELLED ?? 0) === total ? 'CANCELLED' : 'FAILED';
    const fin = await db.prepare(`UPDATE scan_runs SET status = ?, finished_at = COALESCE(finished_at, ?), summary = json_set(summary, '$.jobs', json(?))
                       WHERE id = ? AND status IN ('QUEUED','RUNNING')`).bind(status, t, JSON.stringify(c), runId).run();
    // S5 hook (lib/monitors-changes.ts): once per run, on the transition to terminal → scan.failed/completed events + monitor status.
    if (fin.meta.changes) await onRunTerminal(db, runId, status).catch((e) => console.error('onRunTerminal', e instanceof Error ? e.message : String(e)));
  } else {
    status = (c.LEASED ?? 0) > 0 || done > 0 ? 'RUNNING' : 'QUEUED';
    await db.prepare(`UPDATE scan_runs SET status = ?, started_at = CASE WHEN ? = 'RUNNING' THEN COALESCE(started_at, ?) ELSE started_at END
                       WHERE id = ? AND status IN ('QUEUED','RUNNING')`).bind(status, status, t, runId).run();
  }
  return status;
}

/** Runs whose jobs all ended but which were never closed (the Worker died, or D1 refused, between the two writes).
 *  Left open they hold a concurrency slot for ever and stop every later scan of the business (2026-12-10). */
export async function closeOrphanRuns(db: D1Database): Promise<number> {
  const rows = (await db.prepare(
    `SELECT id FROM scan_runs r WHERE status IN ('QUEUED','RUNNING') AND EXISTS (SELECT 1 FROM scan_jobs j WHERE j.run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM scan_jobs j WHERE j.run_id = r.id AND j.status NOT IN ('SUCCEEDED','FAILED','DEAD','CANCELLED')) LIMIT 20`,
  ).all<{ id: string }>()).results;
  for (const r of rows) await rollUpRun(db, r.id);
  return rows.length;
}

/* ---------------- Worker execution (cron) ---------------- */
export async function runWorkerJobs(env: Env, budgetMs: number, onProgress?: (runId: string) => Promise<void>): Promise<Record<string, number>> {
  const end = Date.now() + budgetMs;
  const db = env.DB;
  await syncWorkerEngines(db);
  const rq = await requeueExpired(db);
  await closeOrphanRuns(db);
  const out: Record<string, number> = { ran: 0, succeeded: 0, failed: 0, requeued: rq.requeued, dead: rq.dead + rq.stale };
  while (Date.now() < end - 3000) {
    const [job] = await leaseJobs(db, { execution: 'WORKER', leasedBy: 'worker', engines: Object.keys(WORKER_ENGINES), max: 1, leaseS: WORKER_LEASE_S });
    if (!job) break;
    out.ran++;
    await onProgress?.(job.run_id).catch(() => undefined);
    const eng = WORKER_ENGINES[job.engine_id];
    const input = parseJson<EngineInput | null>(job.input, null);
    let result: EngineResult;
    if (!eng || !input) {
      result = { status: 'FAILED', summary: { error: 'engine_or_input_missing', retryable: false }, findings: [] };
    } else {
      const deadline = Math.min(Date.now() + Math.min(eng.manifest.timeout_s, WORKER_LEASE_S - 10) * 1000, end);
      const ctx = buildContext(env, input, { deadline, extraAllowHosts: job.engine_id === 'ct_discovery' ? ['crt.sh', 'api.certspotter.com'] : [] });
      try {
        result = await eng.run(input, ctx);
      } catch (e) {
        const unsafe = e instanceof UnsafeTargetError;
        result = { status: 'FAILED', findings: [], summary: {
          error: unsafe ? `unsafe_target:${e.code}` : e instanceof BudgetExceeded ? 'request_budget_exceeded' : `engine_error:${e instanceof Error ? e.message.slice(0, 120) : 'unknown'}`,
          retryable: !unsafe, requests: ctx.requests() } };
      }
    }
    try {
      const o = await completeJob(env, job, 'worker', result, `engine:${job.engine_id}`);
      if (o?.job_status === 'SUCCEEDED') out.succeeded++; else out.failed++;
      await onProgress?.(job.run_id).catch(() => undefined);
    } catch (e) {
      console.error('worker job complete failed', job.id, e instanceof Error ? e.message : String(e));
      out.failed++;
      await completeJob(env, job, 'worker', { status: 'FAILED', findings: [], summary: { error: 'ingest_error', retryable: true } }, `engine:${job.engine_id}`).catch(() => undefined);
    }
  }
  return out;
}
