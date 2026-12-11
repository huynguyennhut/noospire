// OWNER: assets agent (round 3). Ownership proofs (mounted at /api/orgs/:orgId/ownership).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Ctx } from '../lib/types';
import { HttpError, conflict, notFound, parseWith, readJsonBody } from '../lib/errors';
import { projectFilter, requirePerm } from '../lib/rbac';
import { auditStmt } from '../lib/audit';
import { addDays, addHours, id, now, randomToken } from '../lib/util';
import { assertPublicHostname, UnsafeTargetError } from '../lib/net';
import {
  CHECKS_PER_HOUR, OWNERSHIP_METHODS, RECHECK_DAYS, assetHostname, challengeFor, instructionsFor, methodsFor,
  recomputeOrgStmts, runCheck, runStmts, type OwnershipMethod,
} from '../lib/ownership';

const r = new Hono<AppEnv>();
const who = (c: Ctx) => ({ actor: `user:${c.get('user').id}`, actorLabel: c.get('user').name });

interface Row {
  id: string; asset_id: string; hostname: string; method: OwnershipMethod; token: string; status: string; attempts: number;
  last_checked_at: string | null; last_error: string | null; verified_at: string | null; recheck_due_at: string | null;
  created_by: string | null; created_at: string; asset_type: string; asset_name: string; project_id: string;
  attestation_ref: string | null; expires_at: string | null;
}

const COLS = `v.id, v.asset_id, v.hostname, v.method, v.token, v.status, v.attempts, v.last_checked_at, v.last_error, v.verified_at,
  v.recheck_due_at, v.created_by, v.created_at, v.attestation_ref, v.expires_at, a.type AS asset_type, a.name AS asset_name, a.project_id`;

function shape(v: Row) {
  const { asset_type, asset_name, project_id, ...rest } = v;
  if (v.method === 'ADMIN_ATTESTATION') {
    const { token: _t, ...pub } = rest;
    return {
      ...pub, asset: { id: v.asset_id, type: asset_type, name: asset_name, project_id }, record: null,
      instructions: {
        vi: `Quyền đánh giá ${v.hostname} được quản trị nền tảng xác nhận theo ủy quyền bằng văn bản (${v.attestation_ref ?? '—'}). Đây không phải bằng chứng kỹ thuật; hiệu lực đến ${v.expires_at ?? '—'}.`,
        en: `Assessment of ${v.hostname} is attested by the platform administrator from a written authorization (${v.attestation_ref ?? '—'}). This is not a technical proof; valid until ${v.expires_at ?? '—'}.`,
      },
      covers: asset_type === 'DOMAIN' ? 'DOMAIN_AND_SUBDOMAINS' : 'EXACT_HOST',
    };
  }
  return {
    ...rest,
    asset: { id: v.asset_id, type: asset_type, name: asset_name, project_id },
    ...challengeFor(v.method, v.hostname, v.token),
    instructions: instructionsFor(v.method, v.hostname, v.token, asset_type === 'DOMAIN'),
    covers: asset_type === 'DOMAIN' && v.method === 'DNS_TXT' ? 'DOMAIN_AND_SUBDOMAINS' : 'EXACT_HOST',
  };
}

async function loadAsset(c: Ctx, assetId: string) {
  const org = c.get('org');
  const pf = projectFilter(org, 'project_id');
  const a = await c.env.DB.prepare(`SELECT id, type, identifier, project_id, archived_at FROM assets WHERE id = ? AND org_id = ? AND ${pf.sql}`)
    .bind(assetId, org.orgId, ...pf.binds).first<{ id: string; type: string; identifier: string; project_id: string; archived_at: string | null }>();
  if (!a) throw notFound();
  return a;
}

async function loadRow(c: Ctx, vid: string): Promise<Row> {
  const org = c.get('org');
  const pf = projectFilter(org, 'a.project_id');
  const v = await c.env.DB.prepare(`SELECT ${COLS} FROM ownership_verifications v JOIN assets a ON a.id = v.asset_id AND a.org_id = v.org_id
                                     WHERE v.id = ? AND v.org_id = ? AND ${pf.sql}`).bind(vid, org.orgId, ...pf.binds).first<Row>();
  if (!v) throw notFound();
  return v;
}

