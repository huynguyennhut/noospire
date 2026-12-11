// S4 remediation workflow (owner: intel agent): tasks over findings, assignment + notification,
// "Yêu cầu kiểm tra lại / Request re-check" (single-engine rescan through the orchestrator's queue) and
// "check requests" from a member to an analyst.
//
// Re-check gates (same as POST /scans — lib/orchestrator.ts createRun — re-applied here because a re-check
// queues ONE engine, not a whole profile): scan.run permission (VIEWER/AUDITOR/ENGINEER cannot), org ACTIVE,
// asset in the member's projects, ownership VERIFIED/INHERITED, scope IN_SCOPE, engine enabled + supports the
// asset type, L1 needs consent, L2 refused, and the same atomic concurrency (MAX_ACTIVE_RUNS) + daily quota
// (max_scans_per_day) conditional insert. Worker (L0) engines run immediately; runner engines stay queued.
import { z } from 'zod';
import type { Env, OrgContext, Role, SessionUser, Severity } from './types';
import { OPEN_STATUSES } from './types';
import { HttpError, notFound } from './errors';
import { can, inProject, projectFilter, requirePerm, requireProject } from './rbac';
import { auditStmt, type AuditAction } from './audit';
import { emitEventStmt } from './events';
import { redact } from './redact';
import { dueFor } from './ingest-core';
import { utcDayStart } from './quotas';
import { UnsafeTargetError } from './net';
import { id as newId, now, parseJson } from './util';
import {
  CONSENT_TEXT_VERSION, MAX_ACTIVE_RUNS, WORKER_LEASE_S, buildInput, completeJob, hostOf, isThirdParty, manifestOf, syncWorkerEngines,
  type JobRow, type ProfileRow, type RegistryRow,
} from './orchestrator';
import { WORKER_ENGINES } from '../engines';
import { buildContext } from '../engines/ctx';
import { BudgetExceeded, type EngineInput, type EngineResult } from '../engines/types';
import { INTEL_ENGINE } from './intel-match';

export const taskAudit = (a: string) => a as AuditAction; // task.* (audit.ts union extended additively)
const SEV_RANK: Record<string, number> = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const CLOSED_FINDING = ['RESOLVED', 'FALSE_POSITIVE', 'RISK_ACCEPTED'];
export const TASK_STATUSES = ['OPEN', 'IN_PROGRESS', 'RECHECK_PENDING', 'DONE', 'CANCELLED'] as const;

export interface TaskRow {
  id: string; org_id: string; project_id: string; asset_id: string | null; kind: 'REMEDIATION' | 'CHECK_REQUEST'; title: string; status: string;
  assignee_user_id: string | null; created_by: string; due_at: string | null; recheck_run_id: string | null; recheck_finding_id: string | null;
  recheck_engine_id: string | null; recheck_requested_by: string | null; recheck_requested_at: string | null; recheck_result: string | null;
  recheck_finished_at: string | null; created_at: string; updated_at: string; closed_at: string | null;
}

export const CreateTaskSchema = z.object({
  finding_ids: z.array(z.string().min(1).max(64)).min(1).max(50),
  title: z.string().trim().min(3).max(300).optional(),
  assignee_user_id: z.string().min(1).max(64).nullish(),
  due_at: z.string().datetime().nullish(),
  note: z.string().trim().min(1).max(4000).optional(),
});
export const CheckRequestSchema = z.object({
  finding_ids: z.array(z.string().min(1).max(64)).min(1).max(50),
  analyst_user_id: z.string().min(1).max(64),
  note: z.string().trim().min(1).max(4000).optional(),
});
export const PatchTaskSchema = z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED']).optional(),
  assignee_user_id: z.string().min(1).max(64).nullable().optional(),
  due_at: z.string().datetime().nullable().optional(),
  note: z.string().trim().min(1).max(4000).optional(),
});
export const RecheckSchema = z.object({
  finding_id: z.string().min(1).max(64).optional(),
  consent: z.object({ accepted: z.boolean(), text_version: z.string().max(40) }).nullish(),
});

interface FindingLite { id: string; project_id: string; asset_id: string; title: string; severity: Severity; status: string; due_at: string | null; engine_id: string | null; verification_status: string; last_scan_run_id: string | null; updated_at: string }

