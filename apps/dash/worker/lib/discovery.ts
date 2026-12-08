// OWNER: assets agent (round 3). Passive subdomain discovery for a verified DOMAIN:
// Certificate Transparency (crt.sh JSON) + DNS A/AAAA/CNAME via DoH. Everything is capped:
// CT response ≤ 2 MB / 20 s, ≤ 500 new names per run, DNS lookups for at most DNS_NAME_CAP names
// per run (Workers subrequest budget), 8 lookups in flight. Names outside the domain are ignored,
// wildcards stripped, every name re-validated as a public hostname.
import { assertPublicHostname, isPublicIP, safeFetch } from './net';
import { netDeps } from './ownership';

export const CT_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_NEW_NAMES = 500;
export const DNS_NAME_CAP = 100;
const DNS_PARALLEL = 8;

export interface CtResult { names: string[]; outside: number; invalid: number; truncated: boolean; raw_entries: number }

/** Parses crt.sh JSON (or a truncated prefix of it) into candidate names under `domain`. */
export function parseCtNames(body: string, domain: string): Omit<CtResult, 'truncated'> {
  let values: string[] = [];
  try {
    const arr = JSON.parse(body) as { name_value?: string; common_name?: string }[];
    if (Array.isArray(arr)) values = arr.flatMap((e) => [e?.name_value ?? '', e?.common_name ?? '']);
  } catch {
    // Truncated at the byte cap: salvage complete "name_value"/"common_name" strings.
    for (const m of body.matchAll(/"(?:name_value|common_name)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
      try { values.push(JSON.parse(`"${m[1]}"`) as string); } catch { /* skip */ }
    }
  }
  const raw_entries = values.length;
  const out = new Set<string>();
  let outside = 0;
  let invalid = 0;
  for (const v of values) {
    for (let n of String(v).split(/\s+/)) {
      n = n.trim().toLowerCase().replace(/\.$/, '');
      if (!n) continue;
      while (n.startsWith('*.')) n = n.slice(2);
      if (n === domain) continue;
      if (!n.endsWith(`.${domain}`)) { if (n.includes('.')) outside++; continue; }
      try { out.add(assertPublicHostname(n)); } catch { invalid++; }
    }
  }
  return { names: [...out].sort(), outside, invalid, raw_entries };
}

export async function ctNames(domain: string): Promise<CtResult> {
  const r = await safeFetch(`https://crt.sh/?q=${encodeURIComponent(`%.${domain}`)}&output=json`, {
    allowHosts: ['crt.sh'], maxBytes: CT_MAX_BYTES, timeoutMs: 20000, maxRedirects: 2,
    headers: { accept: 'application/json' }, resolve: netDeps.resolve, fetchImpl: netDeps.fetchImpl,
  });
  if (r.stoppedAt || r.status !== 200) throw new Error(`ct_unavailable_${r.status}`);
  return { ...parseCtNames(r.body, domain), truncated: r.truncated };
}

export interface DnsInfo { addresses: string[]; cname: string | null; resolved: boolean; nxdomain: boolean; public: boolean | null }

export async function resolveName(name: string): Promise<DnsInfo> {
  const resolve = netDeps.resolve;
  const settle = <T>(p: Promise<T>) => p.then((v) => v, () => null);
  const [a, aaaa, cname] = await Promise.all([settle(resolve(name, 'A')), settle(resolve(name, 'AAAA')), settle(resolve(name, 'CNAME'))]);
  const addresses = [...(a?.answers ?? []), ...(aaaa?.answers ?? [])].map((x) => x.data).slice(0, 16);
  const c = cname?.answers[0]?.data?.replace(/\.$/, '').toLowerCase() ?? null;
  const nxdomain = [a, aaaa, cname].some((x) => x?.status === 3);
  return {
    addresses, cname: c, resolved: !!(a || aaaa || cname), nxdomain,
    public: addresses.length ? addresses.every(isPublicIP) : null,
  };
}

export async function resolveMany(names: string[]): Promise<Map<string, DnsInfo>> {
  const out = new Map<string, DnsInfo>();
  const list = names.slice(0, DNS_NAME_CAP);
  for (let i = 0; i < list.length; i += DNS_PARALLEL) {
    const chunk = list.slice(i, i + DNS_PARALLEL);
    const res = await Promise.all(chunk.map(resolveName));
    chunk.forEach((n, j) => out.set(n, res[j]));
  }
  return out;
}
