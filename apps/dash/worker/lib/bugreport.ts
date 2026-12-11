// Evidence-based vulnerability report draft. Structure follows coordinated disclosure reporting guidance; no certification is asserted.
import type { OrgContext } from './types';
import { notFound } from './errors';
import { projectFilter } from './rbac';
import { redact, redactValue } from './redact';
import { ratingOf } from './finding-catalog';

export interface BugReport {
  report_id: string; generated_at: string; org_name: string;
  finding: {
    id: string; title: string; severity: string; status: string; cvss: number | null; cve: string | null; kev: boolean; confidence: string | null;
    category: string | null; rule_id: string | null; engine_id: string | null; engine_name: string | null; location: string | null;
    first_seen_at: string; last_seen_at: string; due_at: string | null; verification_status: string | null;
    /** CVSS v3.1 vector rated by NoosPire for this kind of weakness. */ vector?: string | null;
  };
  asset: { name: string; identifier: string; type: string; environment: string; project: string };
  weaknesses: string[]; owasp: string[]; references: string[];
  summary: string; description: string; recommendation: string;
  evidence: { kind: string; observed_at: string; fields: [string, string][] }[];
  steps: string[];
  impact: string; prerequisites: string; expected: string; actual: string; limitations: string[];
}

export const CVSS_BAND: Record<string, string> = { CRITICAL: '9.0–10.0', HIGH: '7.0–8.9', MEDIUM: '4.0–6.9', LOW: '0.1–3.9', INFO: '0.0' };
// Qualitative severity alone cannot establish exploitability or a business impact.
export const IMPACT_EN: Record<string, string> = {
  CRITICAL: 'Critical severity recorded by the source. Exploitability and business impact require validation against the evidence and deployment context.',
  HIGH: 'High severity recorded by the source. Do not infer unauthorized access or data exposure from severity alone.',
  MEDIUM: 'Potential defensive weakness; impact depends on the affected feature and deployment context.',
  LOW: 'Potential hardening issue; direct security impact has not been demonstrated by severity alone.',
  INFO: 'Informational observation; no vulnerability or exploit impact is established by this classification.',
};
export const severityText = (f: BugReport['finding']) => `${f.severity}${f.vector && f.cvss != null ? ` — CVSS ${f.cvss.toFixed(1)} (${f.vector}, rated by NoosPire)` : f.cvss == null ? ' — CVSS not scored' : ` — source score ${f.cvss} (CVSS version/vector not recorded; unverified)`}`;
export const CATEGORY_EN: Record<string, string> = {
  WEB: 'Affected parties: users of the web application and their browser sessions.',
  EMAIL: 'Affected parties: the e-mail domain — attackers may spoof messages that appear to come from the organization (phishing).',
  NETWORK: 'Affected parties: DNS / network infrastructure — integrity and availability of name resolution.',
  API: 'Affected parties: the API and integrated systems.', CLOUD: 'Affected parties: cloud resources of the organization.',
  SUPPLY_CHAIN: 'Affected parties: third-party software components.', DISCOVERY: 'Affected parties: the public asset inventory.',
};

