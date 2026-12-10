// Noospire Dash — one-time first-owner bootstrap for staging/production (no demo data).
//
// Prints SQL that creates ONE user, ONE organization (OWNER membership) and its default
// project "Chung"/key "default". Every INSERT is guarded by `WHERE NOT EXISTS (… OWNER …)`,
// so running it against a database that already has an owner inserts nothing.
//
// Usage (the password is read from the env var, never from argv, never printed):
//   OWNER_PASSWORD='…' node scripts/bootstrap-owner.mjs \
//     --email owner@example.com --name "Tên chủ sở hữu" --org "Tên tổ chức" > .wrangler/bootstrap.sql
//   npx wrangler d1 execute DB --remote --env production --file .wrangler/bootstrap.sql
//   rm .wrangler/bootstrap.sql   # contains a password hash
// See docs/DEPLOY.md. Requires Node 20+. No network access.
import { webcrypto } from 'node:crypto';
import { hashPassword } from './seed-demo.mjs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const B32 = 'abcdefghijkmnpqrstuvwxyz23456789';
const rid = (p) => `${p}_${Array.from(webcrypto.getRandomValues(new Uint8Array(20)), (b) => B32[b % 32]).join('')}`;
const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const slugify = (s) => (s.normalize('NFKD').replace(/đ/gi, 'd').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'org').slice(0, 48);

const email = arg('email');
const name = arg('name');
const org = arg('org');
const industry = arg('industry') ?? null;
const password = process.env.OWNER_PASSWORD;
const fail = (m) => { process.stderr.write(`bootstrap-owner: ${m}\n`); process.exit(2); };
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail('--email is required');
if (!name) fail('--name is required');
if (!org) fail('--org is required');
if (!password || password.length < 12) fail('OWNER_PASSWORD env var (≥ 12 chars) is required');
if (/(-demo)?\.test$/i.test(email)) fail('refusing a *.test (demo) address for a real environment');

const t = new Date().toISOString();
const userId = rid('usr');
const orgId = rid('org');
const prjId = rid('prj');
const noOwner = "NOT EXISTS (SELECT 1 FROM memberships WHERE role = 'OWNER')";
const sql = [
  '-- Noospire Dash first-owner bootstrap (one-time; no-op if an OWNER already exists).',
  'PRAGMA defer_foreign_keys = true;',
  `INSERT INTO users (id, email, name, password_hash, locale, created_at) SELECT ${q(userId)}, ${q(email)}, ${q(name)}, ${q(await hashPassword(password))}, 'vi', ${q(t)} WHERE ${noOwner};`,
  `INSERT INTO organizations (id, name, slug, industry, settings, is_demo, created_at) SELECT ${q(orgId)}, ${q(org)}, ${q(slugify(org))}, ${q(industry)}, '{}', 0, ${q(t)} WHERE ${noOwner} AND EXISTS (SELECT 1 FROM users WHERE id = ${q(userId)});`,
  `INSERT INTO projects (id, org_id, name, key, created_at) SELECT ${q(prjId)}, ${q(orgId)}, 'Chung', 'default', ${q(t)} WHERE EXISTS (SELECT 1 FROM organizations WHERE id = ${q(orgId)}) AND ${noOwner};`,
  `INSERT INTO audit_log (id, org_id, actor, actor_label, action, object_type, object_id, meta, at) SELECT ${q(rid('aud'))}, ${q(orgId)}, 'system', 'bootstrap', 'org.create', 'org', ${q(orgId)}, '{"bootstrap":true}', ${q(t)} WHERE EXISTS (SELECT 1 FROM organizations WHERE id = ${q(orgId)}) AND ${noOwner};`,
  // Membership last: it flips the NOT EXISTS guard.
  `INSERT INTO memberships (org_id, user_id, role, project_ids, created_at) SELECT ${q(orgId)}, ${q(userId)}, 'OWNER', NULL, ${q(t)} WHERE EXISTS (SELECT 1 FROM organizations WHERE id = ${q(orgId)}) AND ${noOwner};`,
].join('\n');
process.stdout.write(sql + '\n');
process.stderr.write(`bootstrap-owner: SQL for ${email} / org "${org}" written to stdout (password not printed).\n`);
