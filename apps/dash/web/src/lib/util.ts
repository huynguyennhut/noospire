import type { Finding, ImportCounts, ImportRow, OrgSettings, CriticalityLevel } from './types';
import { DEFAULT_CRITICALITY, OPEN_STATUSES } from './types';

export function tagList(tags: string[] | string | null | undefined): string[] {
  if (!tags) return [];
  if (Array.isArray(tags)) return tags;
  try { const v = JSON.parse(tags); return Array.isArray(v) ? v.map(String) : []; } catch { return tags.split(/[;,]/).map((s) => s.trim()).filter(Boolean); }
}

export function importCounts(r: ImportRow): ImportCounts {
  return r.counts ?? { new: r.count_new ?? 0, updated: r.count_updated ?? 0, unchanged: r.count_unchanged ?? 0, skipped: r.count_skipped ?? 0 };
}

export function isOpen(f: Pick<Finding, 'status'>) { return OPEN_STATUSES.includes(f.status); }

export function isOverdue(f: Pick<Finding, 'status' | 'due_at' | 'overdue'>) {
  if (f.overdue !== undefined && f.overdue !== null) return !!f.overdue;
  return isOpen(f) && !!f.due_at && new Date(f.due_at).getTime() < Date.now();
}

export function critLevels(settings: OrgSettings | undefined): CriticalityLevel[] {
  const lv = settings?.criticality_levels;
  if (lv && lv.length) return lv;
  return DEFAULT_CRITICALITY.map((key, i) => ({ key, label: '', weight: 4 - i }));
}

/** yyyy-mm-dd from ISO (for <input type=date>). */
export function toDateInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/** <input type=date> value → ISO at end of that day UTC. */
export function fromDateInput(v: string): string | null {
  if (!v) return null;
  return new Date(v + 'T23:59:59.000Z').toISOString();
}

export function actorLabel(actor: string, label?: string | null): string {
  if (label) return label;
  if (actor.startsWith('token:')) return `token ${actor.slice(6)}`;
  return actor.replace(/^user:/, '');
}
