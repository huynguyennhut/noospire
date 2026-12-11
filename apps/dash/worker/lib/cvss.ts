// CVSS v3.1 base score (FIRST specification, section 7.1) from a vector string.
const W: Record<string, Record<string, number>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }, AC: { L: 0.77, H: 0.44 }, UI: { N: 0.85, R: 0.62 },
  C: { H: 0.56, L: 0.22, N: 0 }, I: { H: 0.56, L: 0.22, N: 0 }, A: { H: 0.56, L: 0.22, N: 0 },
};
const PR: Record<string, [number, number]> = { N: [0.85, 0.85], L: [0.62, 0.68], H: [0.27, 0.5] };
const roundUp = (x: number) => { const n = Math.round(x * 100_000); return n % 10_000 === 0 ? n / 100_000 : (Math.floor(n / 10_000) + 1) / 10; };

export function cvssScore(vector: string): number | null {
  const m = /^CVSS:3\.1\/AV:([NALP])\/AC:([LH])\/PR:([NLH])\/UI:([NR])\/S:([UC])\/C:([HLN])\/I:([HLN])\/A:([HLN])$/.exec(vector);
  if (!m) return null;
  const [, av, ac, pr, ui, s, c, i, a] = m;
  const changed = s === 'C';
  const iss = 1 - (1 - W.C[c]) * (1 - W.I[i]) * (1 - W.A[a]);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploit = 8.22 * W.AV[av] * W.AC[ac] * PR[pr][changed ? 1 : 0] * W.UI[ui];
  return roundUp(Math.min(changed ? 1.08 * (impact + exploit) : impact + exploit, 10));
}
export const cvssSeverity = (n: number): 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO' => (n >= 9 ? 'CRITICAL' : n >= 7 ? 'HIGH' : n >= 4 ? 'MEDIUM' : n > 0 ? 'LOW' : 'INFO');