r.get('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const pf = projectFilter(org, 'a.project_id');
  const where = ['v.org_id = ?', pf.sql];
  const binds: string[] = [org.orgId, ...pf.binds];
  const assetId = c.req.query('asset_id');
  if (assetId) { where.push('v.asset_id = ?'); binds.push(assetId.slice(0, 64)); }
  const status = c.req.query('status');
  if (status) { where.push('v.status = ?'); binds.push(status.slice(0, 20)); }
  const { results } = await c.env.DB.prepare(`SELECT ${COLS} FROM ownership_verifications v JOIN assets a ON a.id = v.asset_id AND a.org_id = v.org_id
                                               WHERE ${where.join(' AND ')} ORDER BY v.created_at DESC LIMIT 100`).bind(...binds).all<Row>();
  return c.json({ items: results.map(shape) });
});

const Create = z.object({ asset_id: z.string().min(1).max(64), method: z.enum(OWNERSHIP_METHODS as [OwnershipMethod, ...OwnershipMethod[]]) }).strict();

r.post('/', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'ownership.manage');
  const body = parseWith(Create, await readJsonBody(c.req));
  const a = await loadAsset(c, body.asset_id);
  if (a.archived_at) throw conflict('Asset is archived');
  const allowed = methodsFor(a.type);
  if (!allowed.length) throw new HttpError(422, 'unsupported_asset_type', `Ownership cannot be proven for ${a.type} assets`);
  if (!allowed.includes(body.method)) throw new HttpError(422, 'method_not_allowed', `${a.type} assets accept only ${allowed.join(', ')}`);
  const raw = assetHostname(a.type, a.identifier);
  let hostname: string;
  try {
    if (!raw) throw new UnsafeTargetError('bad_hostname', 'no host');
    hostname = assertPublicHostname(raw);
  } catch (e) {
    throw new HttpError(422, 'unverifiable_host', 'The asset identifier is not a public hostname', [{ path: ['asset_id'], message: e instanceof UnsafeTargetError ? e.code : 'bad_hostname' }]);
  }
  const db = c.env.DB;
  // Re-use an open challenge for the same asset+method so the token does not change under the user.
  const existing = await db.prepare(`SELECT id FROM ownership_verifications WHERE org_id = ? AND asset_id = ? AND method = ? AND hostname = ?
                                       AND status IN ('PENDING','FAILED','VERIFIED') ORDER BY created_at DESC LIMIT 1`)
    .bind(org.orgId, a.id, body.method, hostname).first<{ id: string }>();
  if (existing) return c.json(shape(await loadRow(c, existing.id)), 200);
  const vid = id('own');
  const t = now();
  await db.batch([
    db.prepare(`INSERT INTO ownership_verifications (id, org_id, asset_id, hostname, method, token, status, created_by, created_at)
                VALUES (?,?,?,?,?,?, 'PENDING', ?, ?)`).bind(vid, org.orgId, a.id, hostname, body.method, randomToken(32), c.get('user').id, t),
    auditStmt(db, { orgId: org.orgId, ...who(c), action: 'ownership.create', objectType: 'ownership', objectId: vid, meta: { asset_id: a.id, hostname, method: body.method } }),
  ]);
  await runStmts(db, (await recomputeOrgStmts(db, org.orgId)).stmts);
  return c.json(shape(await loadRow(c, vid)), 201);
});

