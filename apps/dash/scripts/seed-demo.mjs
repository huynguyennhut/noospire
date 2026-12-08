// Noospire Dash — DEMO seed (synthetic data only, never production).
//
// Prints idempotent SQL to stdout: DELETE every row belonging to the demo orgs
// (is_demo = 1, fixed ids below) and their *.test demo users, then INSERT fresh data.
// Orgs: Empire + Minh An (ACTIVE, full data), Phương Nam (PENDING signup with profile) and
// Hoài An (SUSPENDED). Platform operators (admin plane, no tenant membership):
// admin@noospire-demo.test (SUPERADMIN) and support@noospire-demo.test (SUPPORT).
// Usage (local demo D1 only):
//   npm run db:seed:demo
//   # = node scripts/seed-demo.mjs > .wrangler/seed-demo.sql
//   #   && wrangler d1 execute DB --local --env demo --file .wrangler/seed-demo.sql
//
// Safety: refuses to run when the target env is not "demo" (flag `--env <name>` or
// env var NOOSPIRE_ENV / CLOUDFLARE_ENV / WRANGLER_ENV). The shared demo password is
// printed to stderr only (override with DEMO_PASSWORD). No network access.
//
// The module also exports buildSeed() so the test suite can apply and verify it.
//
// Round 3 (qa3): each ACTIVE demo org gets a DOMAIN asset (its *.test demo domain) marked VERIFIED via a
// seeded ownership_verifications row (DNS_TXT, SYNTHETIC — the live verifier refuses .test names, so no
// real check ever ran), its web/API assets INHERITED, a few CT-discovered subdomains PENDING_APPROVAL,
// and Empire has one completed QUICK scan run (jobs, engine findings, evidence). Platform admins are
// seeded WITHOUT TOTP: the first admin sign-in walks through the demo MFA enrolment.

import { webcrypto } from 'node:crypto';

const subtle = (globalThis.crypto ?? webcrypto).subtle;
const getRandomValues = (u) => (globalThis.crypto ?? webcrypto).getRandomValues(u);

export const DEMO_PASSWORD_DEFAULT = 'NoospireDemo!2026';
export const DEMO_ORG_IDS = ['org_demo_empire', 'org_demo_minhan', 'org_demo_pending', 'org_demo_suspended'];
export const DEMO_EMAIL_DOMAINS = ['empire-demo.test', 'minhan-demo.test', 'phuongnam-demo.test', 'hoaian-demo.test', 'noospire-demo.test'];
/** Demo-only platform operators (admin plane). Never created outside the local demo env. */
export const DEMO_PLATFORM_ADMINS = [
  { id: 'usr_demo_noospire_admin', email: 'admin@noospire-demo.test', name: 'Quản trị nền tảng (demo)', role: 'SUPERADMIN' },
  { id: 'usr_demo_noospire_support', email: 'support@noospire-demo.test', name: 'Hỗ trợ nền tảng (demo)', role: 'SUPPORT' },
];

/* ---------- PBKDF2 exactly like worker/lib/auth.ts hashPassword ---------- */
const PBKDF2_ITER = 100_000;
const b64 = (u) => Buffer.from(u).toString('base64');

export async function hashPassword(password) {
  const salt = getRandomValues(new Uint8Array(16));
  const key = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, key, 256);
  return `pbkdf2$sha256$${PBKDF2_ITER}$${b64(salt)}$${b64(new Uint8Array(bits))}`;
}

