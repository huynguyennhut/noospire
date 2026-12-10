// Renders an org's technical report from a copy of the local host's latest backup to a local file, for review before a meeting. Read-only.
//   node app-host/render-report.mjs <org id> <user id> <out.pdf>
import { writeFileSync } from 'node:fs';
import { openCopy } from './copy.mjs';
import { buildPdf, gatherReportData, memberContext } from '../.wrangler/bot-host/bundle.mjs';

const [org, user, out] = process.argv.slice(2);
const copy = await openCopy();
const mc = await memberContext(copy.DB, user, org);
const data = await gatherReportData(copy.DB, mc.org, 'TECHNICAL', {}, { nowIso: new Date().toISOString(), maxFindings: 1500 });
writeFileSync(out, await buildPdf(data));
console.log(out);
await copy.close();