r.post('/:id/check', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'ownership.manage');
  const v = await loadRow(c, c.req.param('id'));
  if (v.status === 'REVOKED' || v.status === 'EXPIRED') throw conflict('This verification is no longer active; start a new one');
  if (v.method === 'ADMIN_ATTESTATION') throw new HttpError(409, 'attestation_not_checkable', 'This authorization was recorded by the platform administrator and has nothing to check');
  const db = c.env.DB;
  const since = addHours(now(), -1);
  const used = await db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'ownership.check' AND object_id = ? AND at > ?`)
    .bind(org.orgId, v.id, since).first<{ n: number }>();
  if ((used?.n ?? 0) >= CHECKS_PER_HOUR) {
    throw new HttpError(429, 'rate_limited', `At most ${CHECKS_PER_HOUR} checks per hour for one verification`);
  }
  const res = await runCheck(v.method, v.hostname, v.token);
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  if (res.ok) {
    stmts.push(db.prepare(`UPDATE ownership_verifications SET status = 'VERIFIED', attempts = attempts + 1, last_checked_at = ?, last_error = NULL,
                             verified_at = COALESCE(verified_at, ?), recheck_due_at = ? WHERE id = ? AND org_id = ?`)
      .bind(t, t, addDays(t, RECHECK_DAYS), v.id, org.orgId));
  } else {
    stmts.push(db.prepare(`UPDATE ownership_verifications SET status = 'FAILED', attempts = attempts + 1, last_checked_at = ?, last_error = ?,
                             recheck_due_at = NULL WHERE id = ? AND org_id = ?`).bind(t, res.reason ?? 'failed', v.id, org.orgId));
  }
  stmts.push(auditStmt(db, { orgId: org.orgId, ...who(c), action: 'ownership.check', objectType: 'ownership', objectId: v.id,
    meta: { hostname: v.hostname, method: v.method, ok: res.ok, reason: res.reason ?? null, previous: v.status } }));
  if (res.ok && v.status !== 'VERIFIED') {
    stmts.push(auditStmt(db, { orgId: org.orgId, ...who(c), action: 'ownership.verified', objectType: 'asset', objectId: v.asset_id, meta: { ownership_id: v.id, hostname: v.hostname, method: v.method } }));
  }
  await db.batch(stmts);
  const { stmts: upd, changed } = await recomputeOrgStmts(db, org.orgId);
  await runStmts(db, upd);
  return c.json({ ok: res.ok, reason: res.reason ?? null, detail: res.detail ?? null, verification: shape(await loadRow(c, v.id)), assets_changed: changed.length });
});

r.delete('/:id', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'ownership.manage');
  const v = await loadRow(c, c.req.param('id'));
  const db = c.env.DB;
  if (v.status !== 'REVOKED') {
    await db.batch([
      db.prepare(`UPDATE ownership_verifications SET status = 'REVOKED', recheck_due_at = NULL WHERE id = ? AND org_id = ?`).bind(v.id, org.orgId),
      auditStmt(db, { orgId: org.orgId, ...who(c), action: 'ownership.revoke', objectType: 'ownership', objectId: v.id, meta: { hostname: v.hostname, method: v.method, previous: v.status } }),
    ]);
  }
  const { stmts, changed } = await recomputeOrgStmts(db, org.orgId);
  await runStmts(db, stmts);
  return c.json({ verification: shape(await loadRow(c, v.id)), assets_changed: changed.length });
});

/* ---------------- 0017: manual verification requests ----------------
   For hosts where DNS/HTTP proofs are impractical: the tenant asks NoosPire staff to verify ownership by
   other means (contract, meeting, domain registrar letter). A SUPERADMIN reviews it in the admin plane and,
   on approval, records an ADMIN_ATTESTATION (time-limited, labelled as attested in reports). Pending
   requests never grant scan capability by themselves. One pending request per asset. */
const ManualBody = z.object({
  asset_id: z.string().min(1).max(64),
  reference: z.string().trim().min(3).max(300).default('Yêu cầu xác minh qua NoosPire'),
  note: z.string().trim().max(1000).optional(),
  contact: z.string().trim().max(200).optional(),
}).strict();
const MANUAL_PER_DAY = 20;

r.get('/manual-requests', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'asset.read');
  const { results } = await c.env.DB.prepare(
    `SELECT q.id, q.asset_id, q.hostname, q.reference, q.note, q.contact, q.status, q.decision_note, q.decided_at, q.verification_id, q.created_at,
            u.name AS requested_by_name, a.name AS asset_name
       FROM ownership_requests q LEFT JOIN users u ON u.id = q.requested_by LEFT JOIN assets a ON a.id = q.asset_id
      WHERE q.org_id = ? ORDER BY q.created_at DESC LIMIT 100`).bind(org.orgId).all();
  return c.json({ items: results });
});

r.post('/manual-requests', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'ownership.manage');
  const user = c.get('user');
  const b = parseWith(ManualBody, await readJsonBody(c.req, 4 * 1024));
  const db = c.env.DB;
  const a = await db.prepare(`SELECT id, type, identifier, name, archived_at, verification_status FROM assets WHERE id = ? AND org_id = ?`)
    .bind(b.asset_id, org.orgId).first<{ id: string; type: string; identifier: string; name: string; archived_at: string | null; verification_status: string }>();
  if (!a || a.archived_at) throw notFound();
  if (!['DOMAIN', 'SUBDOMAIN', 'WEB', 'API'].includes(a.type)) throw new HttpError(422, 'unsupported_asset_type', 'Manual verification covers DOMAIN, SUBDOMAIN, WEB or API assets');
  let host: string;
  try { host = assertPublicHostname(assetHostname(a.type, a.identifier) ?? ''); }
  catch { throw new HttpError(422, 'unverifiable_host', 'The asset identifier is not a public hostname'); }
  const day = (await db.prepare(`SELECT COUNT(*) AS n FROM ownership_requests WHERE org_id = ? AND created_at > ?`)
    .bind(org.orgId, new Date(Date.now() - 86400_000).toISOString()).first<{ n: number }>())?.n ?? 0;
  if (day >= MANUAL_PER_DAY) throw new HttpError(429, 'rate_limited', 'Too many manual verification requests today');
  const rid = id('ovr');
  const t = now();
  try {
    await db.batch([
      db.prepare(`INSERT INTO ownership_requests (id, org_id, asset_id, hostname, requested_by, contact, reference, note, status, created_at)
                  VALUES (?,?,?,?,?,?,?,?, 'PENDING', ?)`).bind(rid, org.orgId, a.id, host, user.id, b.contact ?? null, b.reference, b.note ?? null, t),
      auditStmt(db, { orgId: org.orgId, ...who(c), action: 'ownership.manual_request', objectType: 'asset', objectId: a.id,
        meta: { request_id: rid, hostname: host, reference: b.reference } }),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new HttpError(409, 'request_pending', 'A manual verification request for this asset is already pending');
    throw e;
  }
  const orgName = (await db.prepare('SELECT name FROM organizations WHERE id = ?').bind(org.orgId).first<{ name: string }>())?.name ?? org.orgId;
  const link = `${(c.env.ADMIN_URL ?? '').replace(/\/+$/, '')}/requests`;
  const { notifySuperadmins } = await import('../lib/platform-notify');
  const { esc } = await import('../lib/telegram/render');
  const sent = await notifySuperadmins(c.env, {
    html: (l) => l === 'en'
      ? `🛂 <b>Manual verification request</b>\n${esc(orgName)} asks to verify <code>${esc(host)}</code>.\nBy: ${esc(user.name)}\nReference: ${esc(b.reference)}${b.note ? `\nNote: ${esc(b.note)}` : ''}\n\nReview in the admin plane → Requests.`
      : `🛂 <b>Yêu cầu xác minh thủ công</b>\n${esc(orgName)} yêu cầu xác minh <code>${esc(host)}</code>.\nNgười gửi: ${esc(user.name)}\nTham chiếu: ${esc(b.reference)}${b.note ? `\nGhi chú: ${esc(b.note)}` : ''}\n\nDuyệt tại trang Admin → Yêu cầu.`,
    mail: { template: 'ownership_request', vars: { org: orgName, host, by: `${user.name} <${user.email}>`, reference: b.reference, note: b.note ?? '—', link } },
  }).catch(() => ({ telegram: 0, mail: 0 }));
  return c.json({ request: { id: rid, asset_id: a.id, hostname: host, status: 'PENDING', created_at: t }, notified: sent }, 201);
});

r.post('/manual-requests/:rid/cancel', async (c) => {
  const org = c.get('org');
  requirePerm(org, 'ownership.manage');
  const db = c.env.DB;
  const rid = c.req.param('rid');
  const res = await db.prepare(`UPDATE ownership_requests SET status = 'CANCELLED', decided_at = ?, decided_by = ? WHERE id = ? AND org_id = ? AND status = 'PENDING'`)
    .bind(now(), `user:${c.get('user').id}`, rid, org.orgId).run();
  if (!res.meta.changes) throw notFound();
  await auditStmt(db, { orgId: org.orgId, ...who(c), action: 'ownership.manual_cancel', objectType: 'ownership_request', objectId: rid }).run();
  return c.json({ id: rid, status: 'CANCELLED' });
});

export default r;