/** Engine texts are "vi\n\nEN: en" followed by a JSON evidence dump; prefer the English part. */
export function englishPart(text: string | null | undefined): string {
  if (!text) return '';
  let t = text;
  if (/^\s*[[{]/.test(t)) return '';
  const json = t.search(/\n\n[[{]/);
  if (json >= 0) t = t.slice(0, json);
  const en = t.indexOf('\n\nEN:');
  return (en >= 0 ? t.slice(en + 5) : t).trim();
}
const str = (v: unknown): string => (v == null ? '' : typeof v === 'string' ? v : Array.isArray(v) ? v.map(str).join(', ') : JSON.stringify(v));
const safeJson = (s: string): Record<string, unknown> | null => { try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; } };

const shellArg = (s: string): string => "'" + s.replace(/'/g, "'\"'\"'") + "'";
export function reproStepsEn(kind: string | undefined, d: Record<string, unknown> | null, target: string, host: string): string[] {
  const clean = redactValue(d) as Record<string, unknown> | null;
  d = clean;
  if (kind === 'HEADER' && d) {
    const url = redact(str(d.url) || target, 1000) ?? '';
    return [`Within the approved scope, inspect response headers: curl --head --max-time 15 -- ${shellArg(url)}`,
      d.header ? `Inspect the ${str(d.header)} header.` : 'Inspect the response headers.',
      `Observed: ${d.observed == null || d.observed === '' ? 'header not present' : str(d.observed)}.`];
  }
  if (kind === 'HTTP_EXCHANGE' && d) {
    const method = str(d.method).toUpperCase();
    return [!method || ['GET', 'HEAD', 'OPTIONS'].includes(method)
      ? `Within the approved scope, review the recorded ${method || 'HTTP'} exchange for ${str(d.url) || target}.`
      : `Review the recorded ${method} exchange offline; it is not a read-only reproduction step.`,
      d.status ? `Observed: HTTP ${str(d.status)}.` : 'Compare the response indicator with the stored evidence.'];
  }
  if (kind === 'DNS_RECORD' && d) {
    const type = /^(A|AAAA|TXT|MX|NS|CAA|CNAME|SOA|DNSKEY|DS)$/.test(str(d.type)) ? str(d.type) : 'TXT';
    return [`Query the approved DNS name: dig +short -t ${type} -q ${shellArg(str(d.name) || host)}`,
      `Observed: ${str(d.answers ?? d.records ?? d.value ?? d.observed) || 'no record'}.`];
  }
  if (kind === 'TLS_CERT' || (d && typeof d.protocol === 'string')) {
    let port = '443';
    try { port = new URL(/^https?:/.test(target) ? target : `https://${target}`).port || '443'; } catch { /* fallback */ }
    return [`Within the approved scope, inspect TLS: openssl s_client -connect ${shellArg(`${host}:${port}`)} -servername ${shellArg(host)} </dev/null`,
      'Compare protocol and certificate details with the recorded evidence; a handshake alone does not verify exploitability.'];
  }
  return ['Review the stored evidence below; exact reproduction details were not recorded.', 'Request a controlled re-check within the approved scope. Do not treat this draft as a validated exploit.'];
}

export async function gatherBugReport(db: D1Database, org: OrgContext, orgName: string, findingId: string): Promise<BugReport> {
  const pf = projectFilter(org, 'f.project_id');
  const f = await db.prepare(
    `SELECT f.*, a.name AS asset_name, a.identifier AS asset_identifier, a.type AS asset_type, a.environment, p.name AS project_name, e.name AS engine_name
       FROM findings f JOIN assets a ON a.id = f.asset_id AND a.org_id = f.org_id JOIN projects p ON p.id = f.project_id AND p.org_id = f.org_id
       LEFT JOIN engine_registry e ON e.id = f.engine_id
      WHERE f.id = ? AND f.org_id = ? AND ${pf.sql}`,
  ).bind(findingId, org.orgId, ...pf.binds).first<Record<string, unknown>>();
  if (!f) throw notFound();
  const ev = (await db.prepare('SELECT kind, data, observed_at FROM finding_evidence WHERE org_id = ? AND finding_id = ? ORDER BY observed_at DESC LIMIT 3')
    .bind(org.orgId, findingId).all<{ kind: string; data: string; observed_at: string }>()).results;
  let refs: { type: string; value: string }[] = [];
  try { const v = JSON.parse(String(f.refs ?? '[]')); if (Array.isArray(v)) refs = v.filter((x) => x && typeof x.value === 'string').slice(0, 15); } catch { /* none */ }
  const weaknesses = refs.filter((r) => /^CWE-\d+$/i.test(r.value)).map((r) => r.value.toUpperCase());
  const owasp = refs.filter((r) => r.type === 'OWASP').map((r) => r.value);
  const references = [
    ...weaknesses.map((w) => `https://cwe.mitre.org/data/definitions/${w.slice(4)}.html`),
    ...(f.cve ? [`https://nvd.nist.gov/vuln/detail/${String(f.cve)}`] : []),
    ...refs.filter((r) => /^https?:\/\//.test(r.value)).map((r) => r.value),
  ];
  const target = String(f.location ?? f.asset_identifier);
  const host = (() => { try { return new URL(/^https?:/.test(target) ? target : `https://${target}`).hostname; } catch { return String(f.asset_identifier); } })();
  const first = ev[0] ? safeJson(ev[0].data) : null;
  const evidence = ev.map((e) => {
    const d = redactValue(safeJson(e.data)) as Record<string, unknown> | null;
    const fields: [string, string][] = d ? Object.entries(d).filter(([, v]) => v !== null && v !== '').map(([k, v]) => [k, redact(str(v), 600) ?? '']) : [['data', redact(e.data, 1200) ?? '']];
    return { kind: e.kind, observed_at: e.observed_at, fields };
  });
  if (!evidence.length && f.evidence) {
    const raw = String(f.evidence); const j = raw.search(/\n\n[[{]/);
    if (j >= 0) evidence.push({ kind: 'TEXT', observed_at: String(f.last_seen_at), fields: [['data', redact(raw.slice(j + 2), 1500) ?? '']] });
  }
  const rated = ratingOf(f.rule_id as string | null);
  if (rated) { f.severity = rated.severity; f.cvss = rated.cvss; }
  const vector = rated?.vector ?? null;
  const sev = String(f.severity);
  const title = String(f.title);
  const description = englishPart(String(f.evidence ?? '')) || `${title} was observed on ${String(f.asset_identifier)}${f.location ? ` (${String(f.location)})` : ''}.`;
  const t = new Date().toISOString();
  const ts = t.slice(0, 19).replace('T', '-').replace(/:/g, '');
  const report: BugReport = {
    report_id: `NP-VR-${ts}-${findingId.replace(/^[a-z]+_/, '').slice(0, 8).toUpperCase()}`, generated_at: t, org_name: orgName,
    finding: {
      id: findingId, title, severity: sev, status: String(f.status), cvss: f.cvss == null ? null : Number(f.cvss), cve: (f.cve as string) ?? null, kev: f.kev === 1,
      confidence: (f.confidence as string) ?? null, category: (f.category as string) ?? null, rule_id: (f.rule_id as string) ?? null, engine_id: (f.engine_id as string) ?? null,
      engine_name: (f.engine_name as string) ?? null, location: (f.location as string) ?? null, first_seen_at: String(f.first_seen_at), last_seen_at: String(f.last_seen_at),
      due_at: (f.due_at as string) ?? null, verification_status: (f.verification_status as string) ?? null, vector,
    },
    asset: { name: String(f.asset_name), identifier: String(f.asset_identifier), type: String(f.asset_type), environment: String(f.environment), project: String(f.project_name) },
    weaknesses, owasp, references: [...new Set(references)].slice(0, 12),
    summary: `${title} affects ${String(f.asset_identifier)} (${String(f.environment)}). Severity: ${sev}${vector ? ` (CVSS v3.1 ${Number(f.cvss).toFixed(1)}, ${vector})` : f.cvss != null ? ` (source score ${f.cvss}; CVSS version/vector not recorded)` : ''}.`,
    description: redact(description, 4000) ?? '',
    recommendation: redact(englishPart(String(f.recommendation ?? '')) || 'Apply the vendor / standard guidance referenced below, then request a re-check to verify the fix.', 3000) ?? '',
    evidence, steps: reproStepsEn(ev[0]?.kind, first, target, host),
    impact: `${IMPACT_EN[sev] ?? 'Impact has not been verified.'} ${f.category ? CATEGORY_EN[String(f.category)] ?? '' : ''}`.trim(),
    prerequisites: 'Use only the approved asset, origin, path and port. No target test identity or exploit prerequisites are documented in this finding. Do not substitute platform credentials.',
    expected: 'The affected control should satisfy the remediation and referenced security guidance; verify the application-specific expected behavior with its owner.',
    actual: evidence.length ? 'The scanner recorded the observations in the evidence section. This report does not assert a successful exploit.' : 'No structured evidence was stored. Manual verification is required.',
    limitations: ['This is an evidence-based draft for triage, not a certification of standards compliance.',
      vector ? 'The CVSS vector rates this kind of weakness in general; adjust it to the deployment context.' : 'CVSS vector and version are not stored with this finding; no score is calculated or inferred from severity.',
      'Impact and prerequisites must be validated before external disclosure.',
      ...(evidence.length ? ['Evidence is redacted and bounded; some reproduction details may be omitted.'] : ['Missing evidence: reproduction is incomplete.'])],
  };
  return redactValue(report) as BugReport;
}

export function bugReportMarkdown(r: BugReport): string {
  // Escape Markdown control/HTML characters in all stored text, including table cells.
  const escape = (x: unknown): any => typeof x === 'string' ? x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/([\\`*_[\]{}|])/g, '\\$1').replace(/\r?\n/g, ' ') : Array.isArray(x) ? x.map(escape) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k,v]) => [k, escape(v)])) : x;
  r = escape(r) as BugReport;
  const f = r.finding;
  // Parse generated_at for full datetime display
  const genDate = new Date(r.generated_at);
  const genDateStr = genDate.toISOString().slice(0, 19).replace('T', ' ');
  const lines = [
    `# ${f.title}`, '',
    `**Report ID:** ${r.report_id}  `,
    `**Organization:** ${r.org_name}  `,
    `**Date/Time (UTC):** ${genDateStr}  `,
    `**Severity:** ${severityText(f)}  `,
    `**CVSS Band:** ${CVSS_BAND[f.severity] ?? 'N/A'}  `,
    `**Weaknesses (CWE/OWASP):** ${[...r.weaknesses, ...r.owasp.map((o) => `OWASP ${o}`)].join(', ') || '—'}  `,
    `**Asset:** ${r.asset.name} — ${r.asset.identifier} (${r.asset.type}, ${r.asset.environment})  `,
    `**Project:** ${r.asset.project}  `,
    `**Location:** ${f.location ?? '—'}  `,
    `**Status:** ${f.status}${f.verification_status ? ` / retest: ${f.verification_status}` : ''}  `,
    `**Confidence:** ${f.confidence ?? '—'}  `,
    `**Detected by:** ${f.engine_name ?? f.engine_id ?? '—'}${f.rule_id ? ` · rule ${f.rule_id}` : ''}  `,
    `**CVE:** ${f.cve ?? '—'}  `,
    `**KEV Listed:** ${f.kev ? 'Yes' : 'No'}  `,
    '', '---', '',
    '## Summary', r.summary, '',
    '## Description', r.description, '',
    '## Preconditions and Scope', r.prerequisites, '',
    '## Expected Result', r.expected, '',
    '## Actual Result', r.actual, '',
    '## Steps to Reproduce (Read-Only)', ...r.steps.map((s, i) => `${i + 1}. ${s}`), '',
    '## Proof of Concept (Redacted Evidence)', ...(r.evidence.length ? r.evidence : [{ kind: 'MISSING', observed_at: r.generated_at, fields: [['evidence', 'No stored evidence; manual verification required.']] }]).flatMap((e) => ['```', `[${e.kind} · ${e.observed_at}]`, ...e.fields.map(([k, v]) => `${k}: ${v}`), '```']), '',
    '## Impact', r.impact, '',
    '## Remediation', r.recommendation, '',
    '## Verification and Limitations', ...r.limitations.map(x => `- ${x}`), '',
    '## References', ...(r.references.length ? r.references.map((x) => `- ${x}`) : ['-']), '',
    '## Timeline',
    `- First detected: ${f.first_seen_at}`,
    `- Last observed: ${f.last_seen_at}`,
    `- Report generated: ${genDateStr} UTC`,
    `- Remediation due: ${f.due_at ?? '—'}`,
    '',
    '---',
    '*Generated by NoosPire from an authorized, non-destructive assessment. Sensitive values in evidence are redacted. This is an evidence-based draft for triage, not a certification of standards compliance.*',
  ];
  return lines.join('\n');
}
