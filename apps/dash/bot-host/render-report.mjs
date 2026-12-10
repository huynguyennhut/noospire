// Renders an org's technical report from production data to a local file, for review before a meeting. Read-only.
//   node --env-file=$HOME/.config/noospire/bot-host.env bot-host/render-report.mjs <org id> <user id> <out.pdf>
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { buildPdf, gatherReportData, memberContext } from '../.wrangler/bot-host/bundle.mjs';

const [org, user, out] = process.argv.slice(2);
const proxy = await getPlatformProxy({ configPath: join(dirname(fileURLToPath(import.meta.url)), 'wrangler.jsonc'), persist: false });
const mc = await memberContext(proxy.env.DB, user, org);
const data = await gatherReportData(proxy.env.DB, mc.org, 'TECHNICAL', {}, { nowIso: new Date().toISOString(), maxFindings: 1500 });
writeFileSync(out, await buildPdf(data));
console.log(out);
await proxy.dispose();
