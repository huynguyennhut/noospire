// Sign-in by username on the tenant dash (0021). LOCAL SYNTHETIC TEST.
import { describe, expect, it } from 'vitest';
import { PASSWORD, seedOrg, uid } from './helpers';
import { E, tapi } from './helpers-platform';

describe('username login', () => {
  it('signs in by username, refuses wrong ones, and shares the lockout with the email', async () => {
    const fx = await seedOrg('unl');
    const u = fx.users.owner;
    const name = uid('u').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 20);
    await E.DB.prepare('UPDATE users SET username = ? WHERE id = ?').bind(name, u.id).run();
    const go = (email: string, password: string) => tapi(null, 'POST', '/api/auth/login', { email, password });
    expect((await go(name.toUpperCase(), PASSWORD)).status).toBe(200);
    expect((await go('khong-ton-tai', PASSWORD)).status).toBe(401);
    let last = 0;
    for (let i = 0; i < 25 && last !== 429; i++) last = (await go(i % 2 ? name : u.email, 'sai-mat-khau')).status;
    expect(last).toBe(429);
    expect((await go(u.email, PASSWORD)).status).toBe(429);
  });
});
