import { describe, expect, it } from 'vitest';
import { assertPublicHostname, isPublicIP, safeFetch, type Resolver } from '../worker/lib/net';

describe('IP classification (SSRF)', () => {
  const blocked = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.2.5', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001::1', 'fe80::1%eth0', 'not-an-ip'];
  const allowed = ['1.1.1.1', '8.8.8.8', '104.16.1.1', '172.32.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8'];
  for (const ip of blocked) it(`blocks ${ip}`, () => expect(isPublicIP(ip)).toBe(false));
  for (const ip of allowed) it(`allows ${ip}`, () => expect(isPublicIP(ip)).toBe(true));
});

describe('hostname validation', () => {
  it('rejects internal names and IP literals', () => {
    for (const h of ['localhost', 'printer.local', 'db.internal', '10.0.0.1', '[::1]', 'bad_host.com', 'x.test'])
      expect(() => assertPublicHostname(h)).toThrow();
  });
  it('accepts public names', () => expect(assertPublicHostname('WWW.Example.COM.')).toBe('www.example.com'));
});

describe('safeFetch', () => {
  const pub: Resolver = async (_n, t) => ({ status: 0, answers: t === 'A' ? [{ name: _n, type: 1, TTL: 60, data: '93.184.216.34' }] : [] });
  const priv: Resolver = async (_n, t) => ({ status: 0, answers: t === 'A' ? [{ name: _n, type: 1, TTL: 60, data: '169.254.169.254' }] : [] });
  const redirectTo = (loc: string) => (async () => new Response(null, { status: 302, headers: { location: loc } })) as unknown as typeof fetch;
  it('refuses out-of-scope first hop', async () => {
    await expect(safeFetch('https://evil.com/', { allowHosts: ['site.com'], resolve: pub, fetchImpl: redirectTo('/') })).rejects.toThrow(/not in scope/);
  });
  it('refuses hosts resolving to metadata IP', async () => {
    await expect(safeFetch('https://site.com/', { allowHosts: ['site.com'], resolve: priv, fetchImpl: redirectTo('/') })).rejects.toThrow(/non-public/);
  });
  it('stops at redirect leaving scope', async () => {
    const r = await safeFetch('https://site.com/', { allowHosts: ['site.com'], resolve: pub, fetchImpl: redirectTo('https://other.com/x') });
    expect(r.stoppedAt?.reason).toBe('redirect_out_of_scope');
  });
  it('refuses non-default ports and userinfo', async () => {
    await expect(safeFetch('https://site.com:8443/', { allowHosts: ['site.com'], resolve: pub })).rejects.toThrow(/default ports/);
    await expect(safeFetch('https://a:b@site.com/', { allowHosts: ['site.com'], resolve: pub })).rejects.toThrow(/Credentials/);
  });
  it('caps body size', async () => {
    const big = (async () => new Response('x'.repeat(5000))) as unknown as typeof fetch;
    const r = await safeFetch('https://site.com/', { allowHosts: ['site.com'], resolve: pub, fetchImpl: big, maxBytes: 100 });
    expect(r.truncated).toBe(true); expect(r.body.length).toBe(100);
  });
});
