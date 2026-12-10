// Bot identity: which token the platform bot uses and the webhook secret derived from it.
// The token is the one a SUPERADMIN stored in the admin plane (platform_settings), else the Worker secret.
// The webhook secret is HMAC(token): every Worker that holds the token derives the same value, so the secret
// Telegram sends and the one the webhook expects can never drift apart (the cause of the 2026-12-10 outage).
import type { Env } from '../types';
import { storedSecret } from '../platform-settings';

export const BOT_TOKEN_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,60}$/;

export async function botToken(env: Env): Promise<string | null> {
  return (await storedSecret(env, 'telegram_bot_token'))?.trim() || env.TELEGRAM_BOT_TOKEN?.trim() || null;
}

const enc = new TextEncoder();
export async function hmacHex(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(text)))].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export const webhookSecretFor = (token: string) => hmacHex(token, 'noospire:telegram-webhook:v1');
