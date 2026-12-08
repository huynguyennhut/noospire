// OWNER: identity. Minimal WebAuthn (Level 2) relying party on WebCrypto — no dependencies.
// Registration: attestation formats 'none' and 'packed' (self attestation verified; an x5c chain
// is not trusted or used — we request attestation 'none' and make no trust decision from it).
// Assertion: ES256 (COSE -7, P-256) and RS256 (COSE -257). Checks clientDataJSON type /
// challenge / origin, rpIdHash, flags UP + UV, and a monotonic signCount.
import { b64urlDecode, b64urlEncode, sha256Bytes } from './crypto';

/* ---------- Tiny CBOR decoder (RFC 8949 subset: ints, bytes, text, arrays, maps, simple) ---------- */
export type Cbor = number | bigint | string | boolean | null | undefined | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

export function decodeCbor(buf: Uint8Array, start = 0): { value: Cbor; end: number } {
  let pos = start;
  const need = (n: number) => { if (pos + n > buf.length) throw new Error('cbor: truncated'); };
  const readLen = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) { need(1); return buf[pos++]; }
    if (info === 25) { need(2); const v = (buf[pos] << 8) | buf[pos + 1]; pos += 2; return v; }
    if (info === 26) { need(4); const v = ((buf[pos] << 24) >>> 0) + (buf[pos + 1] << 16) + (buf[pos + 2] << 8) + buf[pos + 3]; pos += 4; return v; }
    if (info === 27) {
      need(8);
      let v = 0;
      for (let i = 0; i < 8; i++) v = v * 256 + buf[pos + i];
      pos += 8;
      if (!Number.isSafeInteger(v)) throw new Error('cbor: integer too large');
      return v;
    }
    throw new Error('cbor: indefinite lengths are not supported');
  };
  const item = (depth: number): Cbor => {
    if (depth > 16) throw new Error('cbor: too deep');
    need(1);
    const b = buf[pos++];
    const major = b >> 5, info = b & 31;
    switch (major) {
      case 0: return readLen(info);
      case 1: return -1 - readLen(info);
      case 2: { const n = readLen(info); need(n); const v = buf.slice(pos, pos + n); pos += n; return v; }
      case 3: { const n = readLen(info); need(n); const v = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(pos, pos + n)); pos += n; return v; }
      case 4: { const n = readLen(info); if (n > 1024) throw new Error('cbor: array too long'); const a: Cbor[] = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: {
        const n = readLen(info);
        if (n > 1024) throw new Error('cbor: map too long');
        const m = new Map<Cbor, Cbor>();
        for (let i = 0; i < n; i++) { const k = item(depth + 1); m.set(k, item(depth + 1)); }
        return m;
      }
      case 6: readLen(info); return item(depth + 1); // tag: ignore, return the tagged item
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new Error('cbor: unsupported simple/float');
      default: throw new Error('cbor: bad major type');
    }
  };
  const value = item(0);
  return { value, end: pos };
}

/* ---------- COSE keys ---------- */
export type CoseAlg = -7 | -257;

async function importCose(coseBytes: Uint8Array): Promise<{ key: CryptoKey; alg: CoseAlg }> {
  const { value } = decodeCbor(coseBytes);
  if (!(value instanceof Map)) throw new Error('cose: not a map');
  const kty = value.get(1), alg = value.get(3);
  if (kty === 2 && alg === -7) {
    const crv = value.get(-1), x = value.get(-2), y = value.get(-3);
    if (crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) throw new Error('cose: bad EC2 key');
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: b64urlEncode(x), y: b64urlEncode(y), ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return { key, alg: -7 };
  }
  if (kty === 3 && alg === -257) {
    const n = value.get(-1), e = value.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length < 256) throw new Error('cose: bad RSA key');
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: b64urlEncode(n), e: b64urlEncode(e), alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return { key, alg: -257 };
  }
  throw new Error('cose: unsupported key type/algorithm');
}

