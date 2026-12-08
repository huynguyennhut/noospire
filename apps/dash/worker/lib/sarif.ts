// OWNER: ingest agent. SARIF 2.1.0 → normalized findings.
import type { Severity } from './types';
import type { NormalizedFinding } from './ingest-core';

export class SarifError extends Error {
  constructor(message: string, public details: string[] = []) { super(message); }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const textOf = (v: unknown): string | null => (isObj(v) ? str(v.text) ?? str(v.markdown) : null);

const LEVEL_SEV: Record<string, Severity> = { error: 'HIGH', warning: 'MEDIUM', note: 'LOW', none: 'INFO' };

export function severityFromSecurityScore(score: number): Severity {
  if (score >= 9) return 'CRITICAL';
  if (score >= 7) return 'HIGH';
  if (score >= 4) return 'MEDIUM';
  if (score > 0) return 'LOW';
  return 'INFO';
}

function securitySeverity(...props: unknown[]): number | null {
  for (const p of props) {
    if (!isObj(p)) continue;
    const raw = p['security-severity'];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 0 && n <= 10) return n;
  }
  return null;
}

const CVE_RE = /CVE-\d{4}-\d{4,}/i;

export interface SarifParseResult { findings: NormalizedFinding[]; skipped: number; tools: string[] }

/** Parses a SARIF 2.1.0 log. Throws SarifError with readable messages on invalid shape. */
export function parseSarif(doc: unknown): SarifParseResult {
  if (!isObj(doc)) throw new SarifError('SARIF document must be a JSON object');
  if (doc.version !== '2.1.0') {
    throw new SarifError('Unsupported SARIF version', [`version must be "2.1.0" (got ${JSON.stringify(doc.version ?? null)})`]);
  }
  if (!Array.isArray(doc.runs)) throw new SarifError('Invalid SARIF', ['runs must be an array']);

  const errors: string[] = [];
  const findings: NormalizedFinding[] = [];
  const tools: string[] = [];
  let skipped = 0;

  doc.runs.forEach((run, ri) => {
    if (!isObj(run)) { errors.push(`runs[${ri}] must be an object`); return; }
    const driver = isObj(run.tool) && isObj(run.tool.driver) ? run.tool.driver : null;
    if (!driver || !str(driver.name)) { errors.push(`runs[${ri}].tool.driver.name is required`); return; }
    tools.push(String(driver.name));
    const rules = Array.isArray(driver.rules) ? driver.rules.filter(isObj) : [];
    const byId = new Map<string, Obj>();
    for (const r of rules) if (str(r.id)) byId.set(String(r.id), r);
    if (run.results === undefined || run.results === null) return;
    if (!Array.isArray(run.results)) { errors.push(`runs[${ri}].results must be an array`); return; }

    run.results.forEach((res, i) => {
      const at = `runs[${ri}].results[${i}]`;
      if (!isObj(res)) { errors.push(`${at} must be an object`); return; }
      // Only failing results are findings; pass/notApplicable/absent/suppressed are skipped.
      if (res.kind !== undefined && res.kind !== 'fail') { skipped++; return; }
      if (res.baselineState === 'absent') { skipped++; return; }
      if (Array.isArray(res.suppressions) && res.suppressions.some((s) => isObj(s) && (s.status === undefined || s.status === 'accepted'))) { skipped++; return; }

      const ruleIdx = typeof res.ruleIndex === 'number' ? res.ruleIndex
        : isObj(res.rule) && typeof res.rule.index === 'number' ? res.rule.index : -1;
      const ruleId = str(res.ruleId) ?? (isObj(res.rule) ? str(res.rule.id) : null)
        ?? (ruleIdx >= 0 && rules[ruleIdx] ? str(rules[ruleIdx].id) : null);
      const rule = (ruleId ? byId.get(ruleId) : undefined) ?? (ruleIdx >= 0 ? rules[ruleIdx] : undefined);

      const messageText = textOf(res.message)
        ?? (isObj(res.message) && str(res.message.id) && rule && isObj(rule.messageStrings)
          ? textOf(rule.messageStrings[String(res.message.id)]) : null);
      const title = (messageText?.split('\n')[0].trim() || (rule ? textOf(rule.shortDescription) : null) || ruleId || '').slice(0, 500);
      if (!title) { errors.push(`${at}: message.text or ruleId is required`); return; }

      const level = str(res.level) ?? (rule && isObj(rule.defaultConfiguration) ? str(rule.defaultConfiguration.level) : null) ?? 'warning';
      if (!(level in LEVEL_SEV)) { errors.push(`${at}.level must be one of none|note|warning|error`); return; }
      const score = securitySeverity(res.properties, rule?.properties);
      const severity = score !== null ? severityFromSecurityScore(score) : LEVEL_SEV[level];

      let location: string | null = null;
      let snippet: string | null = null;
      const loc0 = Array.isArray(res.locations) ? res.locations[0] : null;
      if (isObj(loc0) && isObj(loc0.physicalLocation)) {
        const pl = loc0.physicalLocation;
        const uri = isObj(pl.artifactLocation) ? str(pl.artifactLocation.uri) : null;
        const line = isObj(pl.region) && typeof pl.region.startLine === 'number' ? pl.region.startLine : null;
        if (uri) location = line ? `${uri}:${line}` : uri;
        if (isObj(pl.region)) snippet = textOf(pl.region.snippet);
      }

      const fps = isObj(res.fingerprints) && Object.keys(res.fingerprints).length ? res.fingerprints
        : isObj(res.partialFingerprints) && Object.keys(res.partialFingerprints).length ? res.partialFingerprints : null;
      const externalId = fps
        ? `${ruleId ?? ''}|${Object.keys(fps).sort().map((k) => `${k}=${String(fps[k])}`).join(';')}`.slice(0, 1000)
        : null;

      const recommendation = rule ? textOf(rule.help) ?? textOf(rule.fullDescription) : null;
      const cveMatch = (ruleId && CVE_RE.exec(ruleId)) || (messageText && CVE_RE.exec(messageText));
      const evidenceParts = [messageText, snippet ? `snippet: ${snippet}` : null].filter(Boolean);

      findings.push({
        externalId,
        ruleId,
        title,
        severity,
        location,
        cve: cveMatch ? cveMatch[0].toUpperCase() : null,
        evidence: evidenceParts.length ? evidenceParts.join('\n') : null,
        recommendation,
      });
    });
  });

  if (errors.length) throw new SarifError('Invalid SARIF', errors.slice(0, 50));
  return { findings, skipped, tools };
}
