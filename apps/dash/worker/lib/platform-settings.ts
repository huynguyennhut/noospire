// OWNER: platform (0017). Runtime platform settings a SUPERADMIN edits in the admin plane (step-up, audited):
//   ai_api_key (secret)      platform Anthropic key; overrides the ANTHROPIC_API_KEY Worker secret when set
//   ai_use_gateway ('1'|'0') send the stored key through ANTHROPIC_BASE_URL (default: official API)
//   ai_provider              'anthropic' | 'nghimmo' | 'custom': where the stored key is sent (replaces ai_use_gateway)
//   ai_base_url, ai_model    address for 'custom' (https) and the model name that provider uses
//   mail_provider            'outbox' | 'resend'; overrides MAIL_PROVIDER
//   mail_from                sender, e.g. "NoosPire <no-reply@example.com>"; overrides MAIL_FROM
//   telegram_bot_token (secret) overrides the TELEGRAM_BOT_TOKEN Worker secret
//   resend_api_key (secret)  overrides RESEND_API_KEY
// Secrets: AES-GCM with DATA_KEY, AAD `platform:<key>`, write-only (only the last 4 chars are ever returned).
// Values are cached per isolate for 30 s, so the other Worker picks a change up within half a minute.
import type { Env } from './types';
import { decryptShared, encryptShared, requireDataKey } from './crypto';
import { now } from './util';

export const SECRET_SETTINGS = ['ai_api_key', 'resend_api_key', 'telegram_bot_token'] as const;
export const PLAIN_SETTINGS = ['ai_use_gateway', 'ai_provider', 'ai_base_url', 'ai_model', 'mail_provider', 'mail_from'] as const;
export const AI_PROVIDERS = ['anthropic', 'nghimmo', 'custom'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];
export const NGHIMMO_BASE_URL = 'https://api.nghimmo.com';
export type SecretSetting = (typeof SECRET_SETTINGS)[number];
export type PlainSetting = (typeof PLAIN_SETTINGS)[number];
export type SettingKey = SecretSetting | PlainSetting;

interface Row { key: string; value: string | null; ciphertext: string | null; hint: string | null; updated_by: string | null; updated_at: string }
interface Resolved { plain: Partial<Record<PlainSetting, string>>; secret: Partial<Record<SecretSetting, string>>; rows: Row[] }

const TTL_MS = 30_000;
let cache: { at: number; v: Resolved } | null = null;
export const invalidatePlatformSettings = () => { cache = null; };

async function load(env: Env): Promise<Resolved> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.v;
  let rows: Row[] = [];
  try { rows = (await env.DB.prepare('SELECT key, value, ciphertext, hint, updated_by, updated_at FROM platform_settings').all<Row>()).results; }
  catch { rows = []; } // table missing before 0017 is applied
  const v: Resolved = { plain: {}, secret: {}, rows };
  for (const r of rows) {
    if ((PLAIN_SETTINGS as readonly string[]).includes(r.key) && r.value != null) v.plain[r.key as PlainSetting] = r.value;
    if ((SECRET_SETTINGS as readonly string[]).includes(r.key) && r.ciphertext && env.DATA_KEY) {
      try { v.secret[r.key as SecretSetting] = await decryptShared(env, r.ciphertext, `platform:${r.key}`); } catch { /* unreadable: ignored */ }
    }
  }
  cache = { at: Date.now(), v };
  return v;
}

/** One stored secret in clear, for the module that uses it (never returned to a client). */
export const storedSecret = async (env: Env, key: SecretSetting): Promise<string | undefined> => (await load(env)).secret[key];

