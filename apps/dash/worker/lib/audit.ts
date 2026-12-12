// Append-only audit log. Never pass tokens, JWTs, raw bodies or personal data in meta:
// meta is deep-redacted anyway as a second line of defence.
import { id, now } from './util';
import { redactValue } from './redact';

export type AuditAction =
  | 'telegram.report' | 'telegram.report_queued'
  | 'auth.login' | 'auth.login_failed' | 'auth.logout'
  | 'org.create' | 'org.update' | 'org.retention_set' | 'org.steward_set'
  | 'member.invite' | 'member.join' | 'member.role_change' | 'member.remove'
  | 'project.create' | 'project.update'
  | 'asset.create' | 'asset.update' | 'asset.import_csv' | 'asset.archive'
  | 'source.create' | 'source.update' | 'token.create' | 'token.rotate' | 'token.revoke'
  | 'import.create' | 'import.failed'
  | 'finding.create' | 'finding.status' | 'finding.assign' | 'finding.due'
  | 'exception.create' | 'exception.update' | 'exception.revoke' | 'exception.expire'
  | 'report.export' | 'report.download'
  | 'retention.purge'
  // Additive (core agent):
  | 'asset_group.create' | 'finding.comment' | 'member.invite_revoke'
  // Additive (tenant agent, round 2): self-serve signup + its per-IP rate limit rows.
  | 'auth.signup' | 'auth.signup_attempt'
  // Additive (identity, round 3): verification, password reset/change, OAuth.
  | 'auth.email_verified' | 'auth.verify_resend' | 'auth.password_forgot' | 'auth.password_reset'
  | 'auth.password_change' | 'auth.password_change_failed' | 'auth.oauth_login' | 'auth.oauth_link' | 'auth.oauth_failed'
  // Additive (assets, round 3): ownership proofs, discovery, scope decisions, OpenAPI import, onboarding.
  | 'ownership.create' | 'ownership.check' | 'ownership.verified' | 'ownership.revoke' | 'ownership.recheck' | 'ownership.lapsed' | 'ownership.manual_request' | 'ownership.manual_cancel' | 'ownership.manual_rejected' | 'bot.admin_message' | 'bot.key_revoked'
  | 'discovery.run' | 'scope.decide' | 'asset.openapi_import' | 'asset.onboard'
  // Additive (AI, S6): every model call and BYO key change.
  | 'ai.explain' | 'ai.ask' | 'ai.key_set' | 'ai.settings_set'
  // Additive (unified sign-in + bot access, 0014):
  | 'auth.sso_issue' | 'auth.sso_login' | 'bot.activate' | 'bot.activate_failed' | 'bot.key_issued'
  // Additive (automation, 0015):
  | 'scan.batch' | 'scan.batch_cancel' | 'automation.update'
  // Additive (pentest checklist, 0027):
  | 'pentest.round_create' | 'pentest.round_update' | 'pentest.result';

export interface AuditEntry {
  orgId: string | null;
  actor: string;            // 'user:<id>' | 'token:<prefix>' | 'system'
  actorLabel?: string | null;
  action: AuditAction;
  objectType?: string;
  objectId?: string;
  meta?: Record<string, unknown>;
}

export function auditStmt(db: D1Database, e: AuditEntry): D1PreparedStatement {
  return db.prepare(
    'INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).bind(id('aud'), e.orgId, e.actor, e.actorLabel ?? null, e.action, e.objectType ?? null, e.objectId ?? null,
    JSON.stringify(redactValue(e.meta ?? {})), now());
}

export async function audit(db: D1Database, e: AuditEntry): Promise<void> {
  await auditStmt(db, e).run();
}
