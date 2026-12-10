// A run whose jobs ended but which stayed RUNNING must not hold a scan slot for ever. LOCAL SYNTHETIC TEST.
import { describe, expect, it } from 'vitest';
import { seedOrg, uid } from './helpers';
import { E } from './helpers-platform';
import { closeOrphanRuns } from '../worker/lib/orchestrator';

describe('closeOrphanRuns', () => {
  it('closes finished runs and leaves working ones open', async () => {
    const fx = await seedOrg('orph');
    const t = new Date().toISOString();
    const mk = async (jobs: string[]) => {
      const run = uid('run');
      await E.DB.prepare(`INSERT INTO scan_runs (id, org_id, project_id, asset_id, profile_id, status, trigger, created_at) VALUES (?,?,?,?, 'QUICK', 'RUNNING', 'MANUAL', ?)`).bind(run, fx.orgId, fx.projects.p1, fx.assets.web, t).run();
      const eng = ['http_config', 'dns_hygiene', 'email_security'];
      for (const [i, s] of jobs.entries()) await E.DB.prepare(`INSERT INTO scan_jobs (id, run_id, org_id, engine_id, execution, status, input, available_at, created_at) VALUES (?,?,?,?, 'WORKER', ?, '{}', ?, ?)`).bind(uid('job'), run, fx.orgId, eng[i], s, t, t).run();
      return run;
    };
    const a = await mk(['FAILED', 'SUCCEEDED']); const b = await mk(['SUCCEEDED', 'SUCCEEDED']); const c = await mk(['SUCCEEDED', 'QUEUED']);
    await closeOrphanRuns(E.DB);
    const st = async (id: string) => (await E.DB.prepare('SELECT status FROM scan_runs WHERE id = ?').bind(id).first<{ status: string }>())!.status;
    expect([await st(a), await st(b), await st(c)]).toEqual(['PARTIAL', 'SUCCEEDED', 'RUNNING']);
  });
});
