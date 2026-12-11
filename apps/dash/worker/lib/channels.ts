// OWNER: monitoring/notifications (S5). Outbound notification channels.
//
// Destinations:
//   EMAIL    → mail_outbox (the existing outbox; MAIL_PROVIDER=resend also posts to Resend). Recipients are
//              always current org members (never free-form addresses), so a tenant cannot mail third parties.
//   TELEGRAM → https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/sendMessage to a chat linked by `/start <code>`.
//   WEBHOOK  → generic JSON POST, HMAC-SHA256 signed (X-NoosPire-Signature: t=<unix>,v1=<hex>; signed string
//              "<t>.<raw body>"), secret supplied by the tenant and stored encrypted.
//   SLACK / TEAMS / DISCORD → incoming-webhook payloads; destination hosts restricted to the vendor's domains.
//
// SSRF: lib/net.ts safeFetch only does GET/HEAD, so POSTs go through `safePost` below, built from the same
// primitives: https only, default port, no userinfo, public DNS name (IP literals refused), every A/AAAA answer
// public (DoH), allowHosts = exactly the configured host, redirects are NEVER followed (a 3xx is a failure),
// 10 s timeout, response body capped at 4 KiB and discarded. Same residual DNS-rebinding risk as safeFetch.
import type { Env } from './types';
import { UnsafeTargetError, assertPublicHostname, assertResolvesPublic, dohResolve, normalizeHost, type Resolver } from './net';
import { decryptShared, encryptShared } from './crypto';
import { redact } from './redact';
import { id as newId, now } from './util';

export type ChannelKind = 'EMAIL' | 'TELEGRAM' | 'WEBHOOK' | 'SLACK' | 'TEAMS' | 'DISCORD';
export const CHANNEL_KINDS: ChannelKind[] = ['EMAIL', 'TELEGRAM', 'WEBHOOK', 'SLACK', 'TEAMS', 'DISCORD'];
export const URL_KINDS = new Set<ChannelKind>(['WEBHOOK', 'SLACK', 'TEAMS', 'DISCORD']);
export const TELEGRAM_API_HOST = 'api.telegram.org';

/** Network dependencies; tests may replace them (FakeNet already intercepts global fetch). */
export const channelNet: { resolve: Resolver; fetchImpl?: typeof fetch } = { resolve: dohResolve };

export class ChannelError extends Error {
  constructor(public code: string, message: string, public retryable: boolean) { super(message); }
}

export interface ChannelSecret { url?: string; secret?: string; chat_id?: string }
export interface ChannelRow {
  id: string; org_id: string; kind: ChannelKind; name: string; status: string; config: string; secret_enc: string | null;
  kinds: string; min_severity: string; mode: string; digest_hour: number; quiet_start: number | null; quiet_end: number | null;
  timezone: string; failure_count: number; last_error: string | null; last_success_at: string | null; last_digest_day: string | null;
  retry_after: string | null; disabled_reason: string | null; created_by: string | null; created_at: string; updated_at: string;
}
export interface ChannelConfig { host?: string; recipients?: 'ADMINS' | 'MEMBERS' | string[]; chat_title?: string; chat_type?: string; locale?: 'vi' | 'en' }

/* ---------------- secrets (write-only) ---------------- */
const aad = (channelId: string) => `notification_channel:${channelId}`;
export const sealSecret = (env: Env, channelId: string, s: ChannelSecret) => encryptShared(env, JSON.stringify(s), aad(channelId));
export async function openSecret(env: Env, ch: Pick<ChannelRow, 'id' | 'secret_enc'>): Promise<ChannelSecret> {
  if (!ch.secret_enc) return {};
  try { return JSON.parse(await decryptShared(env, ch.secret_enc, aad(ch.id))) as ChannelSecret; } catch {
    throw new ChannelError('secret_unreadable', 'Channel secret cannot be decrypted (DATA_KEY rotated?)', false);
  }
}

