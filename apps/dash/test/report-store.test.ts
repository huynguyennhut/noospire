import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { deleteReports, getReport, putReport, storageKind } from '../worker/lib/report-store';
import type { Env } from '../worker/lib/types';

describe('report store D1 fallback (no R2 binding)', () => {
  const e = { ...(env as unknown as Env), REPORTS: undefined } as Env;
  it('round-trips multi-chunk bytes, is org-scoped, and deletes', async () => {
    expect(storageKind(e)).toBe('d1');
    const bytes = new Uint8Array(1_300_000).map((_, i) => i % 251);
    const key = 'orgs/org_x/reports/rpt_1.pdf';
    await putReport(e, key, 'org_x', bytes, { contentType: 'application/pdf', custom: {} });
    const got = await getReport(e, key, 'org_x');
    expect(got?.size).toBe(bytes.byteLength);
    expect(Buffer.from(got!.body as Uint8Array).equals(Buffer.from(bytes))).toBe(true);
    expect(await getReport(e, key, 'org_other')).toBeNull();
    await deleteReports(e, [key]);
    expect(await getReport(e, key, 'org_x')).toBeNull();
  });
});