async function loadFindings(db: D1Database, org: OrgContext, ids: string[]): Promise<FindingLite[]> {
  const uniq = [...new Set(ids)];
  const pf = projectFilter(org, 'project_id');
  const rows = (await db.prepare(
    `SELECT id, project_id, asset_id, title, severity, status, due_at, engine_id, verification_status, last_scan_run_id, updated_at FROM findings
      WHERE org_id = ? AND ${pf.sql} AND id IN (${uniq.map(() => '?').join(',')})`,
  ).bind(org.orgId, ...pf.binds, ...uniq).all<FindingLite>()).results;
  if (rows.length !== uniq.length) throw notFound(); // unknown, other org or out of the member's projects: indistinguishable
  return rows;
}

/** 422 unless `userId` is a member who can see `projectId` (and, when given, holds one of `roles`). */
async function checkAssignee(db: D1Database, orgId: string, userId: string, projectId: string, roles?: Role[]): Promise<void> {
  const m = await db.prepare('SELECT role, project_ids FROM memberships WHERE org_id = ? AND user_id = ?').bind(orgId, userId).first<{ role: Role; project_ids: string | null }>();
  const ok = m && m.role !== 'AUDITOR' && m.role !== 'BILLING' && (!roles || roles.includes(m.role))
    && (m.project_ids === null || parseJson<string[]>(m.project_ids, []).includes(projectId));
  if (!ok) throw new HttpError(422, 'validation', 'Assignee must be a member with access to this project', [{ path: ['assignee_user_id'], message: 'invalid_assignee' }]);
}

function slaDue(findings: FindingLite[], org: OrgContext, t: string): string | null {
  const dues = findings.map((f) => f.due_at).filter((d): d is string => !!d).sort();
  if (dues.length) return dues[0];
  const worst = findings.reduce((a, f) => (SEV_RANK[f.severity] > SEV_RANK[a] ? f.severity : a), 'INFO' as Severity);
  return dueFor(worst, org.settings, t);
}

function assignedEvent(db: D1Database, org: OrgContext, task: { id: string; title: string; asset_id: string | null; kind: string }, assignee: string, by: SessionUser) {
  return emitEventStmt(db, {
    orgId: org.orgId, kind: 'task.assigned', severity: 'INFO',
    title: task.kind === 'CHECK_REQUEST' ? `Yêu cầu kiểm tra: ${task.title}` : `Việc khắc phục được giao: ${task.title}`,
    objectType: 'remediation_task', objectId: task.id, assetId: task.asset_id,
    data: { assignee_user_id: assignee, assigned_by: by.id, kind: task.kind, title_en: task.kind === 'CHECK_REQUEST' ? `Check request: ${task.title}` : `Remediation task assigned: ${task.title}` },
  });
}

