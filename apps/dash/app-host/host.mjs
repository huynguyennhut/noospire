// NoosPire on the owner's machine: dash API, admin API, cron, database and Telegram bot in one container.
// Cloudflare serves the web files and forwards /api/* here (proxy.ts) with a shared key. See docs/APP_HOST.md.
// The container's network namespace refuses private, loopback-range and Tailscale addresses (egress.sh).
// QUIET=1: API only, no cron and no bot (for checking a copy of the data).
import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { botToken, hostBeat, processReportJobs, WEBHOOK_PATH, webhookSecretFor } from '../.wrangler/bot-host/bundle.mjs';

const req = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(req.resolve('wrangler/package.json'))('miniflare');
const ts = req('typescript');
const ROOT = new URL('..', import.meta.url).pathname;
const DATA = process.env.DATA_DIR ?? '/data';
const QUIET = process.env.QUIET === '1';
const { ORIGIN_KEY, DASH_DATA_KEY, ADMIN_DATA_KEY, DATA_KEY_SHARED, TELEGRAM_BOT_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL } = process.env;
for (const k of ['ORIGIN_KEY', 'DASH_DATA_KEY', 'ADMIN_DATA_KEY', 'DATA_KEY_SHARED']) if (!process.env[k]) { console.error(`missing ${k}`); process.exit(78); }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const why = (e) => String(e?.message ?? e).replace(/\d{6,12}:[A-Za-z0-9_-]{30,}/g, '[token]').slice(0, 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const config = (f) => ts.parseConfigFileTextToJson(f, readFileSync(join(ROOT, f), 'utf8')).config;
const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v));

const vars = config('wrangler.jsonc').env.production.vars;
const BASE = { dash: vars.DASH_URL, admin: vars.ADMIN_URL };
function workerOptions(name, file, secrets) {
  const c = config(file);
  const dir = join(ROOT, '.wrangler/app', name);
  return {
    name, routes: [`${new URL(BASE[name]).host}/*`], modulesRoot: dir, compatibilityDate: c.compatibility_date, compatibilityFlags: c.compatibility_flags,
    modules: [{ type: 'ESModule', path: join(dir, 'index.js') }, ...readdirSync(dir).filter((f) => f.endsWith('.ttf')).map((f) => ({ type: 'Data', path: join(dir, f) }))],
    bindings: { ...c.env.production.vars, ...defined(secrets) },
    d1Databases: { DB: 'noospire' },
  };
}
const mf = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, resourcePersistencePath: DATA,
  workers: [
    workerOptions('dash', 'wrangler.jsonc', { DATA_KEY: DASH_DATA_KEY, DATA_KEY_SHARED, TELEGRAM_BOT_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL }),
    workerOptions('admin', 'wrangler.admin.jsonc', { DATA_KEY: ADMIN_DATA_KEY, DATA_KEY_SHARED, TELEGRAM_BOT_TOKEN }),
  ],
}));
await mf.ready;
const dash = await mf.getWorker('dash');
const DB = await mf.getD1Database('DB', 'dash');
const env = { ...vars, ...defined({ DATA_KEY: DASH_DATA_KEY, DATA_KEY_SHARED, TELEGRAM_BOT_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL }), DB };
log('database ok, organizations:', (await DB.prepare('SELECT COUNT(*) AS n FROM organizations').first()).n);

const pending = new Set();
const track = (p) => { const q = Promise.resolve(p).catch((e) => log('background work failed:', why(e))).finally(() => pending.delete(q)); pending.add(q); };

