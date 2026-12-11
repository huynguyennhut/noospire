// OWNER: identity. AES-GCM encryption of sensitive columns + HMAC signing, keyed by the DATA_KEY
// secret (base64, 32 bytes). Sub-keys are derived with HKDF so the same secret never serves two
// algorithms directly. Without DATA_KEY callers must refuse with 503 `data_key_missing`.
import { HttpError } from './errors';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) throw new Error('bad base64url');
  const b = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const pad = b + '='.repeat((4 - (b.length % 4)) % 4);
  return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0));
}

/** Raw DATA_KEY bytes, or null when the secret is missing or malformed (must be 32 bytes). */
function rawDataKey(env: { DATA_KEY?: string }): Uint8Array<ArrayBuffer> | null {
  const k = env.DATA_KEY?.trim();
  if (!k) return null;
  try {
    const bytes = Uint8Array.from(atob(k.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    return bytes.length === 32 ? bytes : null;
  } catch { return null; }
}

export const hasDataKey = (env: { DATA_KEY?: string }) => rawDataKey(env) !== null;

export function requireDataKey(env: { DATA_KEY?: string }): void {
  if (!hasDataKey(env)) throw new HttpError(503, 'data_key_missing', 'DATA_KEY secret is not configured');
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function derive(env: { DATA_KEY?: string }, label: string, alg: 'AES-GCM' | 'HMAC'): Promise<CryptoKey> {
  const raw = rawDataKey(env);
  if (!raw) throw new HttpError(503, 'data_key_missing', 'DATA_KEY secret is not configured');
  const cacheKey = `${env.DATA_KEY}|${label}`;
  let p = keyCache.get(cacheKey);
  if (!p) {
    p = (async () => {
      const ikm = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
      const params = { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('noospire-data-key-v1'), info: enc.encode(label) };
      return alg === 'AES-GCM'
        ? crypto.subtle.deriveKey(params, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
        : crypto.subtle.deriveKey(params, ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
    })();
    keyCache.set(cacheKey, p);
  }
  return p;
}

/** Encrypts a string → `v1.<iv>.<ciphertext>` (base64url). `aad` binds the value to its row/column. */
export async function encryptString(env: { DATA_KEY?: string }, plaintext: string, aad = ''): Promise<string> {
  const key = await derive(env, 'aes-gcm:columns', 'AES-GCM');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return `v1.${b64urlEncode(iv)}.${b64urlEncode(ct)}`;
}

/**
 * Values both Workers must read (Telegram chat ids, platform settings). The tenant and admin Workers have different
 * DATA_KEYs, so these use DATA_KEY_SHARED when it is set; values sealed earlier with DATA_KEY stay readable.
 */
const sharedKey = (env: { DATA_KEY?: string; DATA_KEY_SHARED?: string }) => ({ DATA_KEY: env.DATA_KEY_SHARED?.trim() || env.DATA_KEY });
export const encryptShared = (env: { DATA_KEY?: string; DATA_KEY_SHARED?: string }, plaintext: string, aad = '') => encryptString(sharedKey(env), plaintext, aad);
export async function decryptShared(env: { DATA_KEY?: string; DATA_KEY_SHARED?: string }, payload: string, aad = ''): Promise<string> {
  try { return await decryptString(sharedKey(env), payload, aad); }
  catch (e) { if (!env.DATA_KEY_SHARED?.trim()) throw e; return decryptString(env, payload, aad); }
}

export async function decryptString(env: { DATA_KEY?: string }, payload: string, aad = ''): Promise<string> {
  const [v, iv, ct] = payload.split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('bad ciphertext');
  const key = await derive(env, 'aes-gcm:columns', 'AES-GCM');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64urlDecode(iv), additionalData: enc.encode(aad) }, key, b64urlDecode(ct));
  return dec.decode(pt);
}

/** `<payload b64url>.<hmac b64url>` — integrity only (the payload is readable). */
export async function signValue(env: { DATA_KEY?: string }, payload: string, purpose: string): Promise<string> {
  const key = await derive(env, `hmac:${purpose}`, 'HMAC');
  const body = b64urlEncode(enc.encode(payload));
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(body));
  return `${body}.${b64urlEncode(mac)}`;
}

/** Returns the payload when the signature is valid, else null (constant-time verify by WebCrypto). */
export async function verifySignedValue(env: { DATA_KEY?: string }, signed: string, purpose: string): Promise<string | null> {
  const i = signed.lastIndexOf('.');
  if (i <= 0) return null;
  const body = signed.slice(0, i);
  try {
    const key = await derive(env, `hmac:${purpose}`, 'HMAC');
    const ok = await crypto.subtle.verify('HMAC', key, b64urlDecode(signed.slice(i + 1)), enc.encode(body));
    return ok ? dec.decode(b64urlDecode(body)) : null;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return null;
  }
}

export async function sha256Bytes(data: Uint8Array | ArrayBuffer | string): Promise<Uint8Array> {
  const d = typeof data === 'string' ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', d as BufferSource));
}
