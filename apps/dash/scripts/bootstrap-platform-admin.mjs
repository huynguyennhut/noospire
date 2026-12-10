// Noospire Admin — create (or promote an existing user to) a platform SUPERADMIN.
//
// Prints SQL to stdout. Idempotent:
//  - user with that email missing  → creates it with the given password, then grants SUPERADMIN;
//  - user exists                   → password and name are left unchanged; it is granted/promoted to SUPERADMIN;
//  - already SUPERADMIN            → no-op.
// The password is read from env NOOSPIRE_ADMIN_PASSWORD (never argv, never printed), ≥ 14 chars.
//
//   NOOSPIRE_ADMIN_PASSWORD='…' node scripts/bootstrap-platform-admin.mjs \
//     --email ops@example.com --name "Platform Ops" > .wrangler/platform-admin.sql
//   npx wrangler d1 execute DB --remote --env production -c wrangler.admin.jsonc --file .wrangler/platform-admin.sql
//   rm .wrangler/platform-admin.sql   # contains a password hash
// Requires Node 20+. No network access.
import { webcrypto } from 'node:crypto';

// Must match worker/lib/auth.ts hashPassword exactly: pbkdf2$sha256$<iter>$<salt_b64>$<hash_b64>.
const PBKDF2_ITER = 100_000;
const b64 = (u) => Buffer.from(u).toString('base64');
async function hashPassword(password) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await webcrypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, key, 256);
  return `pbkdf2$sha256$${PBKDF2_ITER}$${b64(salt)}$${b64(new Uint8Array(bits))}`;
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const B32 = 'abcdefghijkmnpqrstuvwxyz23456789';
const rid = (p) => `${p}_${Array.from(webcrypto.getRandomValues(new Uint8Array(20)), (b) => B32[b % 32]).join('')}`;
const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const fail = (m) => { process.stderr.write(`bootstrap-platform-admin: ${m}\n`); process.exit(2); };

if (process.argv.some((a) => /^--pass/i.test(a))) fail('never pass the password on the command line; use NOOSPIRE_ADMIN_PASSWORD');
const email = arg('email')?.trim().toLowerCase();
const name = arg('name')?.trim();
const password = process.env.NOOSPIRE_ADMIN_PASSWORD ?? '';
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail('--email is required');
if (!name) fail('--name is required');
if (!password.trim()) fail('NOOSPIRE_ADMIN_PASSWORD env var is required');
if (password.length < 14) fail('NOOSPIRE_ADMIN_PASSWORD must be at least 14 characters');

const t = new Date().toISOString();
const userId = rid('usr');
const byEmail = `(SELECT id FROM users WHERE email = ${q(email)})`;
const sql = [
  '-- Noospire platform SUPERADMIN bootstrap (idempotent).',
  // 1) Create the user only if the email is new (COLLATE NOCASE on users.email).
  `INSERT INTO users (id, email, name, password_hash, locale, created_at) SELECT ${q(userId)}, ${q(email)}, ${q(name)}, ${q(await hashPassword(password))}, 'vi', ${q(t)} WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = ${q(email)});`,
  // 2) Audit only when the role actually changes (evaluated before step 3).
  `INSERT INTO platform_audit (id, admin_user_id, admin_label, action, org_id, object_type, object_id, meta, at) SELECT ${q(rid('pau'))}, NULL, 'bootstrap', 'admin.grant', NULL, 'user', ${byEmail}, '{"to":"SUPERADMIN","reason":"bootstrap script"}', ${q(t)} WHERE NOT EXISTS (SELECT 1 FROM platform_admins WHERE user_id = ${byEmail} AND role = 'SUPERADMIN');`,
  // 3) Grant or promote.
  `INSERT INTO platform_admins (user_id, role, created_at) SELECT ${byEmail}, 'SUPERADMIN', ${q(t)} WHERE true ON CONFLICT(user_id) DO UPDATE SET role = 'SUPERADMIN';`,
].join('\n');
process.stdout.write(sql + '\n');
process.stderr.write(`bootstrap-platform-admin: SQL for ${email} written to stdout (password not printed; an existing user's password is not changed).\n`);
