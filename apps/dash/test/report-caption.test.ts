// The Telegram caption counts grouped issues, exactly like the PDF it is attached to.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { reportCaption } from '../worker/lib/telegram/report-jobs';

describe('report caption', () => {
  it('an organization without findings shows zeros and its name escaped', async () => {
    const c = await reportCaption(env as never, 'org_none', 'A & B', {}, 'vi');
    expect(c).toContain('A &amp; B');
    expect(c).toContain('🔴 0  🟠 0  🟡 0  🟢 0  ⚪ 0');
  });
});
