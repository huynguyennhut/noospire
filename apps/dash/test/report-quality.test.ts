// CVSS v3.1 calculator (checked against published FIRST examples), issue grouping, engine severity calibration.
import { describe, expect, it } from 'vitest';
import { cvssScore } from '../worker/lib/cvss';
import { groupFindings, isScannerNoise, ratingOf } from '../worker/lib/finding-catalog';

describe('CVSS v3.1', () => {
  it('matches published scores', () => {
    const known: [string, number][] = [
      ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 9.8], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', 10], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', 6.1],
      ['CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N', 6.4], ['CVSS:3.1/AV:N/AC:H/PR:N/UI:R/S:U/C:L/I:N/A:N', 3.1], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N', 7.5],
      ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N', 5.3], ['CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H', 7.8], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N', 0],
    ];
    for (const [v, n] of known) expect(cvssScore(v), v).toBe(n);
    expect(cvssScore('CVSS:3.0/garbage')).toBeNull();
  });
});
describe('issues', () => {
  const f = (rule_id: string, asset_identifier: string, location: string, severity = 'MEDIUM', status = 'NEW') =>
    ({ title: rule_id, rule_id, severity: severity as never, status, cvss: null, asset_name: asset_identifier, asset_identifier, location });
  it('merges the same weakness from several engines and pages, drops noise and closed findings', () => {
    const g = groupFindings([
      f('ZAP-10038', 'https://a.example.com', 'https://a.example.com/1'), f('ZAP-10038', 'https://a.example.com', 'https://a.example.com/2'), f('csp_missing', 'b.example.com', 'https://b.example.com/', 'LOW'),
      f('NUCLEI-http-missing-security-headers:content-security-policy', 'a.example.com', 'https://a.example.com/', 'INFO'),
      f('ZAP-10116', 'https://a.example.com', 'x', 'LOW'), f('ZAP-10020', 'https://a.example.com', 'x', 'MEDIUM', 'FALSE_POSITIVE'), f('custom-rule', 'https://a.example.com', 'x', 'HIGH'),
    ]);
    expect(g.map((x) => [x.issue?.key ?? x.rule_id, x.count, x.severity, x.affected.length])).toEqual([['custom-rule', 1, 'HIGH', 1], ['csp', 4, 'LOW', 2]]);
  });
  it('rates a known weakness the same whichever engine reports it', () => {
    expect(ratingOf('ZAP-10020')).toEqual(ratingOf('clickjacking'));
    expect(ratingOf('TLS-CERT-EXPIRED')).toMatchObject({ severity: 'MEDIUM', cvss: 5.4 });
    expect(ratingOf('some-unknown-rule')).toBeNull();
    expect(isScannerNoise('ZAP-10116')).toBe(true);
    expect(isScannerNoise('ZAP-10109')).toBe(false);
  });
});