/* ---------------- destination validation ---------------- */
const HOST_RULES: Partial<Record<ChannelKind, { hosts?: string[]; suffixes?: string[]; path?: RegExp }>> = {
  SLACK: { hosts: ['hooks.slack.com'], path: /^\/(services|workflows|triggers)\// },
  DISCORD: { hosts: ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'], path: /^\/api\/webhooks\// },
  TEAMS: { suffixes: ['.webhook.office.com', '.logic.azure.com', '.environment.api.powerplatform.com'] },
};

/**
 * Validates a tenant-supplied webhook URL. Syntax + vendor host rules always; with `checkDns` also requires
 * every A/AAAA answer to be public. Returns the normalized URL and host (the host becomes the only allowHost).
 */
export async function validateDestination(kind: ChannelKind, raw: string, checkDns = true): Promise<{ url: string; host: string }> {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new UnsafeTargetError('bad_url', 'Invalid URL'); }
  if (raw.length > 2048) throw new UnsafeTargetError('bad_url', 'URL too long');
  if (u.protocol !== 'https:') throw new UnsafeTargetError('scheme', 'Only https:// webhook URLs are allowed');
  if (u.username || u.password) throw new UnsafeTargetError('userinfo', 'Credentials in URL are not allowed');
  if (u.port && u.port !== '443') throw new UnsafeTargetError('port', 'Only the default HTTPS port is allowed');
  const host = assertPublicHostname(u.hostname);
  const rule = HOST_RULES[kind];
  if (rule) {
    const okHost = (rule.hosts ?? []).includes(host) || (rule.suffixes ?? []).some((s) => host.endsWith(s));
    if (!okHost) throw new UnsafeTargetError('vendor_host', `${kind} webhooks must point at the vendor's webhook host`);
    if (rule.path && !rule.path.test(u.pathname)) throw new UnsafeTargetError('vendor_path', `Not a ${kind} incoming-webhook URL`);
  }
  u.hash = '';
  if (checkDns) await assertResolvesPublic(host, channelNet.resolve);
  return { url: u.toString(), host };
}

/** SSRF-safe POST: exact host allow-list, public DNS answers, no redirects, small capped response. */
/** 0018: positive public-DNS checks for fixed platform hosts (api.telegram.org) are reused for 5 min per isolate and resolver. */
const dnsOk = new Map<string, { at: number; resolver: unknown }>();
const DNS_CACHE_MS = 5 * 60_000;

export async function safePost(url: string, body: string, o: { allowHosts: string[]; headers?: Record<string, string>; timeoutMs?: number; /** read up to N bytes of the response body */ readBody?: number; /** fixed platform host: cache the DNS check */ fixedHost?: boolean }): Promise<{ status: number; body?: string }> {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new UnsafeTargetError('scheme', 'Only https is allowed');
  if (u.username || u.password) throw new UnsafeTargetError('userinfo', 'Credentials in URL are not allowed');
  if (u.port && u.port !== '443') throw new UnsafeTargetError('port', 'Only the default port is allowed');
  const host = assertPublicHostname(u.hostname);
  if (!o.allowHosts.map(normalizeHost).includes(host)) throw new UnsafeTargetError('out_of_scope', `${host} is not the configured host`);
  const cached = o.fixedHost ? dnsOk.get(host) : undefined;
  if (!(cached && cached.resolver === channelNet.resolve && Date.now() - cached.at < DNS_CACHE_MS)) {
    await assertResolvesPublic(host, channelNet.resolve);
    if (o.fixedHost) dnsOk.set(host, { at: Date.now(), resolver: channelNet.resolve });
  }
  const f = channelNet.fetchImpl ?? fetch;
  const res = await f(u.toString(), {
    method: 'POST', redirect: 'manual', body,
    headers: { 'content-type': 'application/json', 'user-agent': 'NoosPire-Notifications/1.0', ...(o.headers ?? {}) },
    signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
  });
  if (o.readBody) {
    const buf = new Uint8Array(await res.arrayBuffer()).slice(0, o.readBody);
    return { status: res.status, body: new TextDecoder().decode(buf) };
  }
  try { await res.body?.cancel(); } catch { /* ignore */ }
  return { status: res.status };
}

function classify(e: unknown): ChannelError {
  if (e instanceof ChannelError) return e;
  if (e instanceof UnsafeTargetError) return new ChannelError(`unsafe_target:${e.code}`, e.message, false);
  const msg = e instanceof Error ? e.message : String(e);
  if (/timeout|abort/i.test(msg)) return new ChannelError('timeout', 'Destination timed out', true);
  if (/^doh_/.test(msg)) return new ChannelError('dns_error', 'DNS lookup failed', true);
  return new ChannelError('unreachable', 'Could not connect', true);
}

function statusError(status: number): ChannelError | null {
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400) return new ChannelError('redirect_refused', `HTTP ${status}: redirects are not followed`, false);
  if (status === 429 || status >= 500) return new ChannelError(`http_${status}`, `HTTP ${status}`, true);
  return new ChannelError(`http_${status}`, `HTTP ${status}`, false);
}

