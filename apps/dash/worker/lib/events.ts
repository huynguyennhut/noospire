// Shared event bus (integrator seam, migration 0010). Producers call emitEvent / emitEventStmt;
// the notification dispatcher (owned by the monitoring/notifications module) delivers them.
import { redact } from './redact';
import { id as newId, now } from './util';

export type EventSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
export interface EventInput {
  orgId: string;
  kind: string;
  severity?: EventSeverity;
  title: string;
  body?: string | null;
  objectType?: string | null;
  objectId?: string | null;
  assetId?: string | null;
  data?: Record<string, unknown>;
  dedupeKey?: string | null;
}

const MAX_DATA = 8 * 1024;

export function emitEventStmt(db: D1Database, e: EventInput): D1PreparedStatement {
  let data = JSON.stringify(e.data ?? {});
  if (data.length > MAX_DATA) data = JSON.stringify({ truncated: true });
  const t = now();
  const vals = [newId('nev'), e.orgId, e.kind.slice(0, 60), e.severity ?? 'INFO', (redact(e.title, 300) ?? ''),
    e.body ? redact(e.body, 4000) : null, e.objectType ?? null, e.objectId ?? null, e.assetId ?? null, (redact(data, MAX_DATA + 64) ?? '{}'), e.dedupeKey ?? null, t];
  if (!e.dedupeKey) {
    return db.prepare(`INSERT INTO notification_events (id, org_id, kind, severity, title, body, object_type, object_id, asset_id, data, dedupe_key, created_at)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...vals);
  }
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  return db.prepare(`INSERT INTO notification_events (id, org_id, kind, severity, title, body, object_type, object_id, asset_id, data, dedupe_key, created_at)
                     SELECT ?,?,?,?,?,?,?,?,?,?,?,?
                     WHERE NOT EXISTS (SELECT 1 FROM notification_events WHERE org_id = ? AND dedupe_key = ? AND created_at > ?)`)
    .bind(...vals, e.orgId, e.dedupeKey, since);
}

export async function emitEvent(db: D1Database, e: EventInput): Promise<void> {
  await emitEventStmt(db, e).run();
}
