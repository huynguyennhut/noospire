// Opens a throwaway copy of the local host's latest daily backup, for reviews that must not touch live data.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
const { Miniflare, convertV4MiniflareOptions } = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'))('miniflare');
export async function openCopy() {
  const root = join(homedir(), '.local/share/noospire/app');
  const db = readdirSync(join(root, 'd1/miniflare-D1DatabaseObject')).find((f) => /^[0-9a-f]{64}\.sqlite$/.test(f));
  const last = readdirSync(join(root, 'backup')).filter((f) => f.endsWith('.sqlite')).sort().at(-1);
  const dir = mkdtempSync(join(tmpdir(), 'noospire-'));
  mkdirSync(join(dir, 'd1/miniflare-D1DatabaseObject'), { recursive: true });
  copyFileSync(join(root, 'backup', last), join(dir, 'd1/miniflare-D1DatabaseObject', db));
  const mf = new Miniflare(convertV4MiniflareOptions({ host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, resourcePersistencePath: dir, name: 'dash', modules: true, script: 'export default {}', d1Databases: { DB: 'noospire' } }));
  return { DB: await mf.getD1Database('DB'), close: () => mf.dispose() };
}
