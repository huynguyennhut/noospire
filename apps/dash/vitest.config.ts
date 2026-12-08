// Vitest config for Noospire Dash — runs tests inside workerd via @cloudflare/vitest-pool-workers (v0.23, vitest 4 plugin API).
// Bindings come from wrangler.jsonc env "demo" (local D1 + R2 simulated by miniflare; nothing remote).
// The pool runs the TENANT worker (noospire-dash) as SELF. The ADMIN worker (noospire-admin,
// worker/admin/index.ts) shares the same D1/R2 in production, so test/helpers-admin.ts calls its
// exported Hono `app.fetch(request, env, ctx)` in-process with these same bindings — no second pool.
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';
import path from 'node:path';
// @ts-expect-error — plain .mjs script without type declarations
import { buildSeed, DEMO_PASSWORD_DEFAULT } from './scripts/seed-demo.mjs';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, 'migrations'));
  // The demo seed is generated in Node (same code path as `npm run db:seed:demo`) and
  // handed to the tests so they can apply and verify it inside miniflare.
  const seed = await buildSeed({ password: DEMO_PASSWORD_DEFAULT });
  return {
    plugins: [
      cloudflareTest({
        main: './worker/index.ts',
        remoteBindings: false,
        wrangler: { configPath: './wrangler.jsonc', environment: 'demo' },
        miniflare: {
          // The workerd bundled with vitest-pool-workers 0.23 supports dates up to 2026-08-22;
          // wrangler.jsonc pins 2026-11-01 for the real deploy. Test-only override.
          compatibilityDate: '2026-08-22',
          compatibilityFlags: ['nodejs_compat'],
          // Test-only bindings consumed by test/setup.ts and test/helpers.ts; never used by the app.
          // ALLOW_SIGNUP enables the self-serve signup route for test/lifecycle.test.ts only.
          // Round 3 (qa3): DATA_KEY is a fixed TEST-ONLY AES key (base64 of an ASCII string, never a real secret) so the
          // admin TOTP setup path is exercised; DASH_URL/ADMIN_URL are the synthetic test origins used in mail links and
          // WebAuthn; MAIL_PROVIDER=outbox keeps every mail in D1 (nothing leaves the test).
          bindings: {
            TEST_MIGRATIONS: migrations, DEMO_SEED: seed.statements, DEMO_PASSWORD: DEMO_PASSWORD_DEFAULT, ALLOW_SIGNUP: 'true',
            DATA_KEY: 'bm9vc3BpcmUtdGVzdC1vbmx5LWRhdGEta2V5LTAwMzI=',
            DASH_URL: 'https://dash.test', ADMIN_URL: 'https://admin.test', MAIL_PROVIDER: 'outbox',
          },
          // Fail-closed network: any outbound fetch() that is not intercepted by a test mock (test/helpers-net.ts)
          // gets a synthetic 599 instead of reaching the internet. No test may contact a real host.
          outboundService: async (req: Request) =>
            new Response(`qa3: outbound network blocked in tests (${new URL(req.url).host})`, { status: 599, headers: { 'x-noospire-test-blocked': '1' } }),
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.ts'],
      setupFiles: ['./test/setup.ts'],
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
