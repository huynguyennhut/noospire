// Small primitives: ids, time, hashing, JSON columns.
const B32 = 'abcdefghijkmnpqrstuvwxyz23456789';

export function randomToken(len = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = '';
  for (const b of bytes) s += B32[b % B32.length];
  return s;
}

/** Prefixed id, e.g. id('ast') -> 'ast_k3m9…'. */
export const id = (prefix: string) => `${prefix}_${randomToken(20)}`;

export const now = () => new Date().toISOString();
export const addHours = (iso: string, h: number) => new Date(new Date(iso).getTime() + h * 3600_000).toISOString();
export const addDays = (iso: string, d: number) => addHours(iso, d * 24);

export async function sha256Hex(input: string | ArrayBuffer): Promise<string> {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string compare. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

export function slugify(name: string): string {
  const s = name.normalize('NFKD').replace(/đ/gi, 'd').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (s || 'org').slice(0, 48);
}

/* ---- Additive (core agent): list pagination `?page=1&size=25` (size ≤ 100). ---- */
export function pageParams(query: (k: string) => string | undefined, defSize = 25): { page: number; size: number; offset: number } {
  const page = Math.max(1, Math.floor(Number(query('page')) || 1));
  const size = Math.min(100, Math.max(1, Math.floor(Number(query('size')) || defSize)));
  return { page, size, offset: (page - 1) * size };
}
