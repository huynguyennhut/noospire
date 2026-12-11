// Security news headlines from public feeds of government CERTs and established newsrooms. Title, link, date and a
// short plain-text summary only; nothing is executed or rendered as HTML. One source per run, so a run stays cheap.
import type { Env } from './types';
import { safeFetch } from './net';
import { now } from './util';

export const NEWS_SOURCES = [
  { id: 'CISA', url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml', hosts: ['www.cisa.gov'] },
  { id: 'NCSC UK', url: 'https://www.ncsc.gov.uk/api/1/services/v1/all-rss-feed.xml', hosts: ['www.ncsc.gov.uk'] },
  { id: 'SANS ISC', url: 'https://isc.sans.edu/rssfeed.xml', hosts: ['isc.sans.edu'] },
  { id: 'The Hacker News', url: 'https://feeds.feedburner.com/TheHackersNews', hosts: ['feeds.feedburner.com', 'thehackernews.com'] },
  { id: 'BleepingComputer', url: 'https://www.bleepingcomputer.com/feed/', hosts: ['www.bleepingcomputer.com'] },
  { id: 'Krebs on Security', url: 'https://krebsonsecurity.com/feed/', hosts: ['krebsonsecurity.com'] },
] as const;
const MAX_ITEMS = 15;
const KEEP_DAYS = 60;

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
});
/** Plain text: CDATA unwrapped, tags removed, entities decoded (twice, feeds double-encode). */
export const plain = (s: string, max: number) => decode(decode(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).replace(/<[^>]*>/g, ' ')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export interface NewsItem { url: string; title: string; summary: string | null; published_at: string }
export function parseFeed(xml: string, hosts: readonly string[], at = new Date()): NewsItem[] {
  const out: NewsItem[] = [];
  let pos = 0;
  while (out.length < MAX_ITEMS) {
    const a = xml.indexOf('<item', pos);
    if (a < 0) break;
    const z = xml.indexOf('</item>', a);
    if (z < 0) break; // cut off by the size cap
    pos = z + 7;
    const block = xml.slice(a, z);
    const tag = (n: string) => new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, 'i').exec(block)?.[1] ?? '';
    const t = Date.parse(plain(tag('pubDate'), 60));
    let url: URL;
    try { url = new URL(plain(tag('link'), 500)); } catch { continue; }
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:' || !hosts.includes(url.hostname)) continue;
    const title = plain(tag('title'), 300);
    if (!title || Number.isNaN(t)) continue;
    url.hash = '';
    out.push({ url: url.toString(), title, summary: plain(tag('description').slice(0, 4000), 280) || null, published_at: new Date(Math.min(t, at.getTime())).toISOString() });
  }
  return out;
}

/** Every 10 minutes one source, so each is read hourly. */
export async function newsTick(env: Env, at = new Date()): Promise<{ source: string; items: number } | null> {
  const m = Math.floor(at.getTime() / 60_000);
  if (m % 10 !== 4 || env.INTEL_FEEDS !== 'true') return null;
  return fetchNews(env, NEWS_SOURCES[Math.floor(m / 10) % NEWS_SOURCES.length], at);
}

export async function fetchNews(env: Pick<Env, 'DB'>, s: (typeof NEWS_SOURCES)[number], at = new Date()) {
  const r = await safeFetch(s.url, { allowHosts: [...s.hosts], maxBytes: 200 * 1024, timeoutMs: 15_000, maxRedirects: 3, headers: { 'user-agent': 'NoosPire-Intel/1.0', accept: 'application/rss+xml, application/xml' } });
  if (r.status !== 200) throw new Error(`news_http_${r.status}`);
  const items = parseFeed(r.body, s.hosts, at);
  const t = now();
  const stmts = items.map((x) => env.DB.prepare(`INSERT INTO intel_news (url, source, title, summary, published_at, fetched_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(url) DO UPDATE SET title = excluded.title, summary = excluded.summary`).bind(x.url, s.id, x.title, x.summary, x.published_at, t));
  stmts.push(env.DB.prepare('DELETE FROM intel_news WHERE published_at < ?').bind(new Date(at.getTime() - KEEP_DAYS * 86400_000).toISOString()));
  await env.DB.batch(stmts);
  return { source: s.id, items: items.length };
}
