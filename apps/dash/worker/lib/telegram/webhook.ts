// Keeps Telegram pointed at this deployment. Runs from the 15-minute cron (production) and whenever an admin
// saves a bot token or presses "reconnect", so a wrong URL or secret repairs itself instead of silencing the bot.
import type { Env } from '../types';
import { tgCallResult } from './render';
import { botToken, webhookSecretFor } from './token';

export const WEBHOOK_PATH = '/api/integrations/telegram/webhook';
const ALLOWED_UPDATES = ['message', 'callback_query'];
interface WebhookInfo { url?: string; pending_update_count?: number; last_error_date?: number; last_error_message?: string; allowed_updates?: string[] }
export type WebhookState = 'hosted' | 'ok' | 'repaired' | 'no_token' | 'no_url';

export const webhookUrl = (env: Env): string | null => (env.DASH_URL?.startsWith('https://') ? env.DASH_URL.replace(/\/+$/, '') + WEBHOOK_PATH : null);

export async function ensureWebhook(env: Env, o: { force?: boolean } = {}): Promise<WebhookState> {
  const token = await botToken(env);
  const url = webhookUrl(env);
  if (!token) return 'no_token';
  if (!url) return 'no_url';
  if (!o.force) {
    if (await hostSeen(env) > Date.now() - HOST_STALE_MS) return 'hosted'; // the bot host polls; a webhook would cut it off
    const i = (await tgCallResult<WebhookInfo>(env, 'getWebhookInfo', {}, { token })) ?? {};
    const rejected = /\b(401|403|404)\b/.test(i.last_error_message ?? '') && (i.last_error_date ?? 0) * 1000 > Date.now() - 20 * 60_000;
    if (i.url === url && !rejected) return 'ok';
  }
  await tgCallResult(env, 'setWebhook', { url, secret_token: await webhookSecretFor(token), allowed_updates: ALLOWED_UPDATES, max_connections: 20 }, { token });
  return 'repaired';
}

/* ---------------- bot host (bot-host/host.mjs): the owner's machine polls Telegram instead of the webhook ----------------
 * The host writes a heartbeat; when it goes quiet this Worker puts the webhook back, so the bot keeps answering. */
const HOST_KEY = 'bot_host_seen_at';
export const HOST_STALE_MS = 4 * 60_000;

/** Last heartbeat in ms; 0 = no host. */
export async function hostSeen(env: Env): Promise<number> {
  const r = await env.DB.prepare('SELECT value FROM platform_settings WHERE key = ?').bind(HOST_KEY).first<{ value: string | null }>();
  return r?.value ? Date.parse(r.value) || 0 : 0;
}
export async function hostBeat(env: Env): Promise<void> {
  const t = new Date().toISOString();
  await env.DB.prepare('INSERT INTO platform_settings (key, value, updated_at) VALUES (?1, ?2, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?2').bind(HOST_KEY, t).run();
}
export async function hostGone(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM platform_settings WHERE key = ?').bind(HOST_KEY).run();
}
/** Every minute (production): a host that stopped without saying goodbye is replaced by the webhook. */
export async function hostFailover(env: Env): Promise<'none' | 'alive' | WebhookState> {
  const seen = await hostSeen(env);
  if (!seen) return 'none';
  if (seen > Date.now() - HOST_STALE_MS) return 'alive';
  const r = await ensureWebhook(env, { force: true });
  if (r === 'repaired') await hostGone(env);
  return r;
}