async function insertTask(db: D1Database, org: OrgContext, user: SessionUser, findings: FindingLite[], o: {
  kind: 'REMEDIATION' | 'CHECK_REQUEST'; title?: string; assignee: string | null; due: string | null; note?: string;
}): Promise<string> {
  const projects = new Set(findings.map((f) => f.project_id));
  if (projects.size !== 1) throw new HttpError(422, 'validation', 'All findings of a task must belong to one project', [{ path: ['finding_ids'], message: 'mixed_projects' }]);
  const projectId = findings[0].project_id;
  const assets = new Set(findings.map((f) => f.asset_id));
  const assetId = assets.size === 1 ? findings[0].asset_id : null;
  const t = now();
  const id = newId('tsk');
  const title = redact(o.title ?? (findings.length === 1 ? findings[0].title : `${findings[0].title} (+${findings.length - 1})`), 300) ?? 'Task';
  const actor = `user:${user.id}`;
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO remediation_tasks (id, org_id, project_id, asset_id, kind, title, status, assignee_user_id, created_by, due_at, created_at, updated_at)
                VALUES (?,?,?,?,?,?, 'OPEN', ?,?,?,?,?)`).bind(id, org.orgId, projectId, assetId, o.kind, title, o.assignee, actor, o.due, t, t),
    ...findings.map((f) => db.prepare('INSERT INTO remediation_task_findings (task_id, org_id, finding_id) VALUES (?,?,?)').bind(id, org.orgId, f.id)),
    auditStmt(db, { orgId: org.orgId, actor, actorLabel: user.name, action: taskAudit('task.create'), objectType: 'remediation_task', objectId: id,
      meta: { kind: o.kind, findings: findings.map((f) => f.id), assignee_user_id: o.assignee, due_at: o.due } }),
  ];
  if (o.note) stmts.push(db.prepare('INSERT INTO remediation_task_notes (id, task_id, org_id, author, body, at) VALUES (?,?,?,?,?,?)').bind(newId('tno'), id, org.orgId, actor, redact(o.note, 4000), t));
  if (o.assignee) stmts.push(assignedEvent(db, org, { id, title, asset_id: assetId, kind: o.kind }, o.assignee, user));
  await db.batch(stmts);
  return id;
}

export async function createTask(db: D1Database, org: OrgContext, user: SessionUser, b: z.infer<typeof CreateTaskSchema>): Promise<string> {
  requirePerm(org, taskPerm('task.manage'));
  const findings = await loadFindings(db, org, b.finding_ids);
  if (b.assignee_user_id) await checkAssignee(db, org.orgId, b.assignee_user_id, findings[0].project_id);
  return insertTask(db, org, user, findings, { kind: 'REMEDIATION', title: b.title, assignee: b.assignee_user_id ?? null, due: b.due_at ?? slaDue(findings, org, now()), note: b.note });
}

/** A member (e.g. an engineer who fixed something) asks an analyst to check: assign + notify. */
export async function createCheckRequest(db: D1Database, org: OrgContext, user: SessionUser, b: z.infer<typeof CheckRequestSchema>): Promise<string> {
  requirePerm(org, taskPerm('task.work'));
  const findings = await loadFindings(db, org, b.finding_ids);
  await checkAssignee(db, org.orgId, b.analyst_user_id, findings[0].project_id, ['OWNER', 'ADMIN', 'ANALYST']);
  return insertTask(db, org, user, findings, { kind: 'CHECK_REQUEST', title: `Kiểm tra lại: ${findings[0].title}`.slice(0, 300), assignee: b.analyst_user_id,
    due: slaDue(findings, org, now()), note: b.note });
}

export const taskPerm = (a: string) => a as Parameters<typeof requirePerm>[1];

export async function loadTask(db: D1Database, org: OrgContext, id: string): Promise<TaskRow> {
  const t = await db.prepare('SELECT * FROM remediation_tasks WHERE id = ? AND org_id = ?').bind(id, org.orgId).first<TaskRow>();
  if (!t || !inProject(org, t.project_id)) throw notFound();
  return t;
}

export async function patchTask(db: D1Database, org: OrgContext, user: SessionUser, task: TaskRow, b: z.infer<typeof PatchTaskSchema>): Promise<void> {
  const manage = can(org, taskPerm('task.manage'));
  const mine = task.assignee_user_id === user.id || task.created_by === `user:${user.id}`;
  if (!manage) {
    if (!can(org, taskPerm('task.work')) || !mine) throw new HttpError(403, 'forbidden', 'Only the assignee or an analyst can change this task');
    if (b.due_at !== undefined) throw new HttpError(403, 'forbidden', 'Only analysts can change due dates');
    if (b.assignee_user_id !== undefined && b.assignee_user_id !== user.id && !(b.assignee_user_id === null && task.assignee_user_id === user.id)) {
      throw new HttpError(403, 'forbidden', 'You may only assign tasks to yourself');
    }
  }
  const t = now();
  const actor = `user:${user.id}`;
  const sets: string[] = [];
  const binds: (string | null)[] = [];
  const stmts: D1PreparedStatement[] = [];
  const meta: Record<string, unknown> = {};
  if (b.status !== undefined && b.status !== task.status) {
    if (task.status === 'RECHECK_PENDING' && b.status !== 'CANCELLED') throw new HttpError(409, 'invalid_transition', 'A re-check is in progress');
    sets.push('status = ?'); binds.push(b.status);
    sets.push('closed_at = ?'); binds.push(b.status === 'DONE' || b.status === 'CANCELLED' ? t : null);
    meta.status = { from: task.status, to: b.status };
  }
  if (b.assignee_user_id !== undefined && b.assignee_user_id !== task.assignee_user_id) {
    if (b.assignee_user_id) await checkAssignee(db, org.orgId, b.assignee_user_id, task.project_id, task.kind === 'CHECK_REQUEST' ? ['OWNER', 'ADMIN', 'ANALYST'] : undefined);
    sets.push('assignee_user_id = ?'); binds.push(b.assignee_user_id);
    meta.assignee = { from: task.assignee_user_id, to: b.assignee_user_id };
    if (b.assignee_user_id) stmts.push(assignedEvent(db, org, task, b.assignee_user_id, user));
  }
  if (b.due_at !== undefined && b.due_at !== task.due_at) { sets.push('due_at = ?'); binds.push(b.due_at); meta.due_at = { from: task.due_at, to: b.due_at }; }
  if (b.note) {
    stmts.push(db.prepare('INSERT INTO remediation_task_notes (id, task_id, org_id, author, body, at) VALUES (?,?,?,?,?,?)').bind(newId('tno'), task.id, org.orgId, actor, redact(b.note, 4000), t));
    meta.note = true;
  }
  if (!sets.length && !b.note) return;
  if (sets.length) stmts.unshift(db.prepare(`UPDATE remediation_tasks SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND org_id = ?`).bind(...binds, t, task.id, org.orgId));
  else stmts.unshift(db.prepare('UPDATE remediation_tasks SET updated_at = ? WHERE id = ? AND org_id = ?').bind(t, task.id, org.orgId));
  stmts.push(auditStmt(db, { orgId: org.orgId, actor, actorLabel: user.name, action: taskAudit(meta.assignee ? 'task.assign' : 'task.update'),
    objectType: 'remediation_task', objectId: task.id, meta }));
  await db.batch(stmts);
}

/* ---------------- re-check ---------------- */
interface AssetRow { id: string; org_id: string; project_id: string; name: string; type: string; identifier: string; archived_at: string | null; verification_status: string; scope_status: string; tags?: string }

/** Engine that re-observes a finding: its own engine, or for intel matches the engine that observed the technology. */
async function recheckEngineFor(db: D1Database, orgId: string, f: FindingLite): Promise<string> {
  if (f.engine_id === INTEL_ENGINE) {
    const row = await db.prepare(`SELECT t.source_engine FROM intel_matches m JOIN asset_technologies t ON t.id = m.tech_id AND t.org_id = m.org_id
                                   WHERE m.org_id = ? AND m.finding_id = ? LIMIT 1`).bind(orgId, f.id).first<{ source_engine: string }>();
    if (row) return row.source_engine;
    throw new HttpError(422, 'not_rescannable', 'The technology behind this match is no longer observed; run a scan of the asset instead');
  }
  if (!f.engine_id) throw new HttpError(422, 'not_rescannable', 'Imported findings cannot be re-checked by NoosPire; re-import from the source tool');
  return f.engine_id;
}

export interface RecheckQueued { run_id: string; job_id: string; engine_id: string; execution: 'WORKER' | 'RUNNER'; profile_id: string }

export async function queueRecheck(env: Env, org: OrgContext, user: SessionUser, task: TaskRow, b: z.infer<typeof RecheckSchema>): Promise<RecheckQueued> {
  requirePerm(org, 'scan.run');
  const db = env.DB;
  if (task.status === 'DONE' || task.status === 'CANCELLED') throw new HttpError(409, 'invalid_transition', 'Task is closed');
  if (task.status === 'RECHECK_PENDING') throw new HttpError(409, 'recheck_pending', 'A re-check is already in progress');
  const linked = (await db.prepare('SELECT finding_id FROM remediation_task_findings WHERE task_id = ? AND org_id = ?').bind(task.id, org.orgId).all<{ finding_id: string }>()).results.map((r) => r.finding_id);
  const fid = b.finding_id ?? linked[0];
  if (!fid || !linked.includes(fid)) throw new HttpError(422, 'validation', 'finding_id must be one of the task findings', [{ path: ['finding_id'], message: 'not_in_task' }]);
  const [f] = await loadFindings(db, org, [fid]);
  const engineId = await recheckEngineFor(db, org.orgId, f);

  // Gates (mirrors orchestrator.createRun).
  if (org.status !== 'ACTIVE') throw new HttpError(403, 'org_inactive', 'Organization is not active');
  const asset = await db.prepare('SELECT id, org_id, project_id, name, type, identifier, archived_at, verification_status, scope_status, tags FROM assets WHERE id = ? AND org_id = ?')
    .bind(f.asset_id, org.orgId).first<AssetRow>();
  if (!asset || asset.archived_at) throw notFound();
  requireProject(org, asset.project_id);
  if (asset.verification_status !== 'VERIFIED' && asset.verification_status !== 'INHERITED') {
    throw new HttpError(409, 'ownership_required', 'Asset ownership must be verified before scanning', { verification_status: asset.verification_status });
  }
  if (asset.scope_status !== 'IN_SCOPE') throw new HttpError(409, 'scope_required', 'Asset is not approved as in scope', { scope_status: asset.scope_status });
  await syncWorkerEngines(db);
  const reg = await db.prepare('SELECT * FROM engine_registry WHERE id = ?').bind(engineId).first<RegistryRow>();
  if (!reg) throw new HttpError(422, 'no_engines', 'The engine that produced this finding is not registered', { engine_id: engineId });
  if (!reg.enabled) throw new HttpError(409, 'engine_disabled', 'The engine that produced this finding is disabled', { engine_id: engineId });
  const m = manifestOf(reg);
  if (m.tier === 'L2') throw new HttpError(422, 'tier_unavailable', 'L2 testing is not available');
  if (!(m.asset_types ?? []).includes(asset.type)) throw new HttpError(422, 'no_engines', 'Engine does not support this asset type', { engine_id: engineId });
  const profiles = (await db.prepare('SELECT * FROM scan_profiles').all<ProfileRow>()).results
    .filter((p) => parseJson<string[]>(p.engines, []).includes(engineId) && p.max_tier !== 'L2' && !(m.tier === 'L1' && p.max_tier === 'L0'))
    .sort((a, b) => (a.max_tier < b.max_tier ? -1 : a.max_tier > b.max_tier ? 1 : parseJson<string[]>(a.engines, []).length - parseJson<string[]>(b.engines, []).length));
  const profile = profiles[0];
  if (!profile) throw new HttpError(422, 'no_engines', 'No scan profile includes this engine', { engine_id: engineId });
  const needsConsent = m.tier !== 'L0';
  if (needsConsent && !(b.consent?.accepted === true && b.consent.text_version === CONSENT_TEXT_VERSION)) {
    throw new HttpError(422, 'consent_required', 'This engine sends active traffic; consent is required', { text_version: CONSENT_TEXT_VERSION });
  }
  if (needsConsent && isThirdParty(asset)) throw new HttpError(422, 'third_party', 'This host is run by a third party; only the configuration check is allowed');
  const host = hostOf(asset);
  if (!host) throw new HttpError(422, 'invalid_target', 'This asset type or identifier cannot be assessed by network engines');
  const knownHosts = engineId === 'ct_discovery'
    ? (await db.prepare('SELECT type, identifier FROM assets WHERE org_id = ? AND archived_at IS NULL LIMIT 2000').bind(org.orgId).all<AssetRow>()).results
      .map((a) => hostOf(a)).filter((x): x is string => !!x)
    : undefined;
  const input = buildInput(asset, host, m, { settings: org.settings, knownHosts });

  const t = now();
  const runId = newId('run');
  const jobId = newId('job');
  const limit = org.limits.max_scans_per_day;
  const day = utcDayStart(t);
  const consent = needsConsent ? JSON.stringify({ tier: m.tier, accepted_by: user.id, accepted_at: t, text_version: CONSENT_TEXT_VERSION }) : null;
  const summary = { host, engines: [engineId], skipped: [], recheck: { task_id: task.id, finding_id: f.id } };
  const res = await db.batch([
    db.prepare(
      `INSERT INTO scan_runs (id, org_id, project_id, asset_id, profile_id, status, trigger, consent, requested_by, priority, summary, created_at)
       SELECT ?,?,?,?,?, 'QUEUED', 'RESCAN', ?,?, 1, ?, ?
        WHERE (SELECT COUNT(*) FROM scan_runs WHERE org_id = ? AND status IN ('QUEUED','RUNNING')) < ?
          AND (SELECT COUNT(*) FROM scan_runs WHERE org_id = ? AND created_at >= ?) < ?`,
    ).bind(runId, org.orgId, asset.project_id, asset.id, profile.id, consent, user.id, JSON.stringify(summary), t, org.orgId, MAX_ACTIVE_RUNS, org.orgId, day, limit),
    db.prepare(
      `INSERT INTO scan_jobs (id, run_id, org_id, engine_id, execution, status, priority, input, attempts, max_attempts, available_at, timeout_s, created_at)
       SELECT ?,?,?,?,?, 'QUEUED', 1, ?, 0, 3, ?, ?, ? WHERE EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`,
    ).bind(jobId, runId, org.orgId, engineId, reg.execution, JSON.stringify(input), t, Math.min(3600, m.timeout_s ?? 600), t, runId),
    db.prepare(`UPDATE remediation_tasks SET status = 'RECHECK_PENDING', recheck_run_id = ?, recheck_finding_id = ?, recheck_engine_id = ?, recheck_requested_by = ?,
                  recheck_requested_at = ?, recheck_result = NULL, recheck_finished_at = NULL, updated_at = ?
                 WHERE id = ? AND org_id = ? AND EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`)
      .bind(runId, f.id, engineId, user.id, t, t, task.id, org.orgId, runId),
    db.prepare(`UPDATE findings SET verification_status = 'PENDING_RESCAN' WHERE id = ? AND org_id = ? AND engine_id IS NOT NULL AND engine_id <> ?
                  AND EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`).bind(f.id, org.orgId, INTEL_ENGINE, runId),
    db.prepare(`INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at)
                SELECT ?,?,?,?, 'scan.create', 'scan_run', ?, ?, ? WHERE EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`)
      .bind(newId('aud'), org.orgId, `user:${user.id}`, user.name, runId, JSON.stringify({ asset_id: asset.id, profile_id: profile.id, engines: [engineId], recheck_task: task.id,
        consent_version: needsConsent ? CONSENT_TEXT_VERSION : null }), t, runId),
    db.prepare(`INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at)
                SELECT ?,?,?,?, 'task.recheck', 'remediation_task', ?, ?, ? WHERE EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`)
      .bind(newId('aud'), org.orgId, `user:${user.id}`, user.name, task.id, JSON.stringify({ run_id: runId, finding_id: f.id, engine_id: engineId }), t, runId),
    emitEventStmtIf(db, runId, {
      orgId: org.orgId, kind: 'recheck.requested', severity: 'INFO', title: `Yêu cầu kiểm tra lại: ${task.title}`, objectType: 'remediation_task', objectId: task.id,
      assetId: asset.id, data: { run_id: runId, finding_id: f.id, engine_id: engineId, execution: reg.execution, requested_by: user.id, title_en: `Re-check requested: ${task.title}` },
    }),
  ]);
  if (!res[0].meta.changes) {
    const c = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM scan_runs WHERE org_id = ?1 AND status IN ('QUEUED','RUNNING')) AS active,
              (SELECT COUNT(*) FROM scan_runs WHERE org_id = ?1 AND created_at >= ?2) AS today`,
    ).bind(org.orgId, day).first<{ active: number; today: number }>();
    if ((c?.active ?? 0) >= MAX_ACTIVE_RUNS) throw new HttpError(429, 'concurrency_limit', `At most ${MAX_ACTIVE_RUNS} scans may run at once`, { limit: MAX_ACTIVE_RUNS, active: c?.active });
    throw new HttpError(429, 'quota_scans', `Daily scan limit reached (${c?.today}/${limit})`, { limit, used: c?.today });
  }
  return { run_id: runId, job_id: jobId, engine_id: engineId, execution: reg.execution, profile_id: profile.id };
}

