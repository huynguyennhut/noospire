// SSRF-safe fetch for intelligence feeds (owner: intel agent).
// Same policy as lib/net.ts safeFetch (https only, default port, exact host allow-list on every hop, DNS answers
// must be public, manual redirects, timeout) plus what feeds need: POST JSON bodies (OSV querybatch),
// conditional requests (If-None-Match / If-Modified-Since → 304) and a HARD size cap (oversized = error,
// never a silently truncated JSON document).
import { assertPublicHostname, assertResolvesPublic, dohResolve, normalizeHost, UnsafeTargetError, type Resolver } from './net';

/** Exact feed hosts. Nothing else is ever contacted by the intel module. */
export const FEED_HOSTS = {
  kev: 'www.cisa.gov',
  epss: 'api.first.org',
  osv: 'api.osv.dev',
  nvd: 'services.nvd.nist.gov',
} as const;

export class FeedError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export interface FeedFetchOptions {
  allowHosts: string[];
  method?: 'GET' | 'POST';
  json?: unknown;
  headers?: Record<string, string>;
  etag?: string | null;
  lastModified?: string | null;
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  resolve?: Resolver;
  /** Memo of hosts already checked in this sync run (saves DoH subrequests). */
  checked?: Set<string>;
}

export interface FeedResponse { status: number; notModified: boolean; text: string; etag: string | null; lastModified: string | null; url: string }

export async function feedFetch(input: string, o: FeedFetchOptions): Promise<FeedResponse> {
  const allow = new Set(o.allowHosts.map(normalizeHost));
  const resolve = o.resolve ?? dohResolve;
  let url = input;
  for (let i = 0; i <= (o.maxRedirects ?? 3); i++) {
    const u = new URL(url);
    if (u.protocol !== 'https:') throw new UnsafeTargetError('scheme', 'Feeds are fetched over https only');
    if (u.username || u.password) throw new UnsafeTargetError('userinfo', 'Credentials in URL are not allowed');
    if (u.port && u.port !== '443') throw new UnsafeTargetError('port', 'Only the default port is allowed');
    const host = assertPublicHostname(u.hostname);
    if (!allow.has(host)) throw new UnsafeTargetError('out_of_scope', `${host} is not an allowed feed host`);
    if (!o.checked?.has(host)) { await assertResolvesPublic(host, resolve); o.checked?.add(host); }
    const headers: Record<string, string> = { 'user-agent': 'NoosPire-Intel/1.0', accept: 'application/json', ...(o.headers ?? {}) };
    if (o.etag) headers['if-none-match'] = o.etag;
    if (o.lastModified) headers['if-modified-since'] = o.lastModified;
    let body: string | undefined;
    if (o.json !== undefined) { body = JSON.stringify(o.json); headers['content-type'] = 'application/json'; }
    const res = await fetch(u.toString(), { method: o.method ?? 'GET', headers, body, redirect: 'manual', signal: AbortSignal.timeout(o.timeoutMs ?? 20_000) });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && res.status !== 304 && loc) {
      await res.body?.cancel();
      url = new URL(loc, u).toString();
      continue;
    }
    const etag = res.headers.get('etag');
    const lastModified = res.headers.get('last-modified');
    if (res.status === 304) { await res.body?.cancel(); return { status: 304, notModified: true, text: '', etag: etag ?? o.etag ?? null, lastModified: lastModified ?? o.lastModified ?? null, url: u.toString() }; }
    const cl = Number(res.headers.get('content-length') ?? '0');
    if (cl > o.maxBytes) { await res.body?.cancel(); throw new FeedError('too_large', `Feed response exceeds ${o.maxBytes} bytes`); }
    const text = await readHardCapped(res, o.maxBytes);
    if (!res.ok) throw new FeedError(`http_${res.status}`, `Feed answered HTTP ${res.status}`);
    return { status: res.status, notModified: false, text, etag, lastModified, url: u.toString() };
  }
  throw new FeedError('too_many_redirects', 'Too many redirects');
}

async function readHardCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel(); throw new FeedError('too_large', `Feed response exceeds ${max} bytes`); }
    chunks.push(value);
  }
  const buf = new Uint8Array(n);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(buf);
}
