// Report object storage. Uses the private R2 bucket when bound (preferred); otherwise stores
// the bytes in D1 (`report_blobs`, chunked). Keys are always `orgs/<org>/reports/<id>.<ext>`.
import type { Env } from './types';

const CHUNK = 512 * 1024;

export function storageKind(env: Env): 'r2' | 'd1' {
  return env.REPORTS ? 'r2' : 'd1';
}

export async function putReport(env: Env, key: string, orgId: string, bytes: Uint8Array, meta: { contentType: string; custom: Record<string, string> }): Promise<void> {
  if (env.REPORTS) {
    await env.REPORTS.put(key, bytes, { httpMetadata: { contentType: meta.contentType }, customMetadata: meta.custom });
    return;
  }
  const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM report_blobs WHERE key = ?').bind(key)];
  for (let i = 0, seq = 0; i < Math.max(bytes.byteLength, 1); i += CHUNK, seq++) {
    stmts.push(env.DB.prepare('INSERT INTO report_blobs (key, seq, org_id, data) VALUES (?,?,?,?)')
      .bind(key, seq, orgId, bytes.slice(i, i + CHUNK)));
  }
  await env.DB.batch(stmts);
}

export async function getReport(env: Env, key: string, orgId: string): Promise<{ body: BodyInit; size: number } | null> {
  if (env.REPORTS) {
    const obj = await env.REPORTS.get(key);
    if (!obj || (obj.customMetadata?.org_id && obj.customMetadata.org_id !== orgId)) return null;
    return { body: obj.body, size: obj.size };
  }
  const rows = (await env.DB.prepare('SELECT data FROM report_blobs WHERE key = ? AND org_id = ? ORDER BY seq')
    .bind(key, orgId).all<{ data: ArrayBuffer | number[] }>()).results;
  if (!rows.length) return null;
  const parts = rows.map((r) => (r.data instanceof ArrayBuffer ? new Uint8Array(r.data) : new Uint8Array(r.data)));
  const size = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return { body: out, size };
}

export async function deleteReports(env: Env, keys: string[]): Promise<void> {
  if (!keys.length) return;
  if (env.REPORTS) { await env.REPORTS.delete(keys); return; }
  await env.DB.batch(keys.map((k) => env.DB.prepare('DELETE FROM report_blobs WHERE key = ?').bind(k)));
}