/** DER ECDSA-Sig-Value → raw r||s (64 bytes) as WebCrypto expects. */
function derToRaw(der: Uint8Array): Uint8Array {
  let p = 0;
  if (der[p++] !== 0x30) throw new Error('sig: not a sequence');
  let len = der[p++];
  if (len & 0x80) p += len & 0x7f; // long form (not expected for P-256)
  const readInt = () => {
    if (der[p++] !== 0x02) throw new Error('sig: not an integer');
    const l = der[p++];
    let v = der.subarray(p, p + l); p += l;
    while (v.length > 32 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32) throw new Error('sig: integer too long');
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out;
  };
  const r = readInt(), s = readInt();
  void len;
  const raw = new Uint8Array(64); raw.set(r, 0); raw.set(s, 32); return raw;
}

async function verifySig(key: CryptoKey, alg: CoseAlg, sig: Uint8Array, data: Uint8Array): Promise<boolean> {
  try {
    if (alg === -7) return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(sig) as BufferSource, data as BufferSource);
    return await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, sig as BufferSource, data as BufferSource);
  } catch { return false; }
}

/* ---------- Authenticator data ---------- */
export const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_AT = 0x40, FLAG_ED = 0x80;

interface AuthData { rpIdHash: Uint8Array; flags: number; signCount: number; credId?: Uint8Array; cosePublicKey?: Uint8Array }

function parseAuthData(ad: Uint8Array): AuthData {
  if (ad.length < 37) throw new Error('authData too short');
  const rpIdHash = ad.subarray(0, 32), flags = ad[32];
  const signCount = ((ad[33] << 24) >>> 0) + (ad[34] << 16) + (ad[35] << 8) + ad[36];
  const out: AuthData = { rpIdHash, flags, signCount };
  if (flags & FLAG_AT) {
    let p = 37 + 16; // aaguid
    if (ad.length < p + 2) throw new Error('authData: no credential');
    const idLen = (ad[p] << 8) | ad[p + 1]; p += 2;
    if (idLen > 1023 || ad.length < p + idLen) throw new Error('authData: bad credential id');
    out.credId = ad.slice(p, p + idLen); p += idLen;
    const { end } = decodeCbor(ad, p);
    out.cosePublicKey = ad.slice(p, end);
    if (end !== ad.length && !(flags & FLAG_ED)) throw new Error('authData: trailing bytes');
  }
  return out;
}

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export interface RpConfig { rpId: string; origin: string }

function checkClientData(clientDataJSON: Uint8Array, type: string, challenge: string, rp: RpConfig): void {
  let cd: { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };
  try { cd = JSON.parse(new TextDecoder().decode(clientDataJSON)); } catch { throw new Error('clientData: not JSON'); }
  if (cd.type !== type) throw new Error('clientData: wrong type');
  if (cd.challenge !== challenge) throw new Error('clientData: challenge mismatch');
  if (cd.origin !== rp.origin) throw new Error('clientData: origin mismatch');
  if (cd.crossOrigin === true) throw new Error('clientData: cross-origin');
}

async function checkAuthData(ad: AuthData, rp: RpConfig): Promise<void> {
  if (!eq(ad.rpIdHash, await sha256Bytes(rp.rpId))) throw new Error('authData: rpIdHash mismatch');
  if (!(ad.flags & FLAG_UP)) throw new Error('authData: user not present');
  if (!(ad.flags & FLAG_UV)) throw new Error('authData: user not verified');
}

/* ---------- Registration ---------- */
export interface RegistrationInput { id: string; rawId?: string; response: { clientDataJSON: string; attestationObject: string } }
export interface VerifiedRegistration { credentialId: string; publicKey: string; alg: CoseAlg; signCount: number; fmt: string }

