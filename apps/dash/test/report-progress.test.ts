// LOCAL SYNTHETIC: disposable miniflare D1/R2, mocked Telegram and targets, no production traffic.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFinding, seedOrg, uid } from './helpers';
import { E, seedAsset, seedVerified, tapi, tlogin } from './helpers-platform';
import { FakeNet } from './helpers-net';
import type { Env } from '../worker/lib/types';
import { bindUserChat, memberContext, type TgChatRow } from '../worker/lib/telegram/link';
import { addWatch, cronCtx, pollScanWatches, runCard } from '../worker/lib/telegram/commands/scan';
import { enqueueReport, processReportJobs } from '../worker/lib/telegram/report-jobs';
import { createRun } from '../worker/lib/orchestrator';
import { runScheduled, ENGINE_CRON } from '../worker/routes/jobs';
import { gatherBugReport, bugReportMarkdown, reproStepsEn } from '../worker/lib/bugreport';
import { gatherReportData } from '../worker/lib/report-data';
import { getReport } from '../worker/lib/report-store';

const runtime = env as unknown as Env;
let net: FakeNet;
let edits: string[];
let uploads: { name: string; type: string; text: string }[];
let failUpload: boolean;
beforeEach(() => {
  edits = []; uploads = []; failUpload = false;
  runtime.TELEGRAM_BOT_TOKEN = '000000:test-only-fake-token';
  net = new FakeNet().install();
  net.route('https://api.telegram.org', async req => {
    if (new URL(req.url).pathname.endsWith('/sendDocument') || new URL(req.url).pathname.endsWith('/editMessageMedia')) {
      if (failUpload) return new Response('unavailable', { status: 503 });
      const form = await req.formData(); const file = (form.get('document') ?? form.get('file')) as unknown as File;
      uploads.push({ name: file.name, type: file.type, text: file.type.startsWith('text/') ? await file.text() : '' });
    } else {
      const body = await req.json() as { text?: string };
      if (body.text) edits.push(body.text);
    }
    return Response.json({ ok: true, result: { message_id: 901 } });
  });
});
afterEach(() => { net.restore(); delete runtime.TELEGRAM_BOT_TOKEN; });
async function context(label: string) {
  const fx = await seedOrg(label);
  await E.DB.prepare(`INSERT INTO bot_keys (id, org_id, label, key_hash, key_prefix, issued_at, activated_at) VALUES (?,?,'Fixture',?,'fixture0',?,?)`)
    .bind(uid('bk'), fx.orgId, uid('hash'), new Date().toISOString(), new Date().toISOString()).run();
  const chat = String(710000000 + Math.floor(Math.random() * 10000000));
  const ref = await bindUserChat(runtime, { chatId: chat, chatType: 'private', userId: fx.users.owner.id, orgId: fx.orgId, via: 'code' });
  const link = (await E.DB.prepare('SELECT * FROM telegram_chats WHERE chat_ref = ?').bind(ref).first<TgChatRow>())!;
  const mc = (await memberContext(E.DB, fx.users.owner.id, fx.orgId))!;
  const ctx = cronCtx(runtime, link, mc, chat); ctx.messageId = 55;
  return { fx, ctx, mc };
}
async function job(id: string) { return E.DB.prepare('SELECT * FROM telegram_report_jobs WHERE id = ?').bind(id).first<Record<string, any>>(); }