/* ---------------- API: only for requests that carry the proxy's key ---------------- */
const digest = (s) => createHash('sha256').update(String(s ?? '')).digest();
const KEY = digest(ORIGIN_KEY);
const MAX_BODY = 26 * 1024 * 1024;
const DROP = new Set(['host', 'connection', 'transfer-encoding', 'content-length', 'accept-encoding', 'expect', 'x-noospire-key', 'x-noospire-app', 'x-noospire-ip', 'cf-connecting-ip']);
// Cloudflare drops a request that has no answer after about 100 s and the AI gateway can be slower than that. After 45 s the
// browser gets 202 { pending } and asks again at /api/pending/<id> (same session only); see api() in web/src/lib/api.ts.
const AI_PATH = /^\/api\/orgs\/[^/]+\/ai\/(?:ask|findings\/[^/]+\/explain|scans\/[^/]+\/summary)$/;
const JSON_TYPE = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const slow = new Map();
function send(s, r) {
  const out = {};
  for (const [k, v] of r.headers) if (!['transfer-encoding', 'content-length', 'content-encoding', 'connection', 'set-cookie'].includes(k)) out[k] = v;
  const cookies = r.headers.getSetCookie();
  if (cookies.length) out['set-cookie'] = cookies;
  s.writeHead(r.status, out);
}
async function reply(s, job, id) {
  const x = await Promise.race([job.done, sleep(45_000)]);
  if (!x) { s.writeHead(202, JSON_TYPE).end(JSON.stringify({ pending: id })); return; }
  slow.delete(id);
  send(s, x.r);
  s.end(x.body);
}
createServer(async (q, s) => {
  try {
    const app = q.headers['x-noospire-app'];
    if (!timingSafeEqual(digest(q.headers['x-noospire-key']), KEY) || !Object.hasOwn(BASE, app ?? '') || !q.url.startsWith('/api/')) { s.writeHead(404).end(); return; }
    const chunks = []; let size = 0;
    for await (const c of q) { size += c.length; if (size > MAX_BODY) { s.writeHead(413).end(); return; } chunks.push(c); }
    const headers = [];
    for (let i = 0; i < q.rawHeaders.length; i += 2) if (!DROP.has(q.rawHeaders[i].toLowerCase())) headers.push([q.rawHeaders[i], q.rawHeaders[i + 1]]);
    if (q.headers['x-noospire-ip']) headers.push(['cf-connecting-ip', String(q.headers['x-noospire-ip'])]);
    const url = new URL(BASE[app] + q.url);
    if (!url.pathname.startsWith('/api/')) { s.writeHead(404).end(); return; }
    const owner = digest(/(?:^|;\s*)nd_session=([^;]+)/.exec(q.headers.cookie ?? '')?.[1]).toString('hex');
    if (q.method === 'GET' && url.pathname.startsWith('/api/pending/')) {
      const job = slow.get(url.pathname.slice('/api/pending/'.length));
      if (!job || job.owner !== owner || job.app !== app) { s.writeHead(404, JSON_TYPE).end('{"error":{"code":"not_found","message":"Not found"}}'); return; }
      await reply(s, job, url.pathname.slice('/api/pending/'.length));
      return;
    }
    // dispatchFetch, not getWorker().fetch: that one goes through Miniflare's own endpoint, which refuses browser requests (Origin).
    const answer = mf.dispatchFetch(url, { method: q.method, headers, body: size ? Buffer.concat(chunks) : undefined, redirect: 'manual' });
    if (q.method === 'POST' && AI_PATH.test(url.pathname)) {
      const id = randomUUID();
      const job = { owner, app, done: answer.then(async (r) => ({ r, body: Buffer.from(await r.arrayBuffer()) })) };
      job.done.catch(() => undefined);
      track(job.done);
      slow.set(id, job);
      setTimeout(() => slow.delete(id), 10 * 60_000).unref();
      await reply(s, job, id);
      return;
    }
    const r = await answer;
    send(s, r);
    if (r.body) for await (const c of r.body) s.write(c);
    s.end();
  } catch (e) { log('request failed:', why(e)); if (!s.headersSent) s.writeHead(500, { 'content-type': 'application/json' }); s.end('{"error":{"code":"internal","message":"Internal error"}}'); }
}).listen(8790, '0.0.0.0', () => log('listening'));