/* ---------------- message rendering ---------------- */
export interface OutMessage {
  kind: string; severity: string; title: string; title_en?: string | null; body?: string | null; link?: string | null;
  event_id?: string | null; created_at?: string; org_name?: string; test?: boolean;
  /** Additive (Telegram bot): the event's object, so personal Telegram chats get action buttons. */
  object_type?: string | null; object_id?: string | null; asset_id?: string | null;
  /** Digest: several items in one message. */
  items?: { kind: string; severity: string; title: string; title_en?: string | null; created_at: string }[];
}

const SEV_EMOJI: Record<string, string> = { CRITICAL: '[CRITICAL]', HIGH: '[HIGH]', MEDIUM: '[MEDIUM]', LOW: '[LOW]', INFO: '[INFO]' };

export function renderText(m: OutMessage, locale: 'vi' | 'en'): { subject: string; text: string } {
  const head = m.org_name ? `NoosPire · ${m.org_name}` : 'NoosPire';
  if (m.items) {
    const subject = locale === 'en' ? `${head}: daily digest (${m.items.length})` : `${head}: bản tin hằng ngày (${m.items.length})`;
    const lines = m.items.slice(0, 50).map((i) => `${SEV_EMOJI[i.severity] ?? ''} ${locale === 'en' && i.title_en ? i.title_en : i.title}`);
    const more = m.items.length > 50 ? [locale === 'en' ? `…and ${m.items.length - 50} more` : `…và ${m.items.length - 50} thông báo khác`] : [];
    return { subject, text: [subject, '', ...lines, ...more, ...(m.link ? ['', m.link] : [])].join('\n') };
  }
  const title = locale === 'en' && m.title_en ? m.title_en : m.title;
  const subject = `${SEV_EMOJI[m.severity] ?? ''} ${title}`.trim();
  const text = [`${head}`, subject, m.body ? `\n${m.body}` : '', m.link ? `\n${m.link}` : ''].filter(Boolean).join('\n');
  return { subject: `${head}: ${subject}`.slice(0, 250), text: text.slice(0, 3500) };
}

const TEAMS_COLOR: Record<string, string> = { CRITICAL: 'BE123C', HIGH: 'C2410C', MEDIUM: 'B45309', LOW: '047857', INFO: '0369A1' };

export async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
  return [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------------- email ---------------- */
async function memberEmails(env: Env, orgId: string, cfg: ChannelConfig): Promise<string[]> {
  const r = cfg.recipients ?? 'ADMINS';
  let rows: { email: string }[];
  if (Array.isArray(r)) {
    if (!r.length) return [];
    rows = (await env.DB.prepare(`SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = ? AND u.disabled_at IS NULL AND m.user_id IN (${r.map(() => '?').join(',')}) LIMIT 20`).bind(orgId, ...r).all<{ email: string }>()).results;
  } else {
    const roles = r === 'MEMBERS' ? ['OWNER', 'ADMIN', 'ANALYST', 'AUDITOR'] : ['OWNER', 'ADMIN'];
    rows = (await env.DB.prepare(`SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = ? AND u.disabled_at IS NULL AND m.role IN (${roles.map(() => '?').join(',')}) LIMIT 20`).bind(orgId, ...roles).all<{ email: string }>()).results;
  }
  return [...new Set(rows.map((x) => x.email))];
}

/** Writes mail_outbox rows; with MAIL_PROVIDER=resend also delivers them (mirrors lib/mailer.ts, free-form subject). */
async function deliverMail(env: Env, to: string[], subject: string, text: string): Promise<void> {
  if (!to.length) throw new ChannelError('no_recipients', 'No member email addresses to notify', false);
  const t = now();
  const ids = to.map(() => newId('mail'));
  await env.DB.batch(to.map((addr, i) => env.DB.prepare(
    `INSERT INTO mail_outbox (id, to_email, template, subject, body_text, status, created_at) VALUES (?,?, 'notification', ?,?, 'QUEUED', ?)`,
  ).bind(ids[i], addr, subject, text, t)));
  if ((env.MAIL_PROVIDER || 'outbox').toLowerCase() !== 'resend') return; // dev outbox: QUEUED rows are the delivery
  if (!env.RESEND_API_KEY) throw new ChannelError('mail_not_configured', 'RESEND_API_KEY missing', false);
  for (let i = 0; i < to.length; i++) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: env.MAIL_FROM || 'NoosPire <no-reply@noospire.invalid>', to: [to[i]], subject, text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new ChannelError(`mail_http_${res.status}`, `Mail provider HTTP ${res.status}`, res.status >= 500 || res.status === 429);
      await env.DB.prepare(`UPDATE mail_outbox SET status = 'SENT', sent_at = ? WHERE id = ?`).bind(now(), ids[i]).run();
    } catch (e) {
      const err = classify(e);
      await env.DB.prepare(`UPDATE mail_outbox SET status = 'FAILED', error = ? WHERE id = ?`).bind(redact(err.message, 300), ids[i]).run();
      throw err;
    }
  }
}

