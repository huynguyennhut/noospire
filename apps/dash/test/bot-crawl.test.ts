// Presses every button and runs every command of the bot on the demo business, per role: none may fail or lead to a
// screen that does not exist. LOCAL SYNTHETIC TEST (miniflare D1, FakeNet Telegram, no other network).
import { env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyDemoSeed, uid } from './helpers';
import { FakeNet } from './helpers-net';
import { E } from './helpers-platform';
import { COMMANDS, handleUpdate } from '../worker/lib/telegram/router';
import { issueLinkCode } from '../worker/lib/telegram/link';

const ENV = env as unknown as Record<string, string | undefined>;
const ORG = 'org_demo_empire';
const USER = 'usr_demo_empire_owner';
/** Would end the crawl (unlink) or leave the demo business. */
const SKIP = new Set(['unlink.confirm', 'org.set', 'settings.lang']);
let net: FakeNet;
let out: { method: string; body: any }[] = [];
let errors: string[] = [];

beforeAll(async () => {
  net = new FakeNet().install();
  ENV.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
  net.route('https://api.telegram.org', async (req) => {
    const body = await req.text().then((t) => { try { return JSON.parse(t); } catch { return {}; } });
    out.push({ method: new URL(req.url).pathname.split('/').pop()!, body });
    return Response.json({ ok: true, result: { message_id: 900 } });
  });
  vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); });
  await applyDemoSeed();
  const t = new Date().toISOString();
  await E.DB.prepare(`INSERT OR REPLACE INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES ('bk_crawl', ?1, 'x', 'crawl', 'crawl000', ?2, ?2)`).bind(ORG, t).run();
  const f = (await E.DB.prepare('SELECT id, project_id, asset_id FROM findings WHERE org_id = ? LIMIT 1').bind(ORG).first<any>())!;
  for (const [i, s] of ['OPEN', 'IN_PROGRESS', 'RECHECK_PENDING', 'DONE'].entries()) {
    await E.DB.prepare(`INSERT INTO remediation_tasks (id, org_id, project_id, asset_id, title, status, assignee_user_id, created_by, due_at, recheck_result, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(`task_crawl${i}`, ORG, f.project_id, f.asset_id, `Việc <${s}>`, s, USER, `user:${USER}`, t, i === 1 ? 'STILL_PRESENT' : null, t, t).run();
    await E.DB.prepare('INSERT INTO remediation_task_findings (task_id, org_id, finding_id, created_at) VALUES (?,?,?,?)').bind(`task_crawl${i}`, ORG, f.id, t).run().catch(() =>
      E.DB.prepare('INSERT INTO remediation_task_findings (task_id, org_id, finding_id) VALUES (?,?,?)').bind(`task_crawl${i}`, ORG, f.id).run());
  }
}, 60_000);
afterAll(() => { net.restore(); vi.restoreAllMocks(); delete ENV.TELEGRAM_BOT_TOKEN; });

async function crawl(chat: number): Promise<string[]> {
  const bad: string[] = [];
  const queue: { data: string; from: string; text: string }[] = [];
  const seen = new Map<string, number>();
  const run = async (label: string, upd: any) => {
    out = []; errors = [];
    await E.DB.prepare('DELETE FROM telegram_rate').run();
    const info = await handleUpdate(E as any, { update_id: 1, ...upd });
    const said = out.map((x) => String(x.body.text ?? '')).join('\n');
    if (info.outcome === 'error' || /Có lỗi xảy ra|Mục này không còn/.test(said)) bad.push(`${label} [${info.what}] ${errors.join(' | ') || said.slice(0, 120)}`);
    if (!out.some((x) => x.method !== 'sendChatAction')) bad.push(`${label} [${info.what}] silent`);
    for (const x of out) for (const bt of (x.body.reply_markup?.inline_keyboard ?? []).flat()) {
      if (!bt.callback_data) continue;
      if (new TextEncoder().encode(bt.callback_data).length > 64) bad.push(`${label}: button over 64 bytes: ${bt.text}`);
      let key: string;
      if (bt.callback_data.startsWith('s:')) { const p = bt.callback_data.split('|'); key = `${p[1]}:${String(p[2] ?? '').replace(/[a-z]{2,4}_[a-z0-9]+/gi, '#')}`; }
      else {
        const row = await E.DB.prepare('SELECT action, args FROM tg_callbacks WHERE token = ?').bind(bt.callback_data.slice(2)).first<{ action: string; args: string }>();
        if (!row || SKIP.has(row.action)) continue;
        key = `${row.action}:${row.args.replace(/[a-z]{2,4}_[a-z0-9_]+/gi, '#')}`;
      }
      const n = seen.get(key) ?? 0;
      if (n >= 1 || seen.size > 220) continue;
      seen.set(key, n + 1);
      queue.push({ data: bt.callback_data, from: label, text: bt.text });
    }
  };
  const from = { id: chat };
  const c = { id: chat, type: 'private' };
  for (const cmd of COMMANDS) if (!['unlink', 'lang'].includes(cmd.name)) await run(`/${cmd.name}`, { message: { message_id: 1, text: `/${cmd.name}`, chat: c, from } });
  for (const t of ['📊 Tổng quan', '🌐 Tài sản', '🚨 Lỗ hổng', '📡 Quét', '✨ Hỏi AI', '🏠 Menu']) await run(t, { message: { message_id: 1, text: t, chat: c, from } });
  for (let q = queue.shift(); q; q = queue.shift()) {
    await run(`${q.from} → "${q.text}"`, { callback_query: { id: uid('cb'), data: q.data, from, message: { message_id: 5, chat: c } } });
  }
  expect(seen.size, 'the crawl must really reach the menus').toBeGreaterThan(8);
  return bad;
}

describe('bot crawl: every command and every button works', () => {
  for (const [i, role] of ['OWNER', 'ANALYST', 'ENGINEER', 'AUDITOR'].entries()) {
    it(`as ${role}`, async () => {
      const chat = 717100000 + i;
      await E.DB.prepare('UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?').bind(role, ORG, USER).run();
      const { code } = await issueLinkCode(E.DB, { kind: 'USER', userId: USER, createdBy: USER }) as any;
      await handleUpdate(E as any, { update_id: 1, message: { message_id: 1, text: `/start ${code}`, chat: { id: chat, type: 'private' }, from: { id: chat } } });
      await E.DB.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE user_id = ?').bind(ORG, USER).run();
      expect(await crawl(chat)).toEqual([]);
    }, 240_000);
  }
});
