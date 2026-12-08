// OWNER: identity. Config-driven OAuth 2.0 (authorization code + PKCE S256) for GitHub and Google.
// A provider is enabled only when both its client id and secret exist in env. The state, PKCE
// verifier and post-login path travel in a short-lived HttpOnly cookie signed with DATA_KEY (HMAC).
// Provider endpoints are fixed constants (never user-controlled).
import type { Env } from './types';
import { b64urlEncode, sha256Bytes, signValue, verifySignedValue } from './crypto';
import { safeEqual } from './util';

export type OAuthProvider = 'github' | 'google';
export const OAUTH_COOKIE = 'nd_oauth';
export const OAUTH_TTL_S = 600;

export function providerEnabled(env: Env, p: OAuthProvider): boolean {
  return p === 'github' ? !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) : !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}
export const providers = (env: Env) => ({ github: providerEnabled(env, 'github'), google: providerEnabled(env, 'google') });

const randomB64 = (n: number) => b64urlEncode(crypto.getRandomValues(new Uint8Array(n)));

interface FlowState { p: OAuthProvider; s: string; v: string; n: string; exp: number }

export async function startFlow(env: Env, p: OAuthProvider, redirectUri: string, next: string): Promise<{ url: string; cookie: string }> {
  const state = randomB64(24);
  const verifier = randomB64(48);
  const challenge = b64urlEncode(await sha256Bytes(verifier));
  const cookie = await signValue(env, JSON.stringify({ p, s: state, v: verifier, n: next, exp: Date.now() + OAUTH_TTL_S * 1000 } satisfies FlowState), 'oauth-flow');
  let url: URL;
  if (p === 'github') {
    url = new URL('https://github.com/login/oauth/authorize');
    url.search = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, redirect_uri: redirectUri, scope: 'read:user user:email', state,
      code_challenge: challenge, code_challenge_method: 'S256', allow_signup: 'false' }).toString();
  } else {
    url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile',
      state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account' }).toString();
  }
  return { url: url.toString(), cookie };
}

/** Validates the signed cookie against the provider + returned state. Returns verifier + next, or null. */
export async function checkFlow(env: Env, p: OAuthProvider, cookie: string | undefined, state: string | undefined): Promise<{ verifier: string; next: string } | null> {
  if (!cookie || !state) return null;
  const raw = await verifySignedValue(env, cookie, 'oauth-flow');
  if (!raw) return null;
  let f: FlowState;
  try { f = JSON.parse(raw) as FlowState; } catch { return null; }
  if (f.p !== p || f.exp < Date.now() || typeof f.s !== 'string' || !safeEqual(f.s, state)) return null;
  return { verifier: f.v, next: f.n };
}

export interface OAuthProfile { subject: string; email: string | null; emailVerified: boolean; name: string }

const UA = 'NoosPire-Dash-OAuth';

async function getJson<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`oauth: HTTP ${res.status} from ${new URL(url).hostname}`);
  return (await res.json()) as T;
}

/** Exchanges the code (with the PKCE verifier) and reads the provider profile. */
export async function fetchProfile(env: Env, p: OAuthProvider, code: string, verifier: string, redirectUri: string): Promise<OAuthProfile> {
  if (p === 'github') {
    const tok = await getJson<{ access_token?: string }>('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
      body: new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, client_secret: env.GITHUB_CLIENT_SECRET!, code, redirect_uri: redirectUri, code_verifier: verifier }),
    });
    if (!tok.access_token) throw new Error('oauth: no access token');
    const h = { authorization: `Bearer ${tok.access_token}`, accept: 'application/vnd.github+json', 'user-agent': UA };
    const user = await getJson<{ id: number; login: string; name?: string | null }>('https://api.github.com/user', { headers: h });
    const emails = await getJson<{ email: string; primary: boolean; verified: boolean }[]>('https://api.github.com/user/emails', { headers: h });
    const primary = emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified) ?? null;
    return { subject: String(user.id), email: primary?.email.toLowerCase() ?? null, emailVerified: !!primary, name: (user.name || user.login).slice(0, 100) };
  }
  const tok = await getJson<{ access_token?: string }>('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, code, redirect_uri: redirectUri,
      grant_type: 'authorization_code', code_verifier: verifier }),
  });
  if (!tok.access_token) throw new Error('oauth: no access token');
  const u = await getJson<{ sub: string; email?: string; email_verified?: boolean; name?: string }>('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { authorization: `Bearer ${tok.access_token}`, 'user-agent': UA },
  });
  return { subject: u.sub, email: u.email?.toLowerCase() ?? null, emailVerified: u.email_verified === true, name: (u.name || u.email || 'Google user').slice(0, 100) };
}
