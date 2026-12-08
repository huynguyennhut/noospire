// OWNER: identity. TOTP (RFC 6238 over RFC 4226 HOTP): HMAC-SHA-1, 30 s steps, 6 digits,
// accepted window ±1 step, and a replay guard (callers persist the last accepted step).
// Recovery codes: 10 single-use codes, stored as SHA-256 hashes only.
import { randomToken, sha256Hex } from './util';

export const TOTP_PERIOD = 30;
export const TOTP_DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Uint8Array<ArrayBuffer> {
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}

/** 160-bit secret, base32 (what authenticator apps expect). */
export const generateTotpSecret = () => base32Encode(crypto.getRandomValues(new Uint8Array(20)));

export async function hotp(secret: Uint8Array<ArrayBuffer>, counter: number): Promise<string> {
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 0xff; c = Math.floor(c / 256); }
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export const currentStep = (nowMs = Date.now()) => Math.floor(nowMs / 1000 / TOTP_PERIOD);

/**
 * Verifies a 6-digit code against steps (now-1, now, now+1). Returns the matched step, or null.
 * A match at a step ≤ lastStep is a replay and is refused.
 */
export async function verifyTotp(secretB32: string, code: string, lastStep: number | null, nowMs = Date.now()): Promise<number | null> {
  const c = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const secret = base32Decode(secretB32);
  const now = currentStep(nowMs);
  let matched: number | null = null;
  for (const step of [now - 1, now, now + 1]) {
    // Evaluate all candidates (no early exit) to keep timing independent of which step matched.
    const ok = (await hotp(secret, step)) === c;
    if (ok && matched === null) matched = step;
  }
  if (matched === null) return null;
  if (lastStep !== null && matched <= lastStep) return null;
  return matched;
}

export function otpauthUri(secretB32: string, account: string, issuer = 'NoosPire Admin'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const q = new URLSearchParams({ secret: secretB32, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD) });
  return `otpauth://totp/${label}?${q.toString()}`;
}

/* ---------- Recovery codes ---------- */
const normRecovery = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Ten codes like `k3m9p-x7q2t`; returns plaintext (show once) + hashes (store). */
export async function generateRecoveryCodes(n = 10): Promise<{ codes: string[]; hashes: string[] }> {
  const codes = Array.from({ length: n }, () => { const r = randomToken(10); return `${r.slice(0, 5)}-${r.slice(5)}`; });
  const hashes = await Promise.all(codes.map((c) => sha256Hex(`recovery:${normRecovery(c)}`)));
  return { codes, hashes };
}

export const hashRecoveryCode = (code: string) => sha256Hex(`recovery:${normRecovery(code)}`);
