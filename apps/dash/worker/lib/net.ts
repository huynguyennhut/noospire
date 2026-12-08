// Network safety primitives for the Worker control plane (seam; owned by the integrator).
// - DNS lookups via DNS-over-HTTPS (Cloudflare 1.1.1.1 JSON API).
// - Target validation: hostname syntax, IP literal classification (IPv4 + IPv6), private /
//   loopback / link-local / metadata / CGNAT / multicast / reserved ranges are rejected.
// - safeFetch: http(s) only, default ports only, every hop re-validated (scheme, host in scope,
//   DNS answers public), manual redirects (≤ 5), timeout, response size cap, no credentials.
// Residual risk (documented in THREAT_MODEL): a Worker cannot pin the resolved IP for fetch(),
// so DNS rebinding between our DoH check and Cloudflare's own resolution is possible; Workers'
// egress cannot reach private networks of the customer anyway, and the runner pins IPs.

export class UnsafeTargetError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const HOST_RE = /^(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;
const BLOCKED_SUFFIXES = ['.local', '.localhost', '.internal', '.intranet', '.lan', '.home.arpa', '.corp', '.onion', '.test', '.invalid', '.example'];

export function normalizeHost(input: string): string {
  let h = input.trim().toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** Hostname that may be assessed: syntactically valid public DNS name (not an IP literal). */
export function assertPublicHostname(host: string): string {
  const h = normalizeHost(host);
  if (parseIPv4(h) || h.includes(':')) throw new UnsafeTargetError('ip_literal', 'IP literals are not accepted as hostnames');
  if (!HOST_RE.test(h)) throw new UnsafeTargetError('bad_hostname', 'Invalid hostname');
  if (h === 'localhost' || BLOCKED_SUFFIXES.some((s) => h.endsWith(s))) throw new UnsafeTargetError('reserved_name', 'Reserved or internal hostname');
  return h;
}

// ---------- IP classification ----------
export function parseIPv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n >= 0 && n <= 255) ? p : null;
}

export function isPublicIPv4(ip: string): boolean {
  const p = parseIPv4(ip);
  if (!p) return false;
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127) return false;                 // this-net, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return false;                 // CGNAT
  if (a === 169 && b === 254) return false;                           // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;                  // RFC1918
  if (a === 192 && b === 168) return false;                           // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;     // IETF, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false;                // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return false;              // benchmarking
  if (a === 198 && b === 51 && c === 100) return false;               // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false;                // TEST-NET-3
  if (a >= 224) return false;                                         // multicast + reserved + broadcast
  return true;
}

function expandIPv6(s: string): number[] | null {
  let ip = s.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = ip.indexOf('%');
  if (zone >= 0) return null;                                         // zone ids never public
  let tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4) {
    const p = parseIPv4(v4[1]);
    if (!p) return null;
    tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    ip = ip.slice(0, -v4[1].length);
    if (ip.endsWith(':') && !ip.endsWith('::')) ip = ip.slice(0, -1);
  }
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const rest = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const need = 8 - tail.length;
  const fill = parts.length === 2 ? need - head.length - rest.length : 0;
  if (fill < 0 || (parts.length === 1 && head.length !== need)) return null;
  const groups = [...head, ...Array(fill).fill('0'), ...rest].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const all = [...groups, ...tail];
  return all.length === 8 && all.every((n) => Number.isFinite(n)) ? all : null;
}

export function isPublicIPv6(ip: string): boolean {
  const g = expandIPv6(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false;                          // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {       // IPv4-mapped
    return isPublicIPv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) {                              // NAT64 → embedded v4
    return isPublicIPv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return false;                        // ULA fc00::/7 (incl. fd00:ec2::254)
  if ((g[0] & 0xffc0) === 0xfe80) return false;                        // link-local
  if ((g[0] & 0xff00) === 0xff00) return false;                        // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;                // documentation
  if (g[0] === 0x2002) return false;                                   // 6to4 (embeds arbitrary v4)
  if (g[0] === 0x2001 && g[1] === 0) return false;                     // Teredo
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return false; // discard-only
  return (g[0] & 0xe000) === 0x2000;                                   // only global unicast 2000::/3
}

export function isPublicIP(ip: string): boolean {
  return parseIPv4(ip) ? isPublicIPv4(ip) : isPublicIPv6(ip);
}

// ---------- DNS over HTTPS ----------
export type RRType = 'A' | 'AAAA' | 'TXT' | 'MX' | 'CNAME' | 'NS' | 'CAA';
export interface DnsAnswer { name: string; type: number; TTL: number; data: string }
export interface DnsResult { status: number; answers: DnsAnswer[] }
const TYPE_CODE: Record<RRType, number> = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, CAA: 257 };