/** env with stored platform settings applied (stored values win over Worker vars/secrets). */
export async function effectiveEnv(env: Env): Promise<Env> {
  const s = await load(env);
  const out: Env = { ...env };
  if (s.secret.ai_api_key) {
    out.ANTHROPIC_API_KEY = s.secret.ai_api_key;
    const p = s.plain.ai_provider;
    if (p === 'nghimmo') out.ANTHROPIC_BASE_URL = NGHIMMO_BASE_URL;
    else if (p === 'custom') out.ANTHROPIC_BASE_URL = s.plain.ai_base_url || 'missing';
    else if (p === 'anthropic' || s.plain.ai_use_gateway !== '1') out.ANTHROPIC_BASE_URL = undefined;
    if (s.plain.ai_model) out.AI_MODEL = s.plain.ai_model;
  }
  if (s.plain.mail_provider) out.MAIL_PROVIDER = s.plain.mail_provider;
  if (s.plain.mail_from) out.MAIL_FROM = s.plain.mail_from;
  if (s.secret.resend_api_key) out.RESEND_API_KEY = s.secret.resend_api_key;
  return out;
}

/** Admin view: no secret values, only whether set + last 4 chars + where the effective value comes from. */
export async function settingsView(env: Env) {
  invalidatePlatformSettings();
  const s = await load(env);
  const row = (k: SettingKey) => s.rows.find((r) => r.key === k);
  const secret = (k: SecretSetting, envVal: string | undefined) => {
    const r = row(k);
    const stored = !!(r?.ciphertext);
    return { set: stored || !!envVal?.trim(), source: stored ? 'STORED' : envVal?.trim() ? 'WORKER_SECRET' : null,
      hint: stored ? r!.hint : null, readable: stored ? !!s.secret[k] : null, updated_at: r?.updated_at ?? null, updated_by: r?.updated_by ?? null };
  };
  const e = await effectiveEnv(env);
  // The admin Worker cannot read the tenant Worker's secrets: show the last successful platform-key call instead.
  const lastOk = await env.DB.prepare(`SELECT MAX(created_at) AS at FROM ai_usage WHERE key_source = 'PLATFORM' AND outcome = 'OK'`).first<{ at: string | null }>().catch(() => null);
  const aiKey = secret('ai_api_key', env.ANTHROPIC_API_KEY);
  if (!aiKey.set && lastOk?.at) Object.assign(aiKey, { set: true, source: 'TENANT_WORKER_SECRET' });
  return {
    ai: { api_key: aiKey, last_platform_ok_at: lastOk?.at ?? null, provider: (s.plain.ai_provider ?? (s.plain.ai_use_gateway === '1' ? 'custom' : 'anthropic')) as AiProvider, base_url: s.plain.ai_base_url ?? null, model: s.plain.ai_model ?? null,
      use_gateway: s.plain.ai_use_gateway === '1', gateway_configured: !!env.ANTHROPIC_BASE_URL?.trim() },
    mail: {
      provider: (e.MAIL_PROVIDER || 'outbox').toLowerCase(), provider_source: s.plain.mail_provider ? 'STORED' : env.MAIL_PROVIDER ? 'WORKER_VAR' : 'DEFAULT',
      from: e.MAIL_FROM || null, resend_api_key: secret('resend_api_key', env.RESEND_API_KEY),
    },
    telegram: { token: secret('telegram_bot_token', env.TELEGRAM_BOT_TOKEN) },
    data_key: !!env.DATA_KEY,
  };
}

export async function setPlatformSetting(env: Env, key: SettingKey, value: string | null, userId: string): Promise<void> {
  const t = now();
  if (value === null) {
    await env.DB.prepare('DELETE FROM platform_settings WHERE key = ?').bind(key).run();
  } else if ((SECRET_SETTINGS as readonly string[]).includes(key)) {
    requireDataKey(env);
    const ct = await encryptShared(env, value, `platform:${key}`);
    await env.DB.prepare(`INSERT INTO platform_settings (key, value, ciphertext, hint, updated_by, updated_at) VALUES (?, NULL, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = NULL, ciphertext = excluded.ciphertext, hint = excluded.hint, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .bind(key, ct, value.slice(-4), userId, t).run();
  } else {
    await env.DB.prepare(`INSERT INTO platform_settings (key, value, ciphertext, hint, updated_by, updated_at) VALUES (?, ?, NULL, NULL, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, ciphertext = NULL, hint = NULL, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .bind(key, value, userId, t).run();
  }
  invalidatePlatformSettings();
}