describe('durable report delivery', () => {
  it('reports real stages, delivers once for concurrent processors, and reuses a frozen artifact after Telegram fails', async () => {
    const { fx, ctx } = await context('rprog');
    const finding = await seedFinding(fx, { title: 'Synthetic missing header' });
    const id = await enqueueReport(ctx, { kind: 'BUG', finding_id: finding, format: 'MD' }, 'dedupe-rprog');
    expect(await enqueueReport(ctx, { kind: 'BUG', finding_id: finding, format: 'MD' }, 'dedupe-rprog')).toBe(id);
    failUpload = true;
    await processReportJobs(runtime, { jobId: id });
    const failed = (await job(id))!;
    expect(failed).toMatchObject({ status: 'QUEUED', stage: 'RETRY', attempts: 1, error: 'telegram_http_503' });
    expect(JSON.parse(failed.artifact).filename).toMatch(/\.md$/);
    const object = await getReport(runtime, JSON.parse(failed.artifact).key, fx.orgId);
    const frozen = await new Response(object!.body).text();
    await E.DB.prepare('UPDATE findings SET title = ? WHERE id = ?').bind('Changed after snapshot', finding).run();
    await E.DB.prepare('UPDATE telegram_report_jobs SET available_at = ? WHERE id = ?').bind('2000-01-01T00:00:00Z', id).run();
    failUpload = false;
    await Promise.all([processReportJobs(runtime, { jobId: id }), processReportJobs(runtime, { jobId: id })]);
    expect(uploads).toHaveLength(1);
    expect(uploads[0].text).toBe(frozen);
    expect(await job(id)).toMatchObject({ status: 'SENT', stage: 'SENT', attempts: 2 });
    for (const step of ['1/4', '2/4', '3/4', '4/4', 'thử lại']) expect(edits.join('\n')).toContain(step);
    await processReportJobs(runtime, { jobId: id });
    expect(uploads).toHaveLength(1);
  });

  it('rechecks project grants before sending a cached report', async () => {
    const { fx, ctx } = await context('rrev');
    const finding = await seedFinding(fx, {});
    const id = await enqueueReport(ctx, { kind: 'BUG', finding_id: finding, format: 'MD' });
    failUpload = true;
    await processReportJobs(runtime, { jobId: id });
    await E.DB.prepare("UPDATE memberships SET role = 'ANALYST', project_ids = '[]' WHERE user_id = ? AND org_id = ?").bind(ctx.user!.id, fx.orgId).run();
    await E.DB.prepare('UPDATE telegram_report_jobs SET available_at = ? WHERE id = ?').bind('2000-01-01T00:00:00Z', id).run();
    failUpload = false;
    await processReportJobs(runtime, { jobId: id });
    expect(uploads).toHaveLength(0);
    expect(await job(id)).toMatchObject({ status: 'FAILED' });
  });

  it('recovers an expired lease and stops retrying after the attempt budget', async () => {
    const { fx, ctx } = await context('rrecover');
    const f = await seedFinding(fx, {});
    const id = await enqueueReport(ctx, { kind: 'BUG', finding_id: f, format: 'MD' });
    await E.DB.prepare("UPDATE telegram_report_jobs SET status = 'RUNNING', attempts = 1, lease_token = 'dead', lease_until = '2000-01-01' WHERE id = ?").bind(id).run();
    await processReportJobs(runtime, { jobId: id });
    expect(await job(id)).toMatchObject({ status: 'SENT', attempts: 2 });
    const exhausted = await enqueueReport(ctx, { kind: 'BUG', finding_id: f, format: 'MD' });
    await E.DB.prepare("UPDATE telegram_report_jobs SET status = 'RUNNING', attempts = 4, lease_token = 'dead', lease_until = '2000-01-01' WHERE id = ?").bind(exhausted).run();
    await processReportJobs(runtime, { jobId: exhausted });
    expect(await job(exhausted)).toMatchObject({ status: 'FAILED', stage: 'FAILED', error: 'report_interrupted' });
    expect(uploads).toHaveLength(1);
  });

  it('finishes a scan and exports its report without waiting for another cron tick', async () => {
    const { fx, ctx, mc } = await context('rscan');
    const asset = await seedAsset(fx, 'scan-progress.example.com');
    await seedVerified(fx, asset, 'scan-progress.example.com');
    net.a('scan-progress.example.com');
    const { run } = await createRun(runtime, mc.org, mc.user, { asset_id: asset, profile_id: 'QUICK', engines: ['dns_hygiene'] }, uid('idem'));
    await addWatch(ctx, run.id, 55, '');
    await runScheduled(runtime, new Date(), ENGINE_CRON);
    const card = await runCard(ctx, run.id);
    expect(card.status).toBe('SUCCEEDED');
    expect(edits.join('\n')).toContain('dns_hygiene');
    const pending = await E.DB.prepare('SELECT id FROM telegram_report_jobs WHERE org_id = ?').bind(fx.orgId).first<{ id: string }>();
    expect(pending).toBeTruthy();
    expect(await job(pending!.id)).toMatchObject({ status: 'SENT' });
    await processReportJobs(runtime, { jobId: pending!.id });
    expect(await job(pending!.id)).toMatchObject({ status: 'SENT' });
    expect(uploads).toHaveLength(1);
    expect(uploads[0].type).toBe('application/pdf');
    const report = await E.DB.prepare('SELECT filters FROM reports WHERE id = ?').bind(pending!.id).first<{ filters: string }>();
    expect(JSON.parse(report!.filters)).toMatchObject({ run_id: run.id, asset_id: asset });
    await pollScanWatches(runtime);
    await processReportJobs(runtime);
    expect(uploads).toHaveLength(1);
  });

  it('rechecks the creator project grants when downloading an existing report', async () => {
    const { fx } = await context('rdownload');
    const session = await tlogin(fx.users.owner.email);
    const report = await tapi(session, 'POST', `/api/orgs/${fx.orgId}/reports`, { kind: 'TECHNICAL', format: 'CSV', filters: { project_id: fx.projects.p1 } });
    expect(report.status).toBe(201);
    await E.DB.prepare("UPDATE memberships SET role = 'ANALYST', project_ids = '[]' WHERE user_id = ? AND org_id = ?").bind(fx.users.owner.id, fx.orgId).run();
    expect((await tapi(session, 'GET', `/api/orgs/${fx.orgId}/reports/${report.body.id}/download`)).status).toBe(404);
  });

  it('keeps automatic export pending when the progress message has been deleted', async () => {
    const { fx, ctx, mc } = await context('rdeleted');
    const asset = await seedAsset(fx, 'deleted-card.example.com');
    await seedVerified(fx, asset, 'deleted-card.example.com');
    const { run } = await createRun(runtime, mc.org, mc.user, { asset_id: asset, profile_id: 'QUICK', engines: ['dns_hygiene'] }, uid('idem'));
    await addWatch(ctx, run.id, 55, '');
    net.route('https://api.telegram.org', () => new Response('deleted', { status: 400 }));
    await pollScanWatches(runtime, 25, run.id);
    const watch = await E.DB.prepare("SELECT args, used_at FROM tg_callbacks WHERE action = 'scan.watch' AND chat_ref = ?").bind(ctx.chatRef).first<{ args: string; used_at: string | null }>();
    expect(watch?.used_at).toBeNull();
    expect(JSON.parse(watch!.args).message_id).toBeNull();
    await E.DB.prepare("UPDATE scan_runs SET status = 'CANCELLED', finished_at = ? WHERE id = ?").bind(new Date().toISOString(), run.id).run();
    await pollScanWatches(runtime, 25, run.id);
    const queued = await E.DB.prepare('SELECT request FROM telegram_report_jobs WHERE org_id = ?').bind(fx.orgId).first<{ request: string }>();
    expect(JSON.parse(queued!.request).filters.run_id).toBe(run.id);
  });

  it('limits asset exports to that asset and rejects cross-tenant findings', async () => {
    const { fx, ctx, mc } = await context('rscope');
    const a = await seedAsset(fx, 'a.example.com');
    const b = await seedAsset(fx, 'b.example.com');
    await seedFinding(fx, { asset: a, title: 'Included' });
    await seedFinding(fx, { asset: b, title: 'Excluded' });
    const data = await gatherReportData(E.DB, mc.org, 'TECHNICAL', { asset_id: a }, { nowIso: new Date().toISOString() });
    expect(data.findings.map(f => f.title)).toEqual(['Included']);
    expect(data.overview.assets.total).toBe(1);
    for (const [asset, narrative] of [[a, 'Included narrative'], [b, 'Excluded narrative']]) {
      await E.DB.prepare(`INSERT INTO ai_cache (id,org_id,kind,object_id,project_id,asset_id,input_hash,locale,model,answer,created_at)
        VALUES (?,?,'RUN_SUMMARY',?,?,?,?, 'vi','synthetic',?,?)`)
        .bind(uid('aic'), fx.orgId, uid('run'), fx.projects.p1, asset, uid('hash'), JSON.stringify({ executive_narrative: narrative }), new Date().toISOString()).run();
    }
    const executive = await gatherReportData(E.DB, mc.org, 'EXECUTIVE', { asset_id: a }, { nowIso: new Date().toISOString() });
    expect(executive.ai_narratives?.map(n => n.text)).toEqual(['Included narrative']);
    const other = await seedOrg('rforeign');
    const f = await seedFinding(other, {});
    const id = await enqueueReport(ctx, { kind: 'BUG', finding_id: f, format: 'MD' });
    await processReportJobs(runtime, { jobId: id });
    expect(await job(id)).toMatchObject({ status: 'FAILED', error: 'not_found' });
    expect(uploads).toHaveLength(0);
  });
});