/* ---------------- Telegram ---------------- */
// Rendering + sending live in lib/telegram/render.ts (single helper: HTML escaping, ≤ 4096 chunks).
export async function telegramSend(env: Env, chatId: string, text: string, ch?: ChannelRow, m?: OutMessage): Promise<void> {
  const { esc, tgSend } = await import('./telegram/render');
  // Personal (user-bound) chats get the matching card's action buttons via the bot registry (tokens re-checked on press).
  const buttons = ch && m ? await (await import('./telegram/commands/notify-buttons')).notificationButtons(env, ch, m).catch(() => undefined) : undefined;
  await tgSend(env, chatId, esc(text), { buttons });
}

/* ---------------- send ---------------- */
/** Sends one message to one channel. Throws ChannelError (retryable or not). Never logs secrets. */
export async function sendToChannel(env: Env, ch: ChannelRow, m: OutMessage): Promise<void> {
  const cfg = JSON.parse(ch.config || '{}') as ChannelConfig;
  const locale: 'vi' | 'en' = cfg.locale === 'en' ? 'en' : 'vi';
  const { subject, text } = renderText(m, locale);
  try {
    if (ch.kind === 'EMAIL') return await deliverMail(env, await memberEmails(env, ch.org_id, cfg), subject, text);
    const sec = await openSecret(env, ch);
    if (ch.kind === 'TELEGRAM') {
      if (!sec.chat_id) throw new ChannelError('telegram_not_linked', 'Telegram chat is not linked yet', false);
      return await telegramSend(env, sec.chat_id, text, ch, m);
    }
    if (!sec.url) throw new ChannelError('no_destination', 'Webhook URL missing', false);
    const { url, host } = await validateDestination(ch.kind, sec.url, false); // re-validated on every send (DNS checked in safePost)
    let body: string;
    const headers: Record<string, string> = {};
    if (ch.kind === 'SLACK') body = JSON.stringify({ text });
    else if (ch.kind === 'DISCORD') body = JSON.stringify({ content: text.slice(0, 1900), allowed_mentions: { parse: [] } });
    else if (ch.kind === 'TEAMS') {
      body = JSON.stringify({ '@type': 'MessageCard', '@context': 'https://schema.org/extensions', summary: subject.slice(0, 200),
        themeColor: TEAMS_COLOR[m.severity] ?? '52525B', title: subject.slice(0, 250), text: text.replace(/\n/g, '\n\n').slice(0, 3500) });
    } else {
      const ts = Math.floor(Date.now() / 1000).toString();
      body = JSON.stringify({
        type: m.test ? 'noospire.test' : m.items ? 'noospire.digest' : 'noospire.event', event_id: m.event_id ?? null, kind: m.kind, severity: m.severity,
        title: m.title, title_en: m.title_en ?? null, body: m.body ?? null, link: m.link ?? null, created_at: m.created_at ?? now(),
        items: m.items ?? undefined,
      });
      headers['x-noospire-event'] = m.kind;
      headers['x-noospire-timestamp'] = ts;
      if (m.event_id) headers['x-noospire-delivery'] = m.event_id;
      if (sec.secret) headers['x-noospire-signature'] = `t=${ts},v1=${await hmacHex(sec.secret, `${ts}.${body}`)}`;
    }
    const r = await safePost(url, body, { allowHosts: [host], headers });
    const err = statusError(r.status);
    if (err) throw err;
  } catch (e) {
    throw classify(e);
  }
}
