// NoosPire bot host: runs the Telegram bot on this machine (long polling, no open port), outside the Workers
// CPU/request limits. Data stays in D1. `npm run bot:build` bundles the Worker code it runs.
//   start  → deletes the webhook, polls getUpdates
//   stop   → puts the webhook back at once; a crash or power cut is covered by the Worker's every-minute failover
// Environment (~/.config/noospire/bot-host.env, 0600): see docs/BOT_HOST.md. Never logs tokens or message text.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { botToken, ensureWebhook, hostBeat, hostGone, processReportJobs, WEBHOOK_PATH, webhookSecretFor, worker } from '../.wrangler/bot-host/bundle.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ts = createRequire(import.meta.url)('typescript');
const prod = ts.parseConfigFileTextToJson('wrangler.jsonc', readFileSync(join(here, '../wrangler.jsonc'), 'utf8')).config.env.production;
const SECRETS = ['DATA_KEY', 'DATA_KEY_SHARED', 'TELEGRAM_BOT_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'];
for (const k of ['DATA_KEY', 'TELEGRAM_BOT_TOKEN', 'CLOUDFLARE_API_TOKEN']) if (!process.env[k]) { console.error(`missing ${k}`); process.exit(78); }

const log = (...a) => console.log(...a);
const why = (e) => String(e?.message ?? e).replace(/\d{6,12}:[A-Za-z0-9_-]{30,}/g, '[token]').slice(0, 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
let proxy = null;
let env = null;

/** wrangler's own signal handlers exit at once, before the webhook is restored: replace them after every connect. */
function ownSignals() {
  for (const sig of ['SIGTERM', 'SIGINT']) { process.removeAllListeners(sig); process.on(sig, () => void shutdown(sig, 0)); }
}

async function connect() {
  ownSignals();
  await proxy?.dispose().catch(() => undefined);
  proxy = await getPlatformProxy({ configPath: join(here, 'wrangler.jsonc'), persist: false });
  env = { ...prod.vars, DB: proxy.env.DB };
  for (const k of SECRETS) if (process.env[k]) env[k] = process.env[k];
  ownSignals();
  await env.DB.prepare('SELECT key FROM platform_settings LIMIT 1').first();
}
/** The remote database session can expire; every batch of updates starts from one that answers. */
let connecting = null;
async function ready() {
  try { await env.DB.prepare('SELECT key FROM platform_settings LIMIT 1').first(); }
  catch (e) {
    log('database session lost, reconnecting:', why(e));
    connecting ??= connect().finally(() => { connecting = null; });
    await connecting;
  }
}

async function tg(token, method, body, timeoutMs = 15_000) {
  let res;
  try { res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw new Error(`${method}: ${e?.name ?? 'network error'}`); }
  return res.json();
}

const pending = new Set();
const track = (p) => { const q = Promise.resolve(p).catch((e) => log('background work failed:', why(e))).finally(() => pending.delete(q)); pending.add(q); };
async function handle(upd, token) {
  const t0 = Date.now();
  const res = await worker.fetch(new Request(`https://bot-host.local${WEBHOOK_PATH}`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': await webhookSecretFor(token) }, body: JSON.stringify(upd) }),
    env, { waitUntil: track, passThroughOnException() {} });
  log(`update ${upd.update_id} ${upd.callback_query ? 'button' : 'message'} → ${res.status} in ${Date.now() - t0} ms`);
}
/** One chat's updates run in order; different chats run side by side. */
const chains = new Map();
function enqueue(upd, token) {
  const chat = upd.callback_query?.message?.chat?.id ?? upd.message?.chat?.id ?? 0;
  const p = (chains.get(chat) ?? Promise.resolve()).then(() => handle(upd, token)).catch((e) => log('update failed:', why(e)));
  chains.set(chat, p);
  track(p.finally(() => { if (chains.get(chat) === p) chains.delete(chat); }));
}

async function shutdown(reason, code) {
  if (stopping) return;
  stopping = true;
  log('stopping:', reason);
  if (!env) process.exit(code);
  await Promise.race([Promise.allSettled([...pending]), sleep(20_000)]);
  // Also when the database is the problem: the webhook only needs Telegram.
  const token = await botToken(env).catch(() => null) ?? process.env.TELEGRAM_BOT_TOKEN;
  if (code) await tg(token, 'setWebhook', { url: prod.vars.DASH_URL + WEBHOOK_PATH, secret_token: await webhookSecretFor(token), allowed_updates: ['message', 'callback_query'], max_connections: 20 }).catch((e) => log(why(e)));
  else await ensureWebhook(env, { force: true }).catch((e) => log('webhook not restored:', why(e)));
  await Promise.race([hostGone(env).catch(() => undefined), sleep(5000)]);
  process.exit(code);
}
process.on('unhandledRejection', (e) => log('unhandled:', why(e)));

// When the database does not answer (D1's daily limit, an outage), wait here instead of crash-looping:
// Telegram keeps the messages for 24 hours and they are handled once it is back.
let token;
for (let wait = 30_000; !stopping; wait = Math.min(wait * 2, 300_000)) {
  try { await connect(); await hostBeat(env); token = await botToken(env); break; }
  catch (e) { log(`database not ready, next try in ${wait / 1000} s:`, why(e)); await sleep(wait); }
}
await tg(token, 'deleteWebhook', { drop_pending_updates: false });
log('bot host ready, polling');

let misses = 0;
setInterval(async () => {
  if (stopping) return;
  try { await ready(); await hostBeat(env); misses = 0; }
  catch (e) { log('heartbeat failed:', why(e)); if (++misses >= 2) void shutdown('database unreachable', 1); }
}, 90_000);

// Report PDFs (scheduled, retried or left over): the Worker leaves them to this machine while the heartbeat is fresh.
let reporting = false;
setInterval(() => {
  if (stopping || reporting) return;
  reporting = true;
  track(processReportJobs(env).then((r) => { if (r?.sent || r?.failed) log('reports:', JSON.stringify(r)); }).finally(() => { reporting = false; }));
}, 30_000);

let offset;
while (!stopping) {
  try {
    const r = await tg(token, 'getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, 65_000);
    if (stopping) break;
    if (!r.ok) {
      if (r.error_code === 409) { log('409: taking the bot back from the webhook'); await tg(token, 'deleteWebhook', { drop_pending_updates: false }); }
      else log('getUpdates:', r.error_code, why(r.description));
      await sleep((r.parameters?.retry_after ?? 3) * 1000);
      const next = await botToken(env);
      if (next && next !== token) { token = next; offset = undefined; log('bot token changed'); await tg(token, 'deleteWebhook', {}); }
      continue;
    }
    if (!r.result.length) { const next = await botToken(env); if (next && next !== token) { token = next; offset = undefined; log('bot token changed'); await tg(token, 'deleteWebhook', {}); } continue; }
    await ready();
    for (const u of r.result) { offset = u.update_id + 1; enqueue(u, token); }
  } catch (e) { log('poll failed:', why(e)); await sleep(3000); }
}