async function sha256Hex(s) {
  const d = await subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- SQL helpers ---------- */
const q = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object') v = JSON.stringify(v);
  return `'${String(v).replace(/'/g, "''")}'`;
};
const insert = (table, row) =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(q).join(', ')})`;

/**
 * Builds the demo seed. Returns { statements: string[], sql: string, users: [{email, role, org}] }.
 * `nowIso` makes relative timestamps deterministic in tests.
 */
export async function buildSeed({ password = DEMO_PASSWORD_DEFAULT, nowIso = new Date().toISOString() } = {}) {
  const NOW = new Date(nowIso).getTime();
  const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
  const ahead = (h) => new Date(NOW + h * 3600_000).toISOString();
  const D = 24;

  const st = [];
  const orgList = DEMO_ORG_IDS.map(q).join(', ');
  const emailCond = DEMO_EMAIL_DOMAINS.map((d) => `email LIKE ${q('%@' + d)}`).join(' OR ');
  const demoUsers = `SELECT id FROM users WHERE ${emailCond}`;

  // ---- DELETE (children first; only demo orgs + demo users) ----
  st.push(`DELETE FROM platform_audit WHERE org_id IN (${orgList}) OR admin_user_id IN (${demoUsers})`);
  st.push(`DELETE FROM admin_sessions WHERE user_id IN (${demoUsers})`);
  st.push(`DELETE FROM platform_admins WHERE user_id IN (${demoUsers})`);
  // A demo operator may have reviewed a non-demo org in the local demo env; detach, never delete it.
  st.push(`UPDATE organizations SET reviewed_by = NULL WHERE reviewed_by IN (${demoUsers}) AND id NOT IN (${orgList})`);
  st.push(`DELETE FROM audit_log WHERE org_id IN (${orgList}) OR actor IN (SELECT 'user:' || id FROM users WHERE ${emailCond})`);
  for (const t of ['finding_events', 'exception_events', 'source_digests', 'reports', 'exceptions']) {
    st.push(`DELETE FROM ${t} WHERE org_id IN (${orgList})`);
  }
  // Round 3 tables (children before parents).
  st.push(`DELETE FROM finding_evidence WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM scan_jobs WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM scan_runs WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM ownership_verifications WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM api_endpoints WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM mail_outbox WHERE ${DEMO_EMAIL_DOMAINS.map((d) => `to_email LIKE ${q('%@' + d)}`).join(' OR ')}`);
  st.push(`DELETE FROM auth_tokens WHERE user_id IN (${demoUsers})`);
  st.push(`DELETE FROM webauthn_credentials WHERE user_id IN (${demoUsers})`);
  st.push(`DELETE FROM findings WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM imports WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM source_tokens WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM sources WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM assets WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM asset_groups WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM projects WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM invites WHERE org_id IN (${orgList})`);
  st.push(`DELETE FROM memberships WHERE org_id IN (${orgList}) OR user_id IN (${demoUsers})`);
  st.push(`DELETE FROM organizations WHERE id IN (${orgList}) AND is_demo = 1`);
  st.push(`DELETE FROM sessions WHERE user_id IN (${demoUsers})`);
  st.push(`DELETE FROM users WHERE ${emailCond}`);

  const users = [];
  const settings = {
    criticality_levels: [
      { key: 'LOW', label: 'Thấp', weight: 1 },
      { key: 'MEDIUM', label: 'Trung bình', weight: 2 },
      { key: 'HIGH', label: 'Cao', weight: 3 },
      { key: 'CRITICAL', label: 'Trọng yếu', weight: 4 },
    ],
    auditor_can_export: false,
    asset_groups_label: 'Nhóm tài sản',
    default_due_days: { CRITICAL: 7, HIGH: 14, MEDIUM: 30, LOW: 90, INFO: 180 },
  };

  async function addUser(orgId, domain, local, name, role, projectIds = null) {
    const uid = `usr_demo_${domain.split('-')[0]}_${local.replace(/[^a-z0-9]/g, '')}`;
    const email = `${local}@${domain}`;
    st.push(insert('users', { id: uid, email, name, password_hash: await hashPassword(password), locale: 'vi', created_at: ago(30 * D) }));
    st.push(insert('memberships', { org_id: orgId, user_id: uid, role, project_ids: projectIds, created_at: ago(30 * D) }));
    users.push({ email, role, org: orgId, project_ids: projectIds });
    return uid;
  }

  let evN = 0;
  const event = (orgId, findingId, kind, actor, at, extra = {}) =>
    st.push(insert('finding_events', { id: `fev_demo_${++evN}`, org_id: orgId, finding_id: findingId, actor, kind, at, ...extra }));
  let audN = 0;
  const auditRow = (orgId, actor, label, action, objectType, objectId, at, meta = {}) =>
    st.push(insert('audit_log', { id: `aud_demo_${++audN}`, org_id: orgId, actor, actor_label: label, action, object_type: objectType, object_id: objectId, meta, at }));

  async function finding(orgId, f) {
    const fp = await sha256Hex(`${f.rule_id ?? ''}|${(f.location ?? '').toLowerCase()}|${f.title}`);
    const row = {
      id: f.id, org_id: orgId, project_id: f.project_id, asset_id: f.asset_id, source_id: f.source_id, fingerprint: fp,
      title: f.title, rule_id: f.rule_id ?? null, location: f.location ?? null, severity: f.severity,
      cve: f.cve ?? null, cvss: f.cvss ?? null, kev: f.kev ? 1 : 0, intel_source: f.intel_source ?? null,
      intel_updated_at: f.intel_updated_at ?? null, evidence: f.evidence ?? null, recommendation: f.recommendation ?? null,
      status: f.status ?? 'NEW', assignee_user_id: f.assignee ?? null, due_at: f.due_at ?? null,
      needs_review: f.needs_review ? 1 : 0, review_reason: f.review_reason ?? null,
      first_seen_at: f.first_seen_at, last_seen_at: f.last_seen_at ?? f.first_seen_at, last_import_id: f.import_id ?? null,
      created_at: f.first_seen_at, updated_at: f.last_seen_at ?? f.first_seen_at,
    };
    st.push(insert('findings', row));
    event(orgId, f.id, 'CREATED', f.import_id ? `token:${f.token_prefix ?? 'demoempci'}` : f.creator ?? 'system', f.first_seen_at, { to_value: 'NEW', import_id: f.import_id ?? null });
  }

  /* ---------- Round 3: ownership + scope (SYNTHETIC proofs, demo-only) ---------- */
  // Marks `domainId` VERIFIED through a seeded DNS_TXT proof; `children` become INHERITED; `pending` are
  // CT-discovered SUBDOMAIN assets waiting for scope approval.
  function ownership(orgId, projectId, domainId, domain, createdBy, children, pending) {
    const vid = `own_demo_${orgId.replace(/^org_demo_/, '')}`;
    st.push(insert('assets', { id: domainId, org_id: orgId, project_id: projectId, group_id: null, name: `Tên miền ${domain}`, type: 'DOMAIN',
      identifier: domain, environment: 'production', owner: null, criticality: 'HIGH', exposure: 'INTERNET', tags: ['domain'],
      created_at: ago(10 * D), updated_at: ago(10 * D), verification_status: 'VERIFIED', verified_via: vid, scope_status: 'IN_SCOPE', discovered_by: 'manual' }));
    st.push(insert('ownership_verifications', { id: vid, org_id: orgId, asset_id: domainId, hostname: domain, method: 'DNS_TXT',
      token: `demo-synthetic-${orgId}`, status: 'VERIFIED', attempts: 1, last_checked_at: ago(D), last_error: null, verified_at: ago(10 * D),
      recheck_due_at: ahead(6 * D), created_by: createdBy, created_at: ago(10 * D) }));
    for (const c of children) st.push(`UPDATE assets SET verification_status = 'INHERITED', verified_via = ${q(vid)}, scope_status = 'IN_SCOPE' WHERE id = ${q(c)}`);
    pending.forEach((name, i) => st.push(insert('assets', {
      id: `ast_demo_${orgId.replace(/^org_demo_/, '')}_sub${i + 1}`, org_id: orgId, project_id: projectId, group_id: null, name, type: 'SUBDOMAIN',
      identifier: name, environment: 'production', owner: null, criticality: 'MEDIUM', exposure: 'UNKNOWN', tags: ['discovered'],
      created_at: ago(2 * D), updated_at: ago(2 * D), verification_status: 'INHERITED', verified_via: vid, scope_status: 'PENDING_APPROVAL',
      parent_asset_id: domainId, discovered_by: 'ct_discovery', discovered_at: ago(2 * D),
    })));
    auditRow(orgId, `user:${createdBy}`, null, 'ownership.verified', 'asset', domainId, ago(10 * D), { method: 'DNS_TXT', hostname: domain, synthetic: true });
    auditRow(orgId, `user:${createdBy}`, null, 'discovery.run', 'asset', domainId, ago(2 * D), { domain, created: pending.length, synthetic: true });
  }

  /* =================== Platform operators (admin plane only, no tenant membership) =================== */
  const PLATFORM_SUPER = DEMO_PLATFORM_ADMINS[0].id;
  for (const a of DEMO_PLATFORM_ADMINS) {
    st.push(insert('users', { id: a.id, email: a.email, name: a.name, password_hash: await hashPassword(password), locale: 'vi', created_at: ago(40 * D) }));
    st.push(insert('platform_admins', { user_id: a.id, role: a.role, created_at: ago(40 * D) }));
    users.push({ email: a.email, role: `PLATFORM_${a.role}`, org: null, project_ids: null });
  }
  let pauN = 0;
  const platformAuditRow = (action, orgId, at, meta = {}) =>
    st.push(insert('platform_audit', { id: `pau_demo_${++pauN}`, admin_user_id: PLATFORM_SUPER, admin_label: DEMO_PLATFORM_ADMINS[0].name, action, org_id: orgId, object_type: 'organization', object_id: orgId, meta, at }));
  platformAuditRow('org.approve', 'org_demo_empire', ago(30 * D), { note: 'Tổ chức demo' });
  platformAuditRow('org.approve', 'org_demo_minhan', ago(20 * D), { note: 'Tổ chức demo' });

  /* =================== Org A: education platform (Empire scenario) =================== */
  {
    const O = 'org_demo_empire';
    st.push(insert('organizations', {
      id: O, name: 'Học viện Empire (demo)', slug: 'hoc-vien-empire-demo', industry: 'education', retention_days: 365,
      data_steward_user_id: null, settings, is_demo: 1, created_at: ago(30 * D),
      status: 'ACTIVE', plan: 'STANDARD', limits: {}, profile: {}, reviewed_by: PLATFORM_SUPER, reviewed_at: ago(30 * D),
    }));
    const D_ = 'empire-demo.test';
    const owner = await addUser(O, D_, 'owner', 'Chủ sở hữu Empire (demo)', 'OWNER');
    const admin = await addUser(O, D_, 'admin', 'Quản trị Empire (demo)', 'ADMIN');
    const analyst = await addUser(O, D_, 'analyst', 'Chuyên viên phân tích (demo)', 'ANALYST');
    const engineer = await addUser(O, D_, 'engineer', 'Kỹ sư Empire (demo)', 'ENGINEER');
    await addUser(O, D_, 'auditor', 'Kiểm toán viên (demo)', 'AUDITOR');
    const P_LMS = 'prj_demo_emp_lms', P_PORTAL = 'prj_demo_emp_portal';
    const engLms = await addUser(O, D_, 'engineer.lms', 'Kỹ sư LMS (demo)', 'ENGINEER', [P_LMS]);
    st.push(`UPDATE organizations SET data_steward_user_id = ${q(admin)} WHERE id = ${q(O)}`);

    st.push(insert('projects', { id: P_LMS, org_id: O, name: 'LMS', key: 'lms', description: 'Hệ thống quản lý học tập (demo)', created_at: ago(30 * D) }));
    st.push(insert('projects', { id: P_PORTAL, org_id: O, name: 'Cổng thông tin', key: 'portal', description: 'Cổng học viên và trang công khai (demo)', created_at: ago(30 * D) }));
    st.push(insert('asset_groups', { id: 'agr_demo_emp_public', org_id: O, name: 'Dịch vụ công khai' }));

    const A = {
      web: 'ast_demo_emp_web', api: 'ast_demo_emp_api', mobile: 'ast_demo_emp_mobile', repo: 'ast_demo_emp_repo',
    };
    const asset = (id, project_id, name, type, identifier, criticality, exposure, tags, owner_, group_id = null) =>
      st.push(insert('assets', { id, org_id: O, project_id, group_id, name, type, identifier, environment: 'production', owner: owner_, criticality, exposure, tags, created_at: ago(30 * D), updated_at: ago(30 * D) }));
    asset(A.web, P_PORTAL, 'Cổng học viên (web)', 'WEB', 'https://portal.empire-demo.test', 'HIGH', 'INTERNET', ['public', 'hoc-lieu'], 'Nhóm Cổng thông tin', 'agr_demo_emp_public');
    asset(A.api, P_LMS, 'API LMS', 'API', 'https://api.lms.empire-demo.test', 'CRITICAL', 'INTERNET', ['lms'], 'Nhóm LMS', 'agr_demo_emp_public');
    asset(A.mobile, P_LMS, 'Ứng dụng di động Empire', 'MOBILE_APP', 'test.empiredemo.app', 'HIGH', 'INTERNET', ['mobile'], 'Nhóm Mobile');
    asset(A.repo, P_LMS, 'Mã nguồn LMS backend', 'REPOSITORY', 'git.empire-demo.test/lms/backend', 'HIGH', 'INTERNAL', ['repo'], 'Nhóm LMS');

    const S = {
      ci: 'src_demo_emp_ci', never: 'src_demo_emp_partner', error: 'src_demo_emp_dast', late: 'src_demo_emp_sca', manual: 'src_demo_emp_manual',
    };
    const source = (id, name, kind, project_id, expected, health, last_success_at, last_error_at = null, last_error = null) =>
      st.push(insert('sources', { id, org_id: O, project_id, name, kind, expected_interval_hours: expected, health, last_success_at, last_error_at, last_error, created_at: ago(30 * D) }));
    source(S.ci, 'CI – SARIF (pipeline LMS)', 'SARIF', P_LMS, 24, 'OK', ago(2));
    source(S.never, 'Máy quét đối tác (JSON) – chưa gửi dữ liệu', 'JSON', P_PORTAL, 24, 'NEVER', null);
    source(S.error, 'DAST hằng đêm (JSON)', 'JSON', P_PORTAL, 24, 'ERROR', ago(2 * D), ago(5), 'validation_failed: findings[3].severity: invalid enum value');
    source(S.late, 'SCA phụ thuộc (SARIF)', 'SARIF', P_LMS, 24, 'LATE', ago(3 * D));
    source(S.manual, 'Nhập thủ công', 'MANUAL', null, null, 'OK', ago(4 * D));

    const imp = (id, source_id, format, status, received_at, counts, asset_ids, error = null, actor = 'token:demoempci') =>
      st.push(insert('imports', {
        id, org_id: O, source_id, idempotency_key: `demo-${id}`, format, status, asset_ids,
        count_new: counts[0], count_updated: counts[1], count_unchanged: counts[2], count_skipped: counts[3],
        error, bytes: 4096, actor, received_at, finished_at: received_at,
      }));
    imp('imp_demo_emp_ci_1', S.ci, 'SARIF', 'SUCCEEDED', ago(2 * D + 2), [3, 0, 0, 0], [A.repo, A.web]);
    imp('imp_demo_emp_ci_2', S.ci, 'SARIF', 'SUCCEEDED', ago(2), [0, 1, 2, 0], [A.repo, A.web]);
    imp('imp_demo_emp_sca_1', S.late, 'SARIF', 'SUCCEEDED', ago(3 * D), [2, 0, 0, 0], [A.repo], null, 'token:demoempsca');
    imp('imp_demo_emp_dast_ok', S.error, 'JSON', 'SUCCEEDED', ago(2 * D), [1, 0, 0, 0], [A.web], null, 'token:demoempdst');
    imp('imp_demo_emp_dast_fail', S.error, 'JSON', 'FAILED', ago(5), [0, 0, 0, 0], [], 'validation_failed: findings[3].severity: invalid enum value', 'token:demoempdst');
    imp('imp_demo_emp_manual_1', S.manual, 'MANUAL', 'SUCCEEDED', ago(4 * D), [3, 0, 0, 0], [A.web, A.mobile], null, `user:${analyst}`);

    const F = [
      { id: 'fnd_demo_emp_log4shell', project_id: P_LMS, asset_id: A.repo, source_id: S.late, import_id: 'imp_demo_emp_sca_1', token_prefix: 'demoempsca',
        title: 'Thư viện log4j-core có lỗ hổng thực thi mã từ xa (Log4Shell)', rule_id: 'sca/log4j-core', location: 'pom.xml',
        severity: 'CRITICAL', cve: 'CVE-2021-44228', cvss: 10.0, kev: true, intel_source: 'CISA KEV', intel_updated_at: ago(5 * D),
        evidence: 'org.apache.logging.log4j:log4j-core:2.14.1 (phụ thuộc gián tiếp)', recommendation: 'Nâng cấp log4j-core lên 2.17.1 trở lên.',
        status: 'CONFIRMED', assignee: engineer, due_at: ahead(4 * D), first_seen_at: ago(3 * D) },
      { id: 'fnd_demo_emp_sqli', project_id: P_LMS, asset_id: A.repo, source_id: S.ci, import_id: 'imp_demo_emp_ci_1',
        title: 'SQL injection ở tham số course_id', rule_id: 'js/sql-injection', location: 'src/api/courses.ts:118',
        severity: 'HIGH', evidence: 'Truy vấn ghép chuỗi: "SELECT * FROM courses WHERE id = " + req.query.course_id',
        recommendation: 'Dùng truy vấn tham số hoá.', status: 'IN_PROGRESS', assignee: engLms, due_at: ahead(5 * D),
        first_seen_at: ago(2 * D + 2), last_seen_at: ago(2) },
      { id: 'fnd_demo_emp_overdue', project_id: P_LMS, asset_id: A.api, source_id: S.error, import_id: 'imp_demo_emp_dast_ok', token_prefix: 'demoempdst',
        title: 'API trả về chi tiết lỗi máy chủ (stack trace)', rule_id: 'dast/verbose-error', location: '/v1/enrollments',
        severity: 'HIGH', evidence: 'HTTP 500 kèm stack trace: at EnrollmentService.create (enrollment.js:42)',
        recommendation: 'Trả thông báo lỗi chung, ghi chi tiết vào log nội bộ.', status: 'CONFIRMED', assignee: engineer,
        due_at: ago(3 * D), first_seen_at: ago(20 * D), last_seen_at: ago(2 * D) },
      { id: 'fnd_demo_emp_hoclieu', project_id: P_PORTAL, asset_id: A.web, source_id: S.manual, creator: `user:${analyst}`,
        title: 'Thư mục học liệu công khai cho phép liệt kê tệp', rule_id: 'manual/directory-listing', location: '/hoc-lieu/public/',
        severity: 'MEDIUM', evidence: 'GET /hoc-lieu/public/ trả về danh sách tệp (Index of /hoc-lieu/public/).',
        recommendation: 'Học liệu công khai theo thiết kế: tắt liệt kê thư mục hoặc tạo ngoại lệ có thời hạn.',
        status: 'NEW', first_seen_at: ago(4 * D) },
      { id: 'fnd_demo_emp_hoclieu_pdf', project_id: P_PORTAL, asset_id: A.web, source_id: S.manual, creator: `user:${analyst}`,
        title: 'Tệp đề cương công khai có thể tải không cần đăng nhập', rule_id: 'manual/public-file', location: '/hoc-lieu/public/de-cuong-2026.pdf',
        severity: 'LOW', evidence: 'Tệp PDF đề cương công khai (PUBLIC_BY_DESIGN).', recommendation: 'Xác nhận lại phạm vi công khai.',
        status: 'CONFIRMED', needs_review: true, review_reason: 'exception_expired', first_seen_at: ago(25 * D) },
      { id: 'fnd_demo_emp_csp', project_id: P_PORTAL, asset_id: A.web, source_id: S.ci, import_id: 'imp_demo_emp_ci_1',
        title: 'Thiếu header Content-Security-Policy', rule_id: 'headers/csp-missing', location: '/',
        severity: 'MEDIUM', status: 'NEW', first_seen_at: ago(2 * D + 2), last_seen_at: ago(2) },
      { id: 'fnd_demo_emp_mobile', project_id: P_LMS, asset_id: A.mobile, source_id: S.manual, creator: `user:${analyst}`,
        title: 'Token phiên lưu trong bộ nhớ không mã hoá trên thiết bị', rule_id: 'mobile/insecure-storage', location: 'AsyncStorage:session',
        severity: 'MEDIUM', evidence: 'Khoá "session" chứa token=[REDACTED]', status: 'PENDING_VERIFICATION', assignee: engineer,
        due_at: ahead(10 * D), first_seen_at: ago(4 * D) },
      { id: 'fnd_demo_emp_samesite', project_id: P_LMS, asset_id: A.api, source_id: S.ci, import_id: 'imp_demo_emp_ci_1',
        title: 'Cookie phiên thiếu cờ SameSite', rule_id: 'headers/cookie-samesite', location: '/v1/auth/login',
        severity: 'LOW', status: 'NEW', first_seen_at: ago(2 * D + 2), last_seen_at: ago(2) },
      { id: 'fnd_demo_emp_server', project_id: P_PORTAL, asset_id: A.web, source_id: S.manual, creator: `user:${analyst}`,
        title: 'Lộ phiên bản máy chủ trong header Server', rule_id: 'headers/server-version', location: '/',
        severity: 'INFO', status: 'NEW', first_seen_at: ago(4 * D) },
      { id: 'fnd_demo_emp_xss', project_id: P_PORTAL, asset_id: A.web, source_id: S.ci, import_id: 'imp_demo_emp_ci_1',
        title: 'XSS phản xạ ở trang tìm kiếm khoá học', rule_id: 'js/reflected-xss', location: '/tim-kiem?q=',
        severity: 'HIGH', status: 'RESOLVED', assignee: engineer, first_seen_at: ago(10 * D), last_seen_at: ago(2 * D) },
    ];
    for (const f of F) await finding(O, f);
    // Workflow history examples.
    event(O, 'fnd_demo_emp_sqli', 'ASSIGN', `user:${analyst}`, ago(D), { to_value: engLms });
    event(O, 'fnd_demo_emp_sqli', 'STATUS', `user:${engLms}`, ago(20), { from_value: 'NEW', to_value: 'IN_PROGRESS' });
    event(O, 'fnd_demo_emp_sqli', 'SEEN_AGAIN', 'token:demoempci', ago(2), { import_id: 'imp_demo_emp_ci_2' });
    event(O, 'fnd_demo_emp_mobile', 'STATUS', `user:${engineer}`, ago(D), { from_value: 'IN_PROGRESS', to_value: 'PENDING_VERIFICATION' });
    event(O, 'fnd_demo_emp_xss', 'STATUS', `user:${engineer}`, ago(3 * D), { from_value: 'IN_PROGRESS', to_value: 'PENDING_VERIFICATION' });
    event(O, 'fnd_demo_emp_xss', 'STATUS', `user:${analyst}`, ago(2 * D), { from_value: 'PENDING_VERIFICATION', to_value: 'RESOLVED', note: 'Đã kiểm tra lại, không còn tái hiện.' });
    event(O, 'fnd_demo_emp_hoclieu_pdf', 'EXCEPTION', `user:${admin}`, ago(24 * D), { from_value: 'CONFIRMED', to_value: 'RISK_ACCEPTED' });
    event(O, 'fnd_demo_emp_hoclieu_pdf', 'REVIEW', 'system', ago(D), { from_value: 'RISK_ACCEPTED', to_value: 'CONFIRMED', note: 'exception_expired' });

    // An expired exception (review queue example). Admin can create a new one for /hoc-lieu/public/.
    st.push(insert('exceptions', {
      id: 'exc_demo_emp_expired', org_id: O, asset_id: A.web, scope_type: 'FINDING', scope_value: 'fnd_demo_emp_hoclieu_pdf',
      reason: 'Đề cương công khai theo thiết kế cho học kỳ trước.', approver_user_id: owner, expires_at: ago(D),
      status: 'EXPIRED', created_by: admin, created_at: ago(24 * D), updated_at: ago(D),
    }));
    st.push(insert('exception_events', { id: 'eev_demo_1', org_id: O, exception_id: 'exc_demo_emp_expired', actor: `user:${admin}`, kind: 'CREATED', note: null, at: ago(24 * D) }));
    st.push(insert('exception_events', { id: 'eev_demo_2', org_id: O, exception_id: 'exc_demo_emp_expired', actor: 'system', kind: 'EXPIRED', note: null, at: ago(D) }));

    auditRow(O, `user:${owner}`, 'owner@empire-demo.test', 'org.create', 'organization', O, ago(30 * D), { name: 'Học viện Empire (demo)' });
    auditRow(O, 'token:demoempci', 'CI – SARIF (pipeline LMS)', 'import.create', 'import', 'imp_demo_emp_ci_2', ago(2), { counts: { new: 0, updated: 1, unchanged: 2 } });
    auditRow(O, 'token:demoempdst', 'DAST hằng đêm (JSON)', 'import.failed', 'import', 'imp_demo_emp_dast_fail', ago(5), { error: 'validation_failed' });
    auditRow(O, `user:${engLms}`, 'engineer.lms@empire-demo.test', 'finding.status', 'finding', 'fnd_demo_emp_sqli', ago(20), { from: 'NEW', to: 'IN_PROGRESS' });
    auditRow(O, `user:${analyst}`, 'analyst@empire-demo.test', 'finding.status', 'finding', 'fnd_demo_emp_xss', ago(2 * D), { from: 'PENDING_VERIFICATION', to: 'RESOLVED' });
    auditRow(O, 'system', null, 'exception.expire', 'exception', 'exc_demo_emp_expired', ago(D), { flagged: 1 });

    // ---- Round 3: verified demo domain, pending CT subdomains, one completed QUICK scan run ----
    ownership(O, P_PORTAL, 'ast_demo_emp_domain', D_, analyst, [A.web, A.api],
      ['cdn.empire-demo.test', 'old-lms.empire-demo.test', 'staging.empire-demo.test']);
    const RUN = 'run_demo_emp_quick1';
    const runAt = ago(26), endAt = ago(25.9);
    st.push(insert('scan_runs', { id: RUN, org_id: O, project_id: P_PORTAL, asset_id: A.web, profile_id: 'QUICK', status: 'SUCCEEDED', trigger: 'ONBOARDING',
      consent: null, requested_by: analyst, idempotency_key: 'demo-quick-1', priority: 5,
      summary: { host: 'portal.empire-demo.test', engines: ['http_config', 'dns_hygiene'], findings: 3, synthetic: true },
      created_at: runAt, started_at: runAt, finished_at: endAt, cancelled_by: null }));
    const job = (id, engine, summary) => st.push(insert('scan_jobs', { id, run_id: RUN, org_id: O, engine_id: engine, execution: 'WORKER', status: 'SUCCEEDED', priority: 5,
      input: { target_url: 'https://portal.empire-demo.test/', host: 'portal.empire-demo.test', asset_type: 'WEB', allow_hosts: ['portal.empire-demo.test'],
        resolved_policy: 'public_only', limits: { max_requests: 40, max_minutes: 2, rps: 2 }, config: {} },
      attempts: 1, max_attempts: 3, available_at: runAt, leased_by: 'worker', lease_expires_at: null, timeout_s: 120,
      result_summary: summary, error: null, created_at: runAt, started_at: runAt, finished_at: endAt }));
    job('job_demo_emp_http', 'http_config', { requests: 3, duration_ms: 812, findings: 3, synthetic: true });
    job('job_demo_emp_dns', 'dns_hygiene', { requests: 5, duration_ms: 430, findings: 0, synthetic: true });
    const SRC_ENG = 'src_demo_emp_engine_http';
    st.push(insert('sources', { id: SRC_ENG, org_id: O, project_id: null, name: 'engine:http_config', kind: 'ENGINE', expected_interval_hours: null, health: 'OK', last_success_at: endAt, last_error_at: null, last_error: null, created_at: runAt }));
    const engF = [
      { id: 'fnd_demo_emp_eng_hsts', rule: 'hsts_missing', title: 'Thiếu header Strict-Transport-Security', sev: 'LOW', cwe: 'CWE-319',
        ev: { kind: 'HEADER', data: { header: 'strict-transport-security', observed: null, url: 'https://portal.empire-demo.test/' } } },
      { id: 'fnd_demo_emp_eng_xcto', rule: 'xcto_missing', title: 'Thiếu header X-Content-Type-Options', sev: 'INFO', cwe: 'CWE-693',
        ev: { kind: 'HEADER', data: { header: 'x-content-type-options', observed: null, url: 'https://portal.empire-demo.test/' } } },
      { id: 'fnd_demo_emp_eng_cookie', rule: 'cookie_insecure', title: 'Cookie phiên thiếu cờ Secure', sev: 'LOW', cwe: 'CWE-614', key: ':sid',
        ev: { kind: 'HEADER', data: { header: 'set-cookie', cookie: 'sid', attributes: ['Path=/'], value: '[REDACTED]' } } },
    ];
    for (const f of engF) {
      st.push(insert('findings', {
        id: f.id, org_id: O, project_id: P_PORTAL, asset_id: A.web, source_id: SRC_ENG,
        fingerprint: `http_config:${f.rule}:portal.empire-demo.test${f.key ?? ''}`, title: f.title, rule_id: f.rule, location: 'https://portal.empire-demo.test/',
        severity: f.sev, cve: null, cvss: null, kev: 0, intel_source: null, intel_updated_at: null, evidence: null,
        recommendation: 'Cấu hình header/cookie bảo mật trên máy chủ web (dữ liệu demo).', status: 'NEW', assignee_user_id: null, due_at: null,
        needs_review: 0, review_reason: null, first_seen_at: endAt, last_seen_at: endAt, last_import_id: null, created_at: endAt, updated_at: endAt,
        engine_id: 'http_config', category: 'WEB', confidence: 'HIGH', refs: [{ type: 'CWE', value: f.cwe }, { type: 'OWASP', value: 'A05:2021' }],
        verification_status: 'NONE', last_scan_run_id: RUN,
      }));
      event(O, f.id, 'CREATED', 'engine:http_config', endAt, { to_value: 'NEW', note: `run ${RUN}` });
      st.push(insert('finding_evidence', { id: `fev_demo_${f.id.slice(9)}`, org_id: O, finding_id: f.id, scan_run_id: RUN, engine_id: 'http_config', kind: f.ev.kind, data: f.ev.data, observed_at: endAt }));
    }
    auditRow(O, `user:${analyst}`, 'analyst@empire-demo.test', 'scan.create', 'scan_run', RUN, runAt, { profile: 'QUICK', asset_id: A.web, synthetic: true });
  }

  /* =================== Org B: retail business =================== */
  {
    const O = 'org_demo_minhan';
    st.push(insert('organizations', {
      id: O, name: 'Cửa hàng Minh An (demo)', slug: 'cua-hang-minh-an-demo', industry: 'retail', retention_days: 365,
      data_steward_user_id: null, settings, is_demo: 1, created_at: ago(20 * D),
      status: 'ACTIVE', plan: 'STANDARD', limits: {}, profile: {}, reviewed_by: PLATFORM_SUPER, reviewed_at: ago(20 * D),
    }));
    const D_ = 'minhan-demo.test';
    const owner = await addUser(O, D_, 'owner', 'Chủ cửa hàng Minh An (demo)', 'OWNER');
    await addUser(O, D_, 'admin', 'Quản trị Minh An (demo)', 'ADMIN');
    const analyst = await addUser(O, D_, 'analyst', 'Phân tích Minh An (demo)', 'ANALYST');
    const engineer = await addUser(O, D_, 'engineer', 'Kỹ sư Minh An (demo)', 'ENGINEER');
    await addUser(O, D_, 'auditor', 'Kiểm toán Minh An (demo)', 'AUDITOR');
    const P = 'prj_demo_ma_sales';
    st.push(insert('projects', { id: P, org_id: O, name: 'Bán hàng trực tuyến', key: 'sales', description: 'Cổng bán hàng, API đơn hàng, mã nguồn (demo)', created_at: ago(20 * D) }));
    const asset = (id, name, type, identifier, criticality, exposure, tags) =>
      st.push(insert('assets', { id, org_id: O, project_id: P, group_id: null, name, type, identifier, environment: 'production', owner: 'Nhóm Bán hàng', criticality, exposure, tags, created_at: ago(20 * D), updated_at: ago(20 * D) }));
    asset('ast_demo_ma_web', 'Cổng bán hàng', 'WEB', 'https://shop.minhan-demo.test', 'HIGH', 'INTERNET', ['shop']);
    asset('ast_demo_ma_api', 'API đơn hàng', 'API', 'https://api.minhan-demo.test', 'CRITICAL', 'INTERNET', ['orders']);
    asset('ast_demo_ma_repo', 'Mã nguồn cửa hàng', 'REPOSITORY', 'git.minhan-demo.test/shop/web', 'MEDIUM', 'INTERNAL', ['repo']);
    st.push(insert('sources', { id: 'src_demo_ma_ci', org_id: O, project_id: P, name: 'CI – SARIF', kind: 'SARIF', expected_interval_hours: 24, health: 'OK', last_success_at: ago(6), last_error_at: null, last_error: null, created_at: ago(20 * D) }));
    st.push(insert('sources', { id: 'src_demo_ma_manual', org_id: O, project_id: null, name: 'Nhập thủ công', kind: 'MANUAL', expected_interval_hours: null, health: 'OK', last_success_at: ago(5 * D), last_error_at: null, last_error: null, created_at: ago(20 * D) }));
    st.push(insert('imports', { id: 'imp_demo_ma_ci_1', org_id: O, source_id: 'src_demo_ma_ci', idempotency_key: 'demo-imp_demo_ma_ci_1', format: 'SARIF', status: 'SUCCEEDED', asset_ids: ['ast_demo_ma_repo', 'ast_demo_ma_web'], count_new: 3, count_updated: 0, count_unchanged: 0, count_skipped: 0, error: null, bytes: 3072, actor: 'token:demomaci', received_at: ago(6), finished_at: ago(6) }));
    const F = [
      { id: 'fnd_demo_ma_payment', asset_id: 'ast_demo_ma_api', source_id: 'src_demo_ma_manual', creator: `user:${analyst}`,
        title: 'API đơn hàng cho phép xem đơn của khách khác (IDOR)', rule_id: 'manual/idor', location: '/v1/orders/{id}',
        severity: 'CRITICAL', status: 'IN_PROGRESS', assignee: engineer, due_at: ahead(3 * D), first_seen_at: ago(5 * D),
        evidence: 'GET /v1/orders/1002 với phiên của khách 1001 trả về 200.', recommendation: 'Kiểm tra quyền sở hữu đơn hàng ở server.' },
      { id: 'fnd_demo_ma_secret', asset_id: 'ast_demo_ma_repo', source_id: 'src_demo_ma_ci', import_id: 'imp_demo_ma_ci_1', token_prefix: 'demomaci',
        title: 'Khoá API cổng thanh toán bị commit vào mã nguồn', rule_id: 'secrets/generic-api-key', location: 'config/payment.js:12',
        severity: 'HIGH', status: 'NEW', first_seen_at: ago(6), evidence: 'api_key=[REDACTED]', recommendation: 'Thu hồi khoá, chuyển vào secret store.' },
      { id: 'fnd_demo_ma_jquery', asset_id: 'ast_demo_ma_web', source_id: 'src_demo_ma_ci', import_id: 'imp_demo_ma_ci_1', token_prefix: 'demomaci',
        title: 'Thư viện jQuery 1.12 có lỗ hổng XSS đã biết', rule_id: 'sca/jquery', location: '/static/js/jquery.min.js',
        severity: 'MEDIUM', cve: 'CVE-2020-11023', cvss: 6.1, kev: true, intel_source: 'CISA KEV', intel_updated_at: ago(10 * D), status: 'NEW', first_seen_at: ago(6) },
      { id: 'fnd_demo_ma_hsts', asset_id: 'ast_demo_ma_web', source_id: 'src_demo_ma_ci', import_id: 'imp_demo_ma_ci_1', token_prefix: 'demomaci',
        title: 'Thiếu header Strict-Transport-Security', rule_id: 'headers/hsts-missing', location: '/',
        severity: 'LOW', status: 'NEW', first_seen_at: ago(6) },
    ];
    for (const f of F) await finding(O, { project_id: P, ...f });
    auditRow(O, `user:${owner}`, 'owner@minhan-demo.test', 'org.create', 'organization', O, ago(20 * D), { name: 'Cửa hàng Minh An (demo)' });
    ownership(O, P, 'ast_demo_ma_domain', D_, analyst, ['ast_demo_ma_web', 'ast_demo_ma_api'], ['admin.minhan-demo.test', 'dev.minhan-demo.test']);
  }

  /* =================== Org C: self-serve signup awaiting approval (PENDING) =================== */
  {
    const O = 'org_demo_pending';
    st.push(insert('organizations', {
      id: O, name: 'Công ty Phương Nam (demo)', slug: 'cong-ty-phuong-nam-demo', industry: 'logistics', retention_days: 365,
      data_steward_user_id: null, settings, is_demo: 1, created_at: ago(1 * D),
      status: 'PENDING', status_reason: null, plan: 'STANDARD', limits: {},
      profile: { contact_name: 'Chị Lan (demo)', contact_phone: '0900000000', website: 'https://phuongnam-demo.test', company_size: '11-50', use_case: 'Theo dõi lỗ hổng cổng khách hàng (demo)' },
    }));
    const owner = await addUser(O, 'phuongnam-demo.test', 'owner', 'Chủ Phương Nam (demo)', 'OWNER');
    st.push(insert('projects', { id: 'prj_demo_pn_default', org_id: O, name: 'Chung', key: 'default', description: null, created_at: ago(1 * D) }));
    auditRow(O, `user:${owner}`, 'owner@phuongnam-demo.test', 'org.signup', 'organization', O, ago(1 * D), { name: 'Công ty Phương Nam (demo)' });
  }

  /* =================== Org D: suspended tenant (read-only) =================== */
  {
    const O = 'org_demo_suspended';
    const reason = 'Tạm khoá để minh hoạ trạng thái đình chỉ (demo)';
    st.push(insert('organizations', {
      id: O, name: 'Nhà sách Hoài An (demo)', slug: 'nha-sach-hoai-an-demo', industry: 'retail', retention_days: 365,
      data_steward_user_id: null, settings, is_demo: 1, created_at: ago(15 * D),
      status: 'SUSPENDED', status_reason: reason, reviewed_by: PLATFORM_SUPER, reviewed_at: ago(2 * D), plan: 'FREE', limits: { max_assets: 20, max_members: 5 },
      profile: { contact_name: 'Anh Hoài (demo)', website: 'https://hoaian-demo.test', company_size: '1-10', use_case: 'Cửa hàng trực tuyến nhỏ (demo)' },
    }));
    const owner = await addUser(O, 'hoaian-demo.test', 'owner', 'Chủ Hoài An (demo)', 'OWNER');
    await addUser(O, 'hoaian-demo.test', 'analyst', 'Phân tích Hoài An (demo)', 'ANALYST');
    const P = 'prj_demo_ha_shop';
    st.push(insert('projects', { id: P, org_id: O, name: 'Cửa hàng', key: 'shop', description: 'Website bán sách (demo)', created_at: ago(15 * D) }));
    st.push(insert('assets', { id: 'ast_demo_ha_web', org_id: O, project_id: P, group_id: null, name: 'Website Hoài An', type: 'WEB', identifier: 'https://shop.hoaian-demo.test', environment: 'production', owner: 'Chủ cửa hàng', criticality: 'MEDIUM', exposure: 'INTERNET', tags: ['shop'], created_at: ago(15 * D), updated_at: ago(15 * D) }));
    st.push(insert('sources', { id: 'src_demo_ha_manual', org_id: O, project_id: null, name: 'Nhập thủ công', kind: 'MANUAL', expected_interval_hours: null, health: 'NEVER', last_success_at: null, last_error_at: null, last_error: null, created_at: ago(15 * D) }));
    auditRow(O, `user:${owner}`, 'owner@hoaian-demo.test', 'org.create', 'organization', O, ago(15 * D), { name: 'Nhà sách Hoài An (demo)' });
    platformAuditRow('org.approve', O, ago(15 * D), { note: 'Tổ chức demo' });
    platformAuditRow('org.suspend', O, ago(2 * D), { reason });
  }

  const header = [
    '-- Noospire Dash DEMO seed (synthetic, is_demo = 1). Generated by scripts/seed-demo.mjs.',
    '-- Local demo env only. Never run against staging/production.',
    'PRAGMA defer_foreign_keys = true;',
  ].join('\n');
  const sql = `${header}\n${st.map((s) => s + ';').join('\n')}\n`;
  return { statements: st, sql, users };
}

/* ---------- CLI ---------- */
function targetEnv(argv) {
  const i = argv.indexOf('--env');
  if (i >= 0) return argv[i + 1];
  return process.env.NOOSPIRE_ENV || process.env.CLOUDFLARE_ENV || process.env.WRANGLER_ENV || 'demo';
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('seed-demo.mjs');
if (isMain) {
  const env = targetEnv(process.argv.slice(2));
  if (env !== 'demo') {
    process.stderr.write(`seed-demo: refusing to seed env "${env}" — demo data is only allowed in the local demo env.\n`);
    process.exit(2);
  }
  const password = process.env.DEMO_PASSWORD || DEMO_PASSWORD_DEFAULT;
  const { sql, users } = await buildSeed({ password });
  process.stdout.write(sql);
  process.stderr.write(
    `seed-demo: ${users.length} demo users (${users.map((u) => u.email).join(', ')})\n` +
    `seed-demo: platform admin (admin app): ${DEMO_PLATFORM_ADMINS.map((a) => `${a.email} [${a.role}]`).join(', ')} — TOTP not enrolled: first sign-in runs the MFA enrolment (needs DATA_KEY)\n` +
    `seed-demo: shared DEMO-ONLY password: ${password}\n`,
  );
}
