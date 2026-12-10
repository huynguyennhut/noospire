// Post-ingest hook (S4 intel, owner: intel agent), called at the end of lib/engine-ingest.ts ingestEngineResult.
// 1. Extracts technology observations from the engine result (lib/techinv.ts extractObservations).
// 2. Replaces this engine's rows in asset_technologies for the asset (org/asset/project come from the run).
// 3. Re-matches global advisories against the asset's technologies (lib/intel-match.ts matchAsset).
// Engines that do not report technologies are a no-op. Callers swallow errors so ingestion never fails here.
import type { Env } from './types';
import { extractObservations, recordTechnologies } from './techinv';
import { matchAsset } from './intel-match';

export async function afterEngineIngest(env: Pick<Env, 'DB'>, a: {
  orgId: string; projectId: string; assetId: string; runId: string; engineId: string;
  result: { status: string; summary: Record<string, unknown>; findings: { rule_id: string; evidence?: { kind: string; data: Record<string, unknown> }[] }[] };
}): Promise<void> {
  if (a.result.status !== 'SUCCEEDED') return;
  const obs = extractObservations(a.engineId, a.result);
  if (obs === null) return;
  await recordTechnologies(env.DB, { orgId: a.orgId, projectId: a.projectId, assetId: a.assetId, engineId: a.engineId, runId: a.runId, observations: obs });
  // Always re-match (cheap when nothing changed: matchAsset short-circuits on an identical match set).
  await matchAsset(env, a.orgId, a.assetId);
}