/* ---------------- one clean copy of the database a day, 14 kept ---------------- */
function backup() {
  const dir = join(DATA, 'backup');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const find = (d) => readdirSync(d, { recursive: true }).map((f) => join(d, String(f))).filter((f) => /[0-9a-f]{64}\.sqlite$/.test(f));
  for (const f of find(join(DATA, 'd1'))) {
    const to = join(dir, `noospire-${new Date().toISOString().slice(0, 10)}.sqlite`);
    rmSync(to, { force: true });
    const db = new DatabaseSync(f, { readOnly: true });
    try { db.exec(`VACUUM INTO '${to}'`); log('backup:', to); } finally { db.close(); }
  }
  for (const f of readdirSync(dir).filter((x) => /^noospire-.*\.sqlite$/.test(x)).sort().slice(0, -14)) rmSync(join(dir, f));
}

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  if (stopping) return;
  stopping = true;
  log('stopping:', sig);
  await Promise.race([Promise.allSettled([...pending]), sleep(15_000)]);
  await mf.dispose().catch(() => undefined);
  process.exit(0);
});
process.on('unhandledRejection', (e) => log('unhandled:', why(e)));

if (!QUIET) {
  /* ---------------- cron, as on Cloudflare: every minute and every 15 minutes ---------------- */
  const cron = (c, at) => track(dash.scheduled({ scheduledTime: at, cron: c }).then((r) => { if (r.outcome !== 'ok') log('cron', c, r.outcome); }));
  const tick = () => {
    if (stopping) return;
    const at = new Date(); at.setSeconds(0, 0);
    cron('* * * * *', at);
    if (at.getUTCMinutes() % 15 === 0) cron('*/15 * * * *', at);
    if (at.getUTCHours() === 19 && at.getUTCMinutes() === 30) { try { backup(); } catch (e) { log('backup failed:', why(e)); } } // 02:30 in Vietnam
    setTimeout(tick, 60_050 - (Date.now() % 60_000));
  };
  setTimeout(tick, 60_050 - (Date.now() % 60_000));
  try { backup(); } catch (e) { log('backup failed:', why(e)); }

  /* ---------------- bot heartbeat and PDF reports ---------------- */
  const beat = () => hostBeat(env).catch((e) => log('heartbeat failed:', why(e)));
  await beat(); setInterval(beat, 60_000);
  let reporting = false;
  setInterval(() => {
    if (stopping || reporting) return;
    reporting = true;
    track(processReportJobs(env).then((r) => { if (r?.sent || r?.failed) log('reports:', JSON.stringify(r)); }).finally(() => { reporting = false; }));
  }, 15_000);

  /* ---------------- Telegram long polling ---------------- */
  const tg = async (token, method, body, ms = 15_000) => {
    let res;
    try { res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) }); }
    catch (e) { throw new Error(`${method}: ${e?.name ?? 'network error'}`); }
    return res.json();
  };
  const handle = async (u, token) => {
    const t0 = Date.now();
    const r = await dash.fetch(BASE.dash + WEBHOOK_PATH, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': await webhookSecretFor(token) }, body: JSON.stringify(u) });
    await r.text();
    log(`update ${u.update_id} ${u.callback_query ? 'button' : 'message'} → ${r.status} in ${Date.now() - t0} ms`);
  };
  const chains = new Map(); // one chat's updates run in order; different chats run side by side
  const enqueue = (u, token) => {
    const chat = u.callback_query?.message?.chat?.id ?? u.message?.chat?.id ?? 0;
    const p = (chains.get(chat) ?? Promise.resolve()).then(() => handle(u, token)).catch((e) => log('update failed:', why(e)));
    chains.set(chat, p);
    track(p.finally(() => { if (chains.get(chat) === p) chains.delete(chat); }));
  };
  let token; let offset;
  while (!stopping) {
    try {
      const next = await botToken(env);
      if (!next) { await sleep(30_000); continue; }
      if (next !== token) { await tg(next, 'deleteWebhook', { drop_pending_updates: false }); token = next; offset = undefined; log('polling Telegram'); }
      const r = await tg(token, 'getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, 65_000);
      if (stopping) break;
      if (!r.ok) {
        log('getUpdates:', r.error_code, why(r.description));
        if (r.error_code === 409) await tg(token, 'deleteWebhook', { drop_pending_updates: false });
        await sleep((r.parameters?.retry_after ?? 3) * 1000);
        continue;
      }
      for (const u of r.result) { offset = u.update_id + 1; enqueue(u, token); }
    } catch (e) { log('poll failed:', why(e)); await sleep(3000); }
  }
}