export async function verifyRegistration(inp: RegistrationInput, expectedChallenge: string, rp: RpConfig): Promise<VerifiedRegistration> {
  const clientDataJSON = b64urlDecode(inp.response.clientDataJSON);
  checkClientData(clientDataJSON, 'webauthn.create', expectedChallenge, rp);
  const { value: att } = decodeCbor(b64urlDecode(inp.response.attestationObject));
  if (!(att instanceof Map)) throw new Error('attestation: not a map');
  const fmt = att.get('fmt'), attStmt = att.get('attStmt'), authDataBytes = att.get('authData');
  if (typeof fmt !== 'string' || !(attStmt instanceof Map) || !(authDataBytes instanceof Uint8Array)) throw new Error('attestation: malformed');
  const ad = parseAuthData(authDataBytes);
  await checkAuthData(ad, rp);
  if (!ad.credId || !ad.cosePublicKey) throw new Error('attestation: no attested credential');
  const credentialId = b64urlEncode(ad.credId);
  if (inp.id !== credentialId || (inp.rawId && inp.rawId !== credentialId)) throw new Error('attestation: credential id mismatch');
  const { key, alg } = await importCose(ad.cosePublicKey);

  if (fmt === 'none') {
    if (attStmt.size !== 0) throw new Error('attestation: none with statement');
  } else if (fmt === 'packed') {
    const sAlg = attStmt.get('alg'), sig = attStmt.get('sig');
    if (typeof sAlg !== 'number' || !(sig instanceof Uint8Array)) throw new Error('attestation: packed malformed');
    if (!attStmt.has('x5c')) {
      // Self attestation: signed by the credential key itself over authData || sha256(clientDataJSON).
      if (sAlg !== alg) throw new Error('attestation: alg mismatch');
      const data = concat(authDataBytes, await sha256Bytes(clientDataJSON));
      if (!(await verifySig(key, alg, sig, data))) throw new Error('attestation: bad self signature');
    }
    // x5c (full) attestation: not trusted, not used for any decision (equivalent to 'none').
  } else {
    throw new Error(`attestation: unsupported format ${fmt}`);
  }
  return { credentialId, publicKey: b64urlEncode(ad.cosePublicKey), alg, signCount: ad.signCount, fmt };
}

/* ---------- Assertion ---------- */
export interface AssertionInput { id: string; rawId?: string; response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null } }

/** Verifies an assertion against the stored COSE key and counter. Returns the new signCount. */
export async function verifyAssertion(inp: AssertionInput, expectedChallenge: string, rp: RpConfig, stored: { publicKey: string; counter: number }): Promise<{ signCount: number }> {
  const clientDataJSON = b64urlDecode(inp.response.clientDataJSON);
  checkClientData(clientDataJSON, 'webauthn.get', expectedChallenge, rp);
  const authDataBytes = b64urlDecode(inp.response.authenticatorData);
  const ad = parseAuthData(authDataBytes);
  await checkAuthData(ad, rp);
  const { key, alg } = await importCose(b64urlDecode(stored.publicKey));
  const data = concat(authDataBytes, await sha256Bytes(clientDataJSON));
  if (!(await verifySig(key, alg, b64urlDecode(inp.response.signature), data))) throw new Error('assertion: bad signature');
  // Monotonic counter (authenticators that always report 0 are allowed while both are 0).
  if ((ad.signCount !== 0 || stored.counter !== 0) && ad.signCount <= stored.counter) throw new Error('assertion: signCount did not increase (possible clone)');
  return { signCount: ad.signCount };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const o = new Uint8Array(a.length + b.length); o.set(a, 0); o.set(b, a.length); return o;
}

export const newChallenge = () => b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));

/** RP id + origin: from ADMIN_URL/DASH_URL when configured, else the request's own origin. */
export function rpFrom(configuredUrl: string | undefined, requestUrl: string): RpConfig {
  const u = new URL(configuredUrl || requestUrl);
  return { rpId: u.hostname, origin: u.origin };
}