export type Resolver = (name: string, type: RRType) => Promise<DnsResult>;

export const dohResolve: Resolver = async (name, type) => {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`;
  const res = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`doh_http_${res.status}`);
  const j = (await res.json()) as { Status: number; Answer?: DnsAnswer[] };
  return { status: j.Status, answers: (j.Answer ?? []).filter((a) => a.type === TYPE_CODE[type]) };
};

/** TXT strings with quotes/concatenation removed. */
export function txtValues(r: DnsResult): string[] {
  return r.answers.map((a) => (a.data.match(/"((?:[^"\\]|\\.)*)"/g) ?? [a.data]).map((q) => q.replace(/^"|"$/g, '')).join(''));
}

/** Resolve A + AAAA and require ≥ 1 address, all public. Returns the addresses. */
export async function assertResolvesPublic(host: string, resolve: Resolver = dohResolve): Promise<string[]> {
  const [a, aaaa] = await Promise.all([resolve(host, 'A'), resolve(host, 'AAAA')]);
  const ips = [...a.answers, ...aaaa.answers].map((x) => x.data);
  if (!ips.length) throw new UnsafeTargetError('no_address', `${host} has no A/AAAA records`);
  const bad = ips.find((ip) => !isPublicIP(ip));
  if (bad) throw new UnsafeTargetError('private_address', `${host} resolves to a non-public address`);
  return ips;
}

// ---------- safeFetch ----------
export interface SafeFetchOptions {
  /** Hosts allowed on every hop (exact, lowercase). Redirects elsewhere stop the chain. */
  allowHosts: string[];
  method?: 'GET' | 'HEAD';
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  resolve?: Resolver;
  fetchImpl?: typeof fetch;
}
export interface SafeHop { url: string; status: number; location?: string }
export interface SafeFetchResult {
  url: string; status: number; headers: Headers; body: string; truncated: boolean;
  hops: SafeHop[]; stoppedAt?: { url: string; reason: string };
}

export async function safeFetch(input: string, o: SafeFetchOptions): Promise<SafeFetchResult> {
  const allow = new Set(o.allowHosts.map(normalizeHost));
  const resolve = o.resolve ?? dohResolve;
  const f = o.fetchImpl ?? fetch;
  const hops: SafeHop[] = [];
  let url = input;
  for (let i = 0; i <= (o.maxRedirects ?? 5); i++) {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new UnsafeTargetError('scheme', 'Only http(s) is allowed');
    if (u.username || u.password) throw new UnsafeTargetError('userinfo', 'Credentials in URL are not allowed');
    if (u.port && !((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80'))) {
      throw new UnsafeTargetError('port', 'Only default ports are allowed');
    }
    const host = assertPublicHostname(u.hostname);
    if (!allow.has(host)) {
      if (i === 0) throw new UnsafeTargetError('out_of_scope', `${host} is not in scope`);
      return { url, status: 0, headers: new Headers(), body: '', truncated: false, hops, stoppedAt: { url, reason: 'redirect_out_of_scope' } };
    }
    await assertResolvesPublic(host, resolve);
    const res = await f(u.toString(), {
      method: o.method ?? 'GET', redirect: 'manual',
      headers: { 'user-agent': 'NoosPire-Assessment/1.0 (+authorized; owner-verified)', ...(o.headers ?? {}) },
      signal: AbortSignal.timeout(o.timeoutMs ?? 10000),
    });
    const loc = res.headers.get('location') ?? undefined;
    hops.push({ url: u.toString(), status: res.status, location: loc });
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel();
      url = new URL(loc, u).toString();
      continue;
    }
    const { text, truncated } = await readCapped(res, o.maxBytes ?? 512 * 1024);
    return { url: u.toString(), status: res.status, headers: res.headers, body: text, truncated, hops };
  }
  return { url, status: 0, headers: new Headers(), body: '', truncated: false, hops, stoppedAt: { url, reason: 'too_many_redirects' } };
}

async function readCapped(res: Response, max: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > max) { chunks.push(value.slice(0, max - n)); truncated = true; await reader.cancel(); break; }
    chunks.push(value); n += value.byteLength;
  }
  const buf = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf), truncated };
}