describe('evidence-based vulnerability reports', () => {
  it('redacts reproduction and metadata, marks missing CVSS/evidence, and never fabricates exploitation', async () => {
    const { fx, mc } = await context('rbug');
    const f = await seedFinding(fx, { severity: 'CRITICAL', title: 'Synthetic | <script> token=secret-test-value' });
    await E.DB.prepare('INSERT INTO finding_evidence (id, org_id, finding_id, kind, data, observed_at) VALUES (?,?,?,?,?,?)')
      .bind(uid('ev'), fx.orgId, f, 'HEADER', JSON.stringify({ url: 'https://a.example.com/?token=secret-test-value', header: 'X-Test', observed: null, authorization: 'Bearer secret-test-value' }), new Date().toISOString()).run();
    const report = await gatherBugReport(E.DB, mc.org, 'Synthetic', f);
    const md = bugReportMarkdown(report);
    expect(md).not.toContain('secret-test-value');
    expect(md).not.toContain('<script>');
    expect(md).toContain('CVSS not scored');
    expect(md).toContain('## Preconditions and Scope');
    expect(md).toContain('## Expected Result');
    expect(md).toContain('## Actual Result');
    expect(md).toContain('## Verification and Limitations');
    expect(md).not.toContain('full compromise');
    expect(reproStepsEn('HTTP_EXCHANGE', { method: 'POST', request: 'rm -rf /' }, 'https://a.example.com', 'a.example.com').join(' ')).toContain('not a read-only');
    const noEvidence = await gatherBugReport(E.DB, mc.org, 'Synthetic', await seedFinding(fx, {}));
    expect(noEvidence.limitations.join(' ')).toContain('Missing evidence');
  });
});
