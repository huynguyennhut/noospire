// LOCAL SYNTHETIC: live checks, news parsing, scan ETA, overview data, same-host posture and one-click verification.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrg } from './helpers';
import { E, seedAsset, seedVerified } from './helpers-platform';
import { FakeNet } from './helpers-net';
import type { Env } from '../worker/lib/types';
import { memberContext } from '../worker/lib/telegram/link';
import { checkLive, liveView } from '../worker/lib/live';
import { parseFeed } from '../worker/lib/news';
import { overviewOps } from '../worker/lib/overview-ops';
import { batchTiming, duration } from '../worker/lib/batch-timing';
import { computePosture, type PAsset } from '../worker/lib/posture';
import { effectiveEnv, invalidatePlatformSettings, setPlatformSetting } from '../worker/lib/platform-settings';
import { routeFor } from '../worker/lib/ai';

const runtime = env as unknown as Env;
let net: FakeNet;
beforeEach(() => { net = new FakeNet().install(); });
afterEach(() => net.restore());

describe('live checks', () => {
  it('5xx and no answer are down; in-scope verified web addresses only', async () => {
    const fx = await seedOrg('live');
    const a = await seedAsset(fx, 'https://up.example.com', { type: 'WEB', scope: 'IN_SCOPE' } as never);
    await seedVerified(fx, a, 'up.example.com');
    const out = await seedAsset(fx, 'https://out.example.com', { type: 'WEB', scope: 'OUT_OF_SCOPE' } as never);
    await seedVerified(fx, out, 'out.example.com');
    net.a('up.example.com');
    net.route('https://up.example.com', () => new Response('busy', { status: 503 }));
    expect(await checkLive({ id: a, org_id: fx.orgId, type: 'WEB', identifier: 'https://up.example.com', name: 'x', tags: '[]' })).toMatchObject({ up: false, status: 503 });
    const t = new Date().toISOString();
    await E.DB.prepare(`INSERT INTO uptime_hours (org_id, asset_id, hour, n, up, ms, last_at, last_up, last_status, last_ms) VALUES (?,?,?,2,1,80,?,0,503,90)`).bind(fx.orgId, a, t.slice(0, 13), t).run();
    const v = await liveView(E.DB, fx.orgId);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ host: 'up.example.com', main: false, up: false, status: 503, uptime_24h: 50, checks_24h: 2 });
  });
});

describe('news', () => {
  it('keeps plain text from allowed https hosts and drops the rest', () => {
    const item = (link: string, title: string) => `<item><title>${title}</title><link>${link}</link><description><![CDATA[<b>Hi</b> &amp;lt;script&amp;gt;x]]></description><pubDate>Thu, 10 Dec 2026 01:00:00 GMT</pubDate></item>`;
    const r = parseFeed(`<rss>${item('https://a.example/1', 'Fine &#x26; good')}${item('javascript:alert(1)', 'Bad')}${item('https://evil.example/2', 'Other host')}<item><title>cut`, ['a.example']);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ title: 'Fine & good', url: 'https://a.example/1' });
    expect(r[0].summary).not.toContain('<');
  });
});

describe('scan time', () => {
  it('estimates from earlier runs, and says nothing without any', async () => {
    const fx = await seedOrg('eta');
    const a = await seedAsset(fx, 'e.example.com', { scope: 'IN_SCOPE' });
    const now = Date.now();
    const b = { id: 'x', org_id: fx.orgId, profile_id: 'ADVANCED', items: '[]', pending: JSON.stringify([a, a, a, a]), status: 'RUNNING', created_at: new Date(now - 60_000).toISOString(), finished_at: null };
    expect((await batchTiming(E.DB, b, now)).eta_ms).toBeNull();
    const at = (m: number) => new Date(now - m * 60_000).toISOString();
    await E.DB.prepare(`INSERT INTO scan_runs (id, org_id, project_id, asset_id, profile_id, status, trigger, created_at, started_at, finished_at) VALUES ('run_eta',?,?,?, 'ADVANCED','SUCCEEDED','MANUAL',?,?,?)`).bind(fx.orgId, fx.projects.p1, a, at(40), at(40), at(30)).run();
    const t = await batchTiming(E.DB, b, now);
    expect(t).toMatchObject({ done: 0, total: 4, elapsed_ms: 60_000 });
    expect(Math.abs(t.eta_ms! - 20 * 60_000)).toBeLessThan(2000); // 4 × 10 min, two at a time
    expect(duration(95 * 60_000, 'vi')).toBe('1 giờ 35 phút');
  });
});

it('overview data loads for an org with nothing yet', async () => {
  const fx = await seedOrg('ops');
  const mc = (await memberContext(E.DB, fx.users.owner.id, fx.orgId))!;
  const o = await overviewOps(runtime, mc.org, 30);
  expect(o.scans).toHaveLength(30);
  expect(o.issues.total).toBe(0);
  expect(o.batch).toBeNull();
});

describe('posture v1.1', () => {
  const NOW = '2026-12-10T00:00:00.000Z';
  const as = (id: string, type: string, identifier: string): PAsset => ({ id, name: id, type, identifier, exposure: 'INTERNET', verification_status: 'VERIFIED', scope_status: 'IN_SCOPE' });
  it('a domain counts as assessed through the web asset on the same host only; API gets its own category', () => {
    const runs = [{ asset_id: 'w', engine_id: 'zap_baseline', finished_at: NOW, run_id: 'r1' }, { asset_id: 'api', engine_id: 'nuclei_safe', finished_at: NOW, run_id: 'r2' }];
    const r = computePosture({ assets: [as('d', 'DOMAIN', 'x.example'), as('w', 'WEB', 'https://x.example/'), as('o', 'SUBDOMAIN', 'o.x.example'), as('api', 'API', 'https://gw.x.example')], runs, findings: [], imports: [] }, NOW);
    expect(r.categories.find((c) => c.key === 'WEB_APP')).toMatchObject({ status: 'ASSESSED', applicable_assets: 3, assessed_assets: 2 });
    expect(r.categories.find((c) => c.key === 'API')).toMatchObject({ status: 'ASSESSED', assessed_assets: 1 });
    expect(r.categories.find((c) => c.key === 'EXPOSURE')).toMatchObject({ status: 'NOT_ASSESSED' });
  });
});

it('the AI provider setting decides the address and the model of the platform key, not of an org key', async () => {
  const e = { ...runtime, DATA_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', ANTHROPIC_BASE_URL: 'https://old.example.com' } as Env;
  try {
    await setPlatformSetting(e, 'ai_api_key', 'test-only-key-0123456789', 'u');
    await setPlatformSetting(e, 'ai_provider', 'nghimmo', 'u');
    await setPlatformSetting(e, 'ai_model', 'nghi/model-x', 'u');
    const x = await effectiveEnv(e);
    expect(routeFor(x, null)).toMatchObject({ provider: 'gateway', baseURL: 'https://api.nghimmo.com', model: 'nghi/model-x' });
    expect(routeFor(x, { key_ciphertext: 'c', byo_use_gateway: 0 } as never)).toMatchObject({ baseURL: 'https://api.anthropic.com', model: 'claude-opus-5-5' });
    await setPlatformSetting(e, 'ai_provider', 'anthropic', 'u');
    expect(routeFor(await effectiveEnv(e), null)).toMatchObject({ provider: 'anthropic', baseURL: 'https://api.anthropic.com' });
  } finally {
    await E.DB.prepare(`DELETE FROM platform_settings WHERE key LIKE 'ai_%'`).run(); invalidatePlatformSettings();
  }
});
