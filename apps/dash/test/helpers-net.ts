// Fake internet for round-3 tests (qa3). LOCAL SYNTHETIC TEST — nothing here reaches a real host.
//
// - `FakeNet.install()` spies on globalThis.fetch inside the workerd test isolate. Code under test
//   that runs in-process (tenant `app.fetch` via helpers-platform.ts, the admin app, `runScheduled`)
//   sees this mock for DNS-over-HTTPS (cloudflare-dns.com / 1.1.1.1 / dns.google), crt.sh and the
//   synthetic "customer" hosts registered with `route()`.
// - Anything not registered is answered with a 599 and recorded in `unexpected` (fail closed). As a
//   second line of defence vitest.config.ts sets a miniflare `outboundService` that blocks all egress.
// - Hostnames used by the tests are under the IANA-reserved example.com / example.net / example.org
//   names (RFC 2606) and never resolve anywhere: every answer comes from this mock.
import { vi, type MockInstance } from 'vitest';

export type RR = 'A' | 'AAAA' | 'TXT' | 'MX' | 'CNAME' | 'NS' | 'CAA';
const TYPE_CODE: Record<RR, number> = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, CAA: 257 };
const CODE_TYPE: Record<number, RR> = Object.fromEntries(Object.entries(TYPE_CODE).map(([k, v]) => [v, k as RR]));

/** A public-looking address for mocked hosts (answers come only from the mock). */
export const MOCK_PUBLIC_IP = '93.184.216.34';

export type Handler = (req: Request) => Response | Promise<Response>;
export interface Canned { status?: number; headers?: Record<string, string>; body?: string }

const DOH_HOSTS = new Set(['cloudflare-dns.com', '1.1.1.1', '1.0.0.1', 'dns.google', 'dns.google.com', 'mozilla.cloudflare-dns.com']);

export class FakeNet {
  readonly dns = new Map<string, Partial<Record<RR, string[]>>>();
  readonly routes = new Map<string, Handler>();   // key: full URL without query | origin + path | origin
  readonly calls: { url: string; method: string }[] = [];
  readonly dnsQueries: { name: string; type: string }[] = [];
  readonly unexpected: string[] = [];
  crtsh: Handler | null = null;
  private spy: MockInstance | null = null;
  constructor() { this.a('crt.sh'); }

  /* ---------- DNS ---------- */
  set(name: string, type: RR, values: string[]): this {
    const n = norm(name);
    const cur = this.dns.get(n) ?? {};
    cur[type] = values;
    this.dns.set(n, cur);
    return this;
  }
  txt(name: string, ...values: string[]): this { return this.set(name, 'TXT', values); }
  a(name: string, ...ips: string[]): this { return this.set(name, 'A', ips.length ? ips : [MOCK_PUBLIC_IP]); }
  clear(name: string, type?: RR): this {
    const n = norm(name);
    if (!type) this.dns.delete(n);
    else { const cur = this.dns.get(n); if (cur) delete cur[type]; }
    return this;
  }

  /* ---------- HTTP ---------- */
  /** Registers a handler for a URL (exact path, query ignored) or an origin (`https://host`). Adds an A record for the host. */
  route(url: string, h: Handler | Canned): this {
    const u = new URL(url);
    const key = u.pathname === '/' && !url.replace(/^[a-z]+:\/\/[^/]+/i, '').length ? u.origin : u.origin + u.pathname;
    this.routes.set(key, typeof h === 'function' ? h : () => canned(h));
    if (!this.dns.get(norm(u.hostname))?.A) this.a(u.hostname);
    return this;
  }
  /** A site that answers every path on the origin (both http and https) with the same canned response. */
  site(host: string, h: Handler | Canned): this {
    this.route(`https://${host}`, h);
    this.route(`http://${host}`, h);
    return this;
  }
  hitsTo(host: string): number { return this.calls.filter((c) => safeHost(c.url) === norm(host)).length; }

  install(): this {
    const self = this;
    this.spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      return self.handle(req);
    });
    return this;
  }
  restore(): void { this.spy?.mockRestore(); this.spy = null; }

  async handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    this.calls.push({ url: req.url, method: req.method });
    if (DOH_HOSTS.has(u.hostname)) return this.doh(u);
    if (u.hostname === 'crt.sh') {
      if (this.crtsh) return this.crtsh(req);
      return new Response('[]', { headers: { 'content-type': 'application/json' } });
    }
    const h = this.routes.get(u.origin + u.pathname) ?? this.routes.get(u.origin);
    if (h) return h(req);
    this.unexpected.push(req.url);
    return new Response('qa3 FakeNet: no route', { status: 599 });
  }

  private doh(u: URL): Response {
    const name = norm(u.searchParams.get('name') ?? '');
    const tRaw = u.searchParams.get('type') ?? 'A';
    const type: RR = /^\d+$/.test(tRaw) ? (CODE_TYPE[Number(tRaw)] ?? 'A') : (tRaw.toUpperCase() as RR);
    this.dnsQueries.push({ name, type });
    const rec = this.dns.get(name);
    const answers: { name: string; type: number; TTL: number; data: string }[] = [];
    if (rec) {
      // CNAME chasing like a recursive resolver: answer CNAME first, then the target's records.
      const cname = rec.CNAME?.[0];
      if (cname && type !== 'CNAME') {
        answers.push({ name: `${name}.`, type: 5, TTL: 60, data: `${norm(cname)}.` });
        for (const v of this.dns.get(norm(cname))?.[type] ?? []) answers.push({ name: `${norm(cname)}.`, type: TYPE_CODE[type], TTL: 60, data: fmt(type, v) });
      } else {
        for (const v of rec[type] ?? []) answers.push({ name: `${name}.`, type: TYPE_CODE[type], TTL: 60, data: fmt(type, v) });
      }
    }
    const status = rec ? 0 : 3; // NXDOMAIN when the name has no records at all
    return new Response(JSON.stringify({ Status: status, TC: false, RD: true, RA: true, AD: false, CD: false,
      Question: [{ name: `${name}.`, type: TYPE_CODE[type] }], Answer: answers }), { headers: { 'content-type': 'application/dns-json' } });
  }
}

const norm = (n: string) => n.trim().toLowerCase().replace(/\.$/, '');
const safeHost = (url: string) => { try { return new URL(url).hostname; } catch { return ''; } };
const fmt = (type: RR, v: string) => (type === 'TXT' ? (v.startsWith('"') ? v : `"${v.replace(/"/g, '\\"')}"`) : v);

export function canned(c: Canned): Response {
  return new Response(c.body ?? '', { status: c.status ?? 200, headers: c.headers ?? { 'content-type': 'text/plain' } });
}
export const redirect = (location: string, status = 302) => () => new Response(null, { status, headers: { location } });

/** crt.sh JSON (`output=json`) rows for the given names (one row may hold several names separated by \n). */
export function crtRows(rows: string[]): string {
  return JSON.stringify(rows.map((name_value, i) => ({
    issuer_ca_id: 1, issuer_name: 'C=US, O=Synthetic Test CA', common_name: name_value.split('\n')[0], name_value,
    id: 1000 + i, entry_timestamp: '2026-11-01T00:00:00', not_before: '2026-11-01T00:00:00', not_after: '2027-02-01T00:00:00', serial_number: `0${i}`,
  })));
}
