// Redact secrets and personal data BEFORE anything is stored, logged or exported.
// Applied to finding evidence, import errors, audit meta and report content.

const RULES: [RegExp, string][] = [
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED:jwt]'],
  // Bearer / Basic auth headers
  [/\b(authorization|proxy-authorization)\s*[:=]\s*("?)(bearer|basic|token)\s+[^\s"',;]+/gi, '$1: $2$3 [REDACTED]'],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]'],
  // Cookies
  [/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]'],
  // Our own tokens and common vendor keys
  [/\b(?:nst|nrn)_[a-z0-9]+_[a-z0-9]+\b/gi, '[REDACTED:token]'],
  [/\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9]{16,}\b/g, '[REDACTED:key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack-token]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private-key]'],
  // key=value secrets (password, secret, api_key, token, …)
  [/\b(pass(word)?|passwd|pwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret|token|private[_-]?key)\b(\s*["']?\s*[:=]\s*["']?)([^\s"'&,;}{]{3,})/gi, '$1$3[REDACTED]'],
];

// Personal data: masked everywhere except in a report an owner or administrator asked to see with real data.
const PERSONAL: [RegExp, string][] = [
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED:email]'],
  [/(?<![\d.])(\+?84|0)(3|5|7|8|9)\d{8}(?!\d)/g, '[REDACTED:phone]'],
  [/\b(?:\d[ -]?){13,19}\b/g, '[REDACTED:number]'],
];

/** Digits in the path of a public web address (".../khoa-hoc-2k9-1718000000000") are an id, not a phone or card number. */
const inUrlPath = (s: string, at: number) => /https?:\/\/[^\s"'<>?#@]*$/i.test(s.slice(Math.max(0, at - 600), at));

export function redact(input: string | null | undefined, maxLen = 8000, keepPersonal = false): string | null {
  if (input == null) return null;
  let s = String(input);
  for (const [re, rep] of RULES) s = s.replace(re, rep);
  if (!keepPersonal) for (const [re, rep] of PERSONAL) {
    s = s.replace(re, (...a) => (rep !== '[REDACTED:email]' && inUrlPath(String(a.at(-1)), Number(a.at(-2))) ? String(a[0]) : rep));
  }
  if (s.length > maxLen) s = s.slice(0, maxLen) + ' …[truncated]';
  return s;
}

/** Only NoosPire's own keys; for evidence an administrator allowed to be kept unmasked. */
export function redactOwnTokens(v: unknown, depth = 0): unknown {
  if (depth > 6) return '[…]';
  if (typeof v === 'string') return v.replace(/\b(?:nst|nrn)_[a-z0-9]+_[a-z0-9]+\b/gi, '[REDACTED:token]').slice(0, 2000);
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => redactOwnTokens(x, depth + 1));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactOwnTokens(x, depth + 1)]));
  return v;
}

/** Deep-redact a JSON-able value; drops keys that are secret by name. */
export function redactValue(v: unknown, depth = 0, keepPersonal = false): unknown {
  if (depth > 6) return '[…]';
  if (typeof v === 'string') return redact(v, 2000, keepPersonal);
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => redactValue(x, depth + 1, keepPersonal));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (/pass|secret|token|jwt|cookie|authorization|api[_-]?key|session|csrf/i.test(k)) { out[k] = '[REDACTED]'; continue; }
      out[k] = redactValue(val, depth + 1, keepPersonal);
    }
    return out;
  }
  return v;
}
