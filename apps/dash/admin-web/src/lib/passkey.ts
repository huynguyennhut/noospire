// OWNER: identity. Browser side of admin passkeys: JSON (base64url) options ⇄ WebAuthn API.
import { api, ApiError } from './api';

const toBuf = (s: string): ArrayBuffer => {
  const b = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u.buffer;
};
const toB64u = (buf: ArrayBuffer | null): string | null => {
  if (!buf) return null;
  const u = new Uint8Array(buf);
  let s = '';
  for (const x of u) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const passkeySupported = () => typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials;

interface CredDesc { type: string; id: string; transports?: string[] }

function wrapErr(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const name = e instanceof DOMException ? e.name : '';
  throw new ApiError(400, name === 'NotAllowedError' || name === 'AbortError' ? 'passkey_cancelled' : 'passkey_invalid', String(e));
}

/** Registers a new passkey for the signed-in admin. */
export async function registerPasskey(name: string): Promise<void> {
  if (!passkeySupported()) throw new ApiError(400, 'passkey_unsupported', 'unsupported');
  const { publicKey: o } = await api<{ publicKey: any }>('/auth/passkey/register/options', { body: {} });
  let cred: PublicKeyCredential;
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        ...o,
        challenge: toBuf(o.challenge),
        user: { ...o.user, id: toBuf(o.user.id) },
        excludeCredentials: (o.excludeCredentials ?? []).map((c: CredDesc) => ({ ...c, id: toBuf(c.id) })),
      },
    })) as PublicKeyCredential;
  } catch (e) { wrapErr(e); }
  const res = cred.response as AuthenticatorAttestationResponse;
  await api('/auth/passkey/register/verify', {
    body: {
      id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, name: name.trim() || undefined,
      response: {
        clientDataJSON: toB64u(res.clientDataJSON), attestationObject: toB64u(res.attestationObject),
        transports: typeof res.getTransports === 'function' ? res.getTransports() : [],
      },
    },
  });
}

/** Passkey assertion: completes MFA for the current session, or signs in without one (discoverable). */
export async function passkeyLogin(): Promise<{ csrf?: string }> {
  if (!passkeySupported()) throw new ApiError(400, 'passkey_unsupported', 'unsupported');
  const { publicKey: o } = await api<{ publicKey: any }>('/auth/passkey/login/options', { body: {}, quiet401: true });
  let cred: PublicKeyCredential;
  try {
    cred = (await navigator.credentials.get({
      publicKey: { ...o, challenge: toBuf(o.challenge), allowCredentials: (o.allowCredentials ?? []).map((c: CredDesc) => ({ ...c, id: toBuf(c.id) })) },
    })) as PublicKeyCredential;
  } catch (e) { wrapErr(e); }
  const res = cred.response as AuthenticatorAssertionResponse;
  return api<{ csrf?: string }>('/auth/passkey/login/verify', {
    quiet401: true,
    body: {
      id: cred.id, rawId: toB64u(cred.rawId), type: cred.type,
      response: {
        clientDataJSON: toB64u(res.clientDataJSON), authenticatorData: toB64u(res.authenticatorData),
        signature: toB64u(res.signature), userHandle: toB64u(res.userHandle),
      },
    },
  });
}