/** emitEventStmt guarded by the run having been created in the same batch. */
function emitEventStmtIf(db: D1Database, runId: string, e: Parameters<typeof emitEventStmt>[1]): D1PreparedStatement {
  const data = JSON.stringify(e.data ?? {});
  return db.prepare(`INSERT INTO notification_events (id, org_id, kind, severity, title, body, object_type, object_id, asset_id, data, dedupe_key, created_at)
                     SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM scan_runs WHERE id = ?)`)
    .bind(newId('nev'), e.orgId, e.kind, e.severity ?? 'INFO', redact(e.title, 300) ?? '', e.body ?? null, e.objectType ?? null, e.objectId ?? null, e.assetId ?? null,
      redact(data, 8192) ?? '{}', e.dedupeKey ?? null, now(), runId);
}

/** Runs one queued WORKER job right now (the re-check path; the cron would otherwise pick it up within a minute). */
export async function runWorkerJobNow(env: Env, jobId: string): Promise<string | null> {
  const db = env.DB;
  const t = now();
  const exp = new Date(Date.now() + WORKER_LEASE_S * 1000).toISOString();
  const job = await db.prepare(
    `UPDATE scan_jobs SET status = 'LEASED', leased_by = 'worker', attempts = attempts + 1, started_at = COALESCE(started_at, ?), lease_expires_at = ?, error = NULL
      WHERE id = ? AND status = 'QUEUED' AND execution = 'WORKER' RETURNING *`,
  ).bind(t, exp, jobId).first<JobRow>();
  if (!job) return null;
  await db.prepare(`UPDATE scan_runs SET status = 'RUNNING', started_at = COALESCE(started_at, ?) WHERE id = ? AND status = 'QUEUED'`).bind(t, job.run_id).run();
  const eng = WORKER_ENGINES[job.engine_id];
  const input = parseJson<EngineInput | null>(job.input, null);
  let result: EngineResult;
  if (!eng || !input) {
    result = { status: 'FAILED', summary: { error: 'engine_or_input_missing', retryable: false }, findings: [] };
  } else {
    const ctx = buildContext(env, input, { deadline: Date.now() + Math.min(eng.manifest.timeout_s, WORKER_LEASE_S - 10) * 1000,
      extraAllowHosts: job.engine_id === 'ct_discovery' ? ['crt.sh', 'api.certspotter.com'] : [] });
    try { result = await eng.run(input, ctx); } catch (e) {
      const unsafe = e instanceof UnsafeTargetError;
      result = { status: 'FAILED', findings: [], summary: {
        error: unsafe ? `unsafe_target:${e.code}` : e instanceof BudgetExceeded ? 'request_budget_exceeded' : `engine_error:${e instanceof Error ? e.message.slice(0, 120) : 'unknown'}`,
        retryable: !unsafe, requests: ctx.requests() } };
    }
  }
  const o = await completeJob(env, job, 'worker', result, `engine:${job.engine_id}`);
  return o?.job_status ?? null;
}

