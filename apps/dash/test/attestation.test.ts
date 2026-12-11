// Platform-admin ownership attestation (written/meeting authorization). LOCAL SYNTHETIC TEST — not Empire evidence.
import { beforeAll, describe, expect, it } from 'vitest';
import { seedOrg, type Session } from './helpers';
import { adminApi, adminLogin, createPlatformAdmin, platformAuditRows } from './helpers-admin';
import { E, assetRow, expectErr, okr, seedAsset, tapi, tlogin } from './helpers-platform';
import { recheckOwnership } from '../worker/lib/ownership';

let sa: Session; let sp: Session;
beforeAll(async () => {
  sa = await adminLogin((await createPlatformAdmin('SUPERADMIN', 'atsuper')).email);
  sp = await adminLogin((await createPlatformAdmin('SUPPORT', 'atsupport')).email);
});
const body = (asset_id: string, o: Record<string, unknown> = {}) => ({ asset_id, reference: 'Biên bản họp 2026-12-08', reason: 'Chủ hệ thống ủy quyền đánh giá', ...o });

describe('Ownership attestation', () => {
  it('attest1: SUPERADMIN attests a DOMAIN → domain VERIFIED, subdomain web INHERITED; audited twice; tenants cannot check or create it', async () => {
    const fx = await seedOrg('attest');
    const d = await seedAsset(fx, 'attest-example.edu.vn');
    const w = await seedAsset(fx, 'https://id.attest-example.edu.vn', { type: 'WEB' });
    const other = await seedAsset(fx, 'https://other-example.com', { type: 'WEB' });
    const path = `/api/admin/orgs/${fx.orgId}/ownership-attestations`;
    expectErr(await adminApi(sp, 'POST', path, body(d)), 403);
    expectErr(await adminApi(sa, 'POST', path, body(d, { reference: '' })), 422);
    expectErr(await adminApi(sa, 'POST', path, body(d, { valid_days: 400 })), 422);
    const res = okr(await adminApi(sa, 'POST', path, body(d)), 201);
    expect(res.covers).toBe('DOMAIN_AND_SUBDOMAINS');
    expect((await assetRow(d))?.verification_status).toBe('VERIFIED');
    expect((await assetRow(w))?.verification_status).toBe('INHERITED');
    expect((await assetRow(other))?.verification_status).toBe('UNVERIFIED');
    expect((await platformAuditRows('org.ownership_attest')).some((r: any) => r.object_id === fx.orgId)).toBe(true);
    const ta = await E.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'ownership.verified' AND meta LIKE '%ADMIN_ATTESTATION%'`).bind(fx.orgId).first<{ n: number }>();
    expect(ta?.n).toBe(1);
    const s = await tlogin(fx.users.owner.email);
    const list = okr(await tapi(s, 'GET', `/api/orgs/${fx.orgId}/ownership`), 200);
    const row = list.items.find((x: any) => x.id === res.id);
    expect(row.method).toBe('ADMIN_ATTESTATION');
    expect(row.token).toBeUndefined();
    expectErr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/ownership/${res.id}/check`), 409, 'attestation_not_checkable');
    expectErr(await tapi(s, 'POST', `/api/orgs/${fx.orgId}/ownership`, { asset_id: d, method: 'ADMIN_ATTESTATION' }), 422);
    // revoke → back to UNVERIFIED
    okr(await adminApi(sa, 'POST', `${path}/${res.id}/revoke`, {}), 200);
    expect((await assetRow(d))?.verification_status).toBe('UNVERIFIED');
    expect((await assetRow(w))?.verification_status).toBe('UNVERIFIED');
  });

  it('attest2: an expired attestation lapses on the cron re-check; inactive orgs are refused', async () => {
    const fx = await seedOrg('attestexp');
    const d = await seedAsset(fx, 'attest-exp.edu.vn');
    const res = okr(await adminApi(sa, 'POST', `/api/admin/orgs/${fx.orgId}/ownership-attestations`, body(d, { valid_days: 1 })), 201);
    await E.DB.prepare(`UPDATE ownership_verifications SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).bind(res.id).run();
    await recheckOwnership(E);
    expect((await assetRow(d))?.verification_status).not.toBe('VERIFIED');
    const v = await E.DB.prepare('SELECT status FROM ownership_verifications WHERE id = ?').bind(res.id).first<{ status: string }>();
    expect(v?.status).toBe('EXPIRED');
    await E.DB.prepare(`UPDATE organizations SET status = 'SUSPENDED' WHERE id = ?`).bind(fx.orgId).run();
    expectErr(await adminApi(sa, 'POST', `/api/admin/orgs/${fx.orgId}/ownership-attestations`, body(d)), 409, 'org_not_active');
  });
});
