// Engine execution context: the ONLY network surface a Worker engine gets. OWNER: orchestrator.
// HTTP goes through lib/net.ts safeFetch (allow_hosts + public-IP policy on every hop), DNS through DoH.
//
// Test mock (local verification only): when APP_ENV === 'demo' AND
// ENGINE_TEST_MOCK === 'true', DNS and HTTP are sent to a local mock (ENGINE_TEST_MOCK_URL, default
// http://127.0.0.1:8899) instead of the internet:
//   DNS : GET <mock>/__dns?name=<n>&type=<T>&do=0|1  → DoH JSON {Status, AD, Answer:[{name,type,TTL,data}]}
//   HTTP: <METHOD> <mock>/__http/<scheme>/<host><path?query>  (redirects must use absolute Location URLs)
// The same safeFetch policy checks still run (scheme, port, allow_hosts, public answers).
// staging/production ignore the flag entirely.
import type { Env } from '../lib/types';
import { dohResolve, safeFetch, type DnsResult, type RRType, type Resolver } from '../lib/net';
import { BudgetExceeded, type DnsLookup, type EngineContext, type EngineInput } from './types';

const TYPE_CODE: Record<string, number> = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28, DS: 43, DNSKEY: 48, CAA: 257 };

export function mockEnabled(env: Pick<Env, 'APP_ENV' | 'ENGINE_TEST_MOCK'>): boolean {
  return env.APP_ENV === 'demo' && env.ENGINE_TEST_MOCK === 'true';
}

function mockBase(env: Env): string {
  const u = env.ENGINE_TEST_MOCK_URL || 'http://127.0.0.1:8899';
  const p = new URL(u);
  // Local-only: the mock must be loopback so the flag can never redirect traffic anywhere else.
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(p.hostname)) throw new Error('ENGINE_TEST_MOCK_URL must be loopback');
  return u.replace(/\/$/, '');
}

type RawDns = { Status: number; AD?: boolean; Answer?: { name: string; type: number; TTL: number; data: string }[] };

async function rawDns(env: Env, name: string, type: string, dnssec: boolean): Promise<DnsLookup> {
  const code = TYPE_CODE[type];
  if (!code) throw new Error(`unsupported_rrtype_${type}`);
  const url = mockEnabled(env)
    ? `${mockBase(env)}/__dns?name=${encodeURIComponent(name)}&type=${type}&do=${dnssec ? 1 : 0}`
    : `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}${dnssec ? '&do=1' : ''}`;
  const res = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`doh_http_${res.status}`);
  const j = (await res.json()) as RawDns;
  return { status: j.Status, ad: !!j.AD, answers: (j.Answer ?? []).filter((a) => a.type === code) };
}

export function resolverFor(env: Env): Resolver {
  if (!mockEnabled(env)) return dohResolve;
  return async (name: string, type: RRType): Promise<DnsResult> => {
    const r = await rawDns(env, name, type, false);
    return { status: r.status, answers: r.answers };
  };
}

function mockFetch(env: Env): typeof fetch {
  const base = mockBase(env);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    return fetch(`${base}/__http/${u.protocol.replace(':', '')}/${u.host}${u.pathname}${u.search}`, init);
  }) as typeof fetch;
}

export function buildContext(env: Env, input: EngineInput, opts: { deadline: number; extraAllowHosts?: string[] }): EngineContext {
  let count = 0;
  const max = Math.max(1, input.limits.max_requests);
  const resolve = resolverFor(env);
  const fetchImpl = mockEnabled(env) ? mockFetch(env) : undefined;
  const allowHosts = [...input.allow_hosts, ...(opts.extraAllowHosts ?? [])];
  const tick = () => {
    if (++count > max) throw new BudgetExceeded();
    if (Date.now() > opts.deadline) throw new Error('engine_deadline');
  };
  return {
    deadline: opts.deadline,
    requests: () => count,
    resolve: async (name, type) => { tick(); return resolve(name, type); },
    async dns(name, type, o) { tick(); return rawDns(env, name, type, !!o?.dnssec); },
    async fetch(url, o) {
      tick();
      const remaining = Math.max(1000, opts.deadline - Date.now());
      return safeFetch(url, {
        allowHosts, method: o?.method ?? 'GET', maxRedirects: o?.maxRedirects ?? 5,
        timeoutMs: Math.min(o?.timeoutMs ?? 10_000, remaining), maxBytes: o?.maxBytes ?? 256 * 1024,
        resolve, fetchImpl,
      });
    },
  };
}