/** Records re-check results on tasks whose rescan run finished. Idempotent; called by the cron and on read. */
export async function settleRechecks(db: D1Database, o: { orgId?: string; limit?: number } = {}): Promise<number> {
  const rows = (await db.prepare(
    `SELECT t.*, r.status AS run_status FROM remediation_tasks t JOIN scan_runs r ON r.id = t.recheck_run_id AND r.org_id = t.org_id
      WHERE t.recheck_run_id IS NOT NULL AND t.recheck_result IS NULL AND r.status IN ('SUCCEEDED','PARTIAL','FAILED','CANCELLED')
        ${o.orgId ? 'AND t.org_id = ?' : ''} LIMIT ?`,
  ).bind(...(o.orgId ? [o.orgId] : []), o.limit ?? 100).all<TaskRow & { run_status: string }>()).results;
  let n = 0;
  for (const t of rows) {
    const f = await db.prepare('SELECT id, status, engine_id, verification_status, last_scan_run_id, updated_at FROM findings WHERE id = ? AND org_id = ?')
      .bind(t.recheck_finding_id, t.org_id).first<{ id: string; status: string; engine_id: string | null; verification_status: string; last_scan_run_id: string | null; updated_at: string }>();
    const job = await db.prepare('SELECT status FROM scan_jobs WHERE run_id = ? AND org_id = ? AND engine_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(t.recheck_run_id, t.org_id, t.recheck_engine_id).first<{ status: string }>();
    let result: 'FIXED' | 'STILL_PRESENT' | 'INCONCLUSIVE' | 'FAILED';
    if (job?.status !== 'SUCCEEDED' || !f) result = 'FAILED';
    else if (f.engine_id === INTEL_ENGINE) result = CLOSED_FINDING.includes(f.status) && f.updated_at >= (t.recheck_requested_at ?? '') ? 'FIXED' : 'STILL_PRESENT';
    else if (f.last_scan_run_id === t.recheck_run_id && f.verification_status === 'VERIFIED_FIXED') result = 'FIXED';
    else if (f.last_scan_run_id === t.recheck_run_id && f.verification_status === 'STILL_PRESENT') result = 'STILL_PRESENT';
    else result = 'INCONCLUSIVE';
    const linked = (await db.prepare(`SELECT f.status FROM remediation_task_findings x JOIN findings f ON f.id = x.finding_id AND f.org_id = x.org_id WHERE x.task_id = ? AND x.org_id = ?`)
      .bind(t.id, t.org_id).all<{ status: string }>()).results;
    const allClosed = linked.length > 0 && linked.every((x) => CLOSED_FINDING.includes(x.status));
    const next = result === 'FIXED' && allClosed ? 'DONE' : 'IN_PROGRESS';
    const ts = now();
    const claim = await db.prepare(
      `UPDATE remediation_tasks SET recheck_result = ?, recheck_finished_at = ?, status = CASE WHEN status = 'RECHECK_PENDING' THEN ? ELSE status END,
         closed_at = CASE WHEN status = 'RECHECK_PENDING' AND ? = 'DONE' THEN ? ELSE closed_at END, updated_at = ?
        WHERE id = ? AND org_id = ? AND recheck_result IS NULL AND recheck_run_id = ?`,
    ).bind(result, ts, next, next, ts, ts, t.id, t.org_id, t.recheck_run_id).run();
    if (!claim.meta.changes) continue; // settled concurrently
    n++;
    await db.batch([
      db.prepare(`UPDATE findings SET verification_status = 'NONE' WHERE id = ? AND org_id = ? AND verification_status = 'PENDING_RESCAN'`).bind(t.recheck_finding_id, t.org_id),
      db.prepare(`INSERT INTO remediation_task_notes (id, task_id, org_id, author, body, at) VALUES (?,?,?, 'system', ?, ?)`)
        .bind(newId('tno'), t.id, t.org_id, `Kết quả kiểm tra lại / Re-check result: ${result} (run ${t.recheck_run_id})`, ts),
      auditStmt(db, { orgId: t.org_id, actor: 'system', actorLabel: 'recheck', action: taskAudit('task.recheck_result'), objectType: 'remediation_task', objectId: t.id,
        meta: { run_id: t.recheck_run_id, result, finding_id: t.recheck_finding_id } }),
      emitEventStmt(db, { orgId: t.org_id, kind: 'recheck.completed', severity: result === 'STILL_PRESENT' ? 'MEDIUM' : 'INFO',
        title: `Kết quả kiểm tra lại (${result}): ${t.title}`, objectType: 'remediation_task', objectId: t.id, assetId: t.asset_id,
        data: { run_id: t.recheck_run_id, result, title_en: `Re-check result (${result}): ${t.title}` }, dedupeKey: `recheck:${t.recheck_run_id}` }),
    ]);
  }
  return n;
}

/* ---------------- views ---------------- */
export async function taskDetail(db: D1Database, org: OrgContext, id: string) {
  await settleRechecks(db, { orgId: org.orgId, limit: 5 });
  const t = await loadTask(db, org, id);
  const [findings, notes, users] = await db.batch([
    db.prepare(`SELECT f.id, f.title, f.severity, f.status, f.engine_id, f.verification_status, f.due_at, f.cve, f.kev, f.asset_id, a.name AS asset_name
                  FROM remediation_task_findings x JOIN findings f ON f.id = x.finding_id AND f.org_id = x.org_id LEFT JOIN assets a ON a.id = f.asset_id
                 WHERE x.task_id = ? AND x.org_id = ? ORDER BY f.severity`).bind(t.id, org.orgId),
    db.prepare('SELECT id, author, body, at FROM remediation_task_notes WHERE task_id = ? AND org_id = ? ORDER BY at, id').bind(t.id, org.orgId),
    db.prepare(`SELECT u.id, u.name FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = ? WHERE u.id IN (?, ?)`)
      .bind(org.orgId, t.assignee_user_id ?? '', (t.created_by ?? '').replace(/^user:/, '')),
  ]);
  const names = new Map((users.results as { id: string; name: string }[]).map((u) => [u.id, u.name]));
  return {
    ...taskView(t, names),
    findings: (findings.results as Record<string, unknown>[]).map((f) => ({ ...f, kev: !!f.kev, open: (OPEN_STATUSES as string[]).includes(String(f.status)) })),
    notes: notes.results,
  };
}

export function taskView(t: TaskRow & { assignee_name?: string | null; asset_name?: string | null; finding_count?: number }, names?: Map<string, string>) {
  const creator = t.created_by.replace(/^user:/, '');
  return {
    id: t.id, project_id: t.project_id, asset_id: t.asset_id, asset_name: t.asset_name ?? null, kind: t.kind, title: t.title, status: t.status,
    assignee: t.assignee_user_id ? { id: t.assignee_user_id, name: t.assignee_name ?? names?.get(t.assignee_user_id) ?? null } : null,
    created_by: { id: creator, name: names?.get(creator) ?? null }, due_at: t.due_at,
    overdue: !!t.due_at && t.due_at < now() && t.status !== 'DONE' && t.status !== 'CANCELLED',
    recheck: t.recheck_run_id ? { run_id: t.recheck_run_id, finding_id: t.recheck_finding_id, engine_id: t.recheck_engine_id, requested_at: t.recheck_requested_at,
      result: t.recheck_result, finished_at: t.recheck_finished_at } : null,
    finding_count: t.finding_count ?? undefined, created_at: t.created_at, updated_at: t.updated_at, closed_at: t.closed_at,
  };
}
