// OWNER: assets agent (round 3). OpenAPI 3.x import → api_endpoints.
// - JSON is parsed with JSON.parse. YAML is parsed by a small, safe subset parser below (no new
//   dependency): block mappings/sequences, flow collections, quoted/plain scalars, block scalars
//   (| >, chomping), comments, a single document. Anchors, aliases, tags, merge keys, complex keys
//   and multi-document streams are rejected (415 unsupported_yaml_feature: convert to JSON).
//   No code execution, no custom types; depth and node count are bounded.
// - `$ref`s are never fetched. Local path-item refs (`#/…`) are resolved inside the document;
//   anything else is skipped and counted.

export class YamlError extends Error {
  constructor(message: string, public unsupported = false) { super(message); }
}

const MAX_DEPTH = 64;
const MAX_NODES = 250_000;

interface Line { indent: number; text: string; raw: string; no: number }

/** Removes a trailing comment (`#` after whitespace, outside quotes). */
function stripComment(s: string): string {
  let q: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (q === '"' && ch === '\\') { i++; continue; }
      if (ch === q) {
        if (q === "'" && s[i + 1] === "'") { i++; continue; }
        q = null;
      }
      continue;
    }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s[{,:]/.test(s[i - 1]))) { q = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s.trimEnd();
}

class YamlParser {
  private lines: Line[];
  private i = 0;
  private nodes = 0;

  constructor(src: string) {
    const raw = src.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
    const lines: Line[] = [];
    let started = false;
    raw.forEach((r, no) => {
      if (/\t/.test(r.match(/^\s*/)![0])) throw new YamlError(`Tab indentation at line ${no + 1}`);
      const t = r.trim();
      if (!started && !lines.length && (t.startsWith('%') || t === '---' || t.startsWith('--- '))) {
        if (t.startsWith('--- ')) lines.push({ indent: 0, text: t.slice(4), raw: r.replace(/^---/, '   '), no });
        started = t.startsWith('---');
        return;
      }
      if (t === '---' || t.startsWith('--- ')) throw new YamlError('Multiple YAML documents are not supported', true);
      if (t === '...') return;
      lines.push({ indent: r.length - r.trimStart().length, text: stripComment(r.trim()), raw: r, no });
    });
    this.lines = lines;
  }

  private count() { if (++this.nodes > MAX_NODES) throw new YamlError('Document too complex'); }
  private skipBlank() { while (this.i < this.lines.length && this.lines[this.i].text === '') this.i++; }
  private peek(): Line | undefined { this.skipBlank(); return this.lines[this.i]; }

  parse(): unknown {
    const l = this.peek();
    if (!l) return null;
    const v = this.block(l.indent, 0);
    const rest = this.peek();
    if (rest) throw new YamlError(`Unexpected content at line ${rest.no + 1}`);
    return v;
  }

  private block(indent: number, depth: number): unknown {
    if (depth > MAX_DEPTH) throw new YamlError('Nesting too deep');
    const l = this.peek();
    if (!l || l.indent < indent) return null;
    if (l.text === '-' || l.text.startsWith('- ')) return this.seq(l.indent, depth);
    if (keySplit(l.text)) return this.map(l.indent, depth);
    this.i++;
    return this.inline(l.text, l.indent, depth, l.no);
  }

  /** Inline value with continuation lines indented deeper than `parentIndent`. */
  private inline(text: string, parentIndent: number, depth: number, no: number): unknown {
    let s = text;
    for (;;) {
      const n = this.peek();
      if (!n || n.indent <= parentIndent) break;
      s += ' ' + n.text;
      this.i++;
    }
    return scalarOrFlow(s.trim(), depth, no, () => this.count());
  }

  private blockScalar(header: string, parentIndent: number): string {
    const m = /^([|>])([+-]?)(\d?)([+-]?)$/.exec(header);
    if (!m) throw new YamlError('Bad block scalar header');
    const folded = m[1] === '>';
    const chomp = m[2] || m[4];
    const out: string[] = [];
    let contentIndent = m[3] ? parentIndent + Number(m[3]) : -1;
    while (this.i < this.lines.length) {
      const l = this.lines[this.i];
      const blank = l.raw.trim() === '';
      if (!blank && l.indent <= parentIndent) break;
      if (!blank && contentIndent < 0) contentIndent = l.indent;
      if (!blank && l.indent < contentIndent) break;
      out.push(blank ? '' : l.raw.slice(contentIndent));
      this.i++;
    }
    let body: string;
    if (folded) {
      body = '';
      out.forEach((ln, k) => {
        if (k === 0) body = ln;
        else if (ln === '' || out[k - 1] === '' || /^\s/.test(ln)) body += '\n' + ln;
        else body += ' ' + ln;
      });
    } else body = out.join('\n');
    const trimmed = body.replace(/\n+$/, '');
    if (chomp === '-') return trimmed;
    if (chomp === '+') return body + '\n';
    return trimmed + '\n';
  }

  private value(rest: string, indent: number, depth: number, no: number, seqItem = false): unknown {
    if (rest === '') {
      const n = this.peek();
      if (!n) return null;
      if (n.indent > indent) return this.block(n.indent, depth + 1);
      if (!seqItem && n.indent === indent && (n.text === '-' || n.text.startsWith('- '))) return this.seq(indent, depth + 1);
      return null;
    }
    if (/^[|>][+-]?\d?[+-]?$/.test(rest)) return this.blockScalar(rest, indent);
    return this.inline(rest, indent, depth, no);
  }

  private map(indent: number, depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = Object.create(null);
    for (;;) {
      const l = this.peek();
      if (!l || l.indent !== indent) break;
      if (l.text === '-' || l.text.startsWith('- ')) break;
      const kv = keySplit(l.text);
      if (!kv) throw new YamlError(`Expected "key: value" at line ${l.no + 1}`);
      this.count();
      this.i++;
      if (kv.key === '<<') throw new YamlError('Merge keys are not supported', true);
      out[kv.key] = this.value(kv.rest, indent, depth, l.no);
    }
    return { ...out };
  }

  private seq(indent: number, depth: number): unknown[] {
    const out: unknown[] = [];
    for (;;) {
      const l = this.peek();
      if (!l || l.indent !== indent || !(l.text === '-' || l.text.startsWith('- '))) break;
      this.count();
      const rest = l.text === '-' ? '' : l.text.slice(2).trimStart();
      if (rest === '') { this.i++; out.push(this.value('', indent, depth, l.no, true)); continue; }
      // "- key: value" starts a mapping whose column is where `key` begins.
      const col = l.indent + (l.text.length - rest.length);
      if (keySplit(rest) || rest === '-' || rest.startsWith('- ')) {
        this.lines[this.i] = { ...l, indent: col, text: rest };
        out.push(this.block(col, depth + 1));
        continue;
      }
      this.i++;
      out.push(this.value(rest, col - 1, depth, l.no, true));
    }
    return out;
  }
}

/** Splits `key: rest` (key plain or quoted). Returns null when the line is not a mapping entry. */
function keySplit(text: string): { key: string; rest: string } | null {
  if (text.startsWith('? ')) throw new YamlError('Complex mapping keys are not supported', true);
  let key: string;
  let after: string;
  if (text.startsWith('"') || text.startsWith("'")) {
    const q = text[0];
    let j = 1;
    for (; j < text.length; j++) {
      if (q === '"' && text[j] === '\\') { j++; continue; }
      if (text[j] === q) { if (q === "'" && text[j + 1] === "'") { j++; continue; } break; }
    }
    if (j >= text.length) return null;
    key = unquote(text.slice(0, j + 1));
    after = text.slice(j + 1);
    if (!(after === ':' || after.startsWith(': '))) return null;
  } else {
    if (/^[[{]/.test(text)) return null;
    const m = /^([^#]*?)\s*:(\s|$)/.exec(text);
    if (!m) return null;
    key = m[1];
    after = text.slice(m[0].length - (m[2] ? 1 : 0));
    if (!key || /^[&*!]/.test(key)) { if (/^[&*!]/.test(key)) throw new YamlError('Anchors, aliases and tags are not supported', true); return null; }
    if (!after.startsWith(':')) after = ':' + after;
  }
  return { key, rest: after.slice(1).trim() };
}

function unquote(s: string): string {
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  try { return JSON.parse(s.replace(/\\\//g, '/').replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1').replace(/\t/g, '\\t')) as string; } catch {
    throw new YamlError('Bad double-quoted string');
  }
}

function plainScalar(s: string): unknown {
  if (s === '' || s === '~' || /^(null|Null|NULL)$/.test(s)) return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^[-+]?\d+$/.test(s) && s.replace(/^[-+]/, '').length < 16) return Number(s);
  if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(s)) return Number(s);
  return s;
}

function scalarOrFlow(s: string, depth: number, no: number, count: () => void): unknown {
  if (/^[&*!]/.test(s)) throw new YamlError('Anchors, aliases and tags are not supported', true);
  if (s.startsWith('[') || s.startsWith('{')) {
    const p = new FlowParser(s, depth, count);
    const v = p.value();
    p.ws();
    if (p.pos !== s.length) throw new YamlError(`Unexpected text after flow collection at line ${no + 1}`);
    return v;
  }
  if (s.startsWith('"') || s.startsWith("'")) {
    const p = new FlowParser(s, depth, count);
    const v = p.quoted();
    p.ws();
    if (p.pos !== s.length) throw new YamlError(`Unexpected text after string at line ${no + 1}`);
    return v;
  }
  return plainScalar(s);
}

class FlowParser {
  pos = 0;
  constructor(private s: string, private depth: number, private count: () => void) {}
  ws() { while (this.pos < this.s.length && /\s/.test(this.s[this.pos])) this.pos++; }
  quoted(): string {
    const q = this.s[this.pos];
    let j = this.pos + 1;
    for (; j < this.s.length; j++) {
      if (q === '"' && this.s[j] === '\\') { j++; continue; }
      if (this.s[j] === q) { if (q === "'" && this.s[j + 1] === "'") { j++; continue; } break; }
    }
    if (j >= this.s.length) throw new YamlError('Unterminated string');
    const v = unquote(this.s.slice(this.pos, j + 1));
    this.pos = j + 1;
    return v;
  }
  plain(stopColon: boolean): unknown {
    const start = this.pos;
    while (this.pos < this.s.length) {
      const ch = this.s[this.pos];
      if (ch === ',' || ch === ']' || ch === '}') break;
      if (stopColon && ch === ':' && (this.pos + 1 >= this.s.length || /[\s,\]}]/.test(this.s[this.pos + 1]))) break;
      this.pos++;
    }
    return plainScalar(this.s.slice(start, this.pos).trim());
  }
  value(stopColon = false): unknown {
    this.ws();
    this.count();
    const ch = this.s[this.pos];
    if (ch === '[' || ch === '{') {
      if (++this.depth > MAX_DEPTH) throw new YamlError('Nesting too deep');
      const v = ch === '[' ? this.list() : this.obj();
      this.depth--;
      return v;
    }
    if (ch === '"' || ch === "'") return this.quoted();
    if (ch === '&' || ch === '*' || ch === '!') throw new YamlError('Anchors, aliases and tags are not supported', true);
    return this.plain(stopColon);
  }
  list(): unknown[] {
    this.pos++;
    const out: unknown[] = [];
    for (;;) {
      this.ws();
      if (this.s[this.pos] === ']') { this.pos++; return out; }
      out.push(this.value());
      this.ws();
      if (this.s[this.pos] === ',') { this.pos++; continue; }
      if (this.s[this.pos] === ']') { this.pos++; return out; }
      throw new YamlError('Bad flow sequence');
    }
  }
  obj(): Record<string, unknown> {
    this.pos++;
    const out: Record<string, unknown> = Object.create(null);
    for (;;) {
      this.ws();
      if (this.s[this.pos] === '}') { this.pos++; return { ...out }; }
      const k = this.value(true);
      this.ws();
      let v: unknown = null;
      if (this.s[this.pos] === ':') { this.pos++; v = this.value(); }
      out[String(k)] = v;
      this.ws();
      if (this.s[this.pos] === ',') { this.pos++; continue; }
      if (this.s[this.pos] === '}') { this.pos++; return { ...out }; }
      throw new YamlError('Bad flow mapping');
    }
  }
}

export function parseYaml(src: string): unknown {
  return new YamlParser(src).parse();
}

// ---------- OpenAPI extraction ----------
export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
export const MAX_OPERATIONS = 5000;

export interface Endpoint { method: string; path: string; operation_id: string | null; summary: string | null; auth_schemes: string[]; deprecated: boolean }
export class OpenApiError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function localRef(doc: Obj, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let cur: unknown = doc;
  for (const part of ref.slice(2).split('/')) {
    const k = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(cur) || !(k in cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

function schemes(sec: unknown): string[] {
  if (!Array.isArray(sec)) return [];
  const out = new Set<string>();
  for (const req of sec) {
    if (!isObj(req)) continue;
    const keys = Object.keys(req);
    if (!keys.length) out.add('anonymous');
    for (const k of keys) out.add(k.slice(0, 100));
  }
  return [...out].slice(0, 20);
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

export function parseSpec(text: string): Obj {
  const t = text.replace(/^﻿/, '').trimStart();
  let doc: unknown;
  if (t.startsWith('{')) {
    try { doc = JSON.parse(t); } catch { throw new OpenApiError('openapi_invalid', 'Malformed JSON'); }
  } else {
    doc = parseYaml(t);
  }
  if (!isObj(doc)) throw new OpenApiError('openapi_invalid', 'The document is not an object');
  return doc;
}

export function extractEndpoints(doc: Obj): { endpoints: Endpoint[]; version: string; title: string | null; skipped_refs: number; truncated: boolean } {
  if ('swagger' in doc) throw new OpenApiError('openapi_version', 'Swagger 2.0 is not supported; convert to OpenAPI 3.x');
  const version = typeof doc.openapi === 'string' ? doc.openapi : String(doc.openapi ?? '');
  if (!/^3\.\d+(\.\d+)?/.test(version)) throw new OpenApiError('openapi_version', 'Only OpenAPI 3.x documents are supported');
  if (!isObj(doc.paths)) throw new OpenApiError('openapi_invalid', 'The document has no "paths" object');
  const rootSec = doc.security;
  const endpoints: Endpoint[] = [];
  let skipped = 0;
  let truncated = false;
  for (const [path, rawItem] of Object.entries(doc.paths)) {
    if (!path.startsWith('/') || path.length > 1000) continue;
    let item: unknown = rawItem;
    if (isObj(item) && typeof item.$ref === 'string') {
      const resolved = localRef(doc, item.$ref);
      if (!isObj(resolved)) { skipped++; continue; }
      item = { ...resolved, ...Object.fromEntries(Object.entries(item).filter(([k]) => k !== '$ref')) };
    }
    if (!isObj(item)) continue;
    for (const m of HTTP_METHODS) {
      const op = item[m];
      if (!isObj(op)) continue;
      if (endpoints.length >= MAX_OPERATIONS) { truncated = true; break; }
      endpoints.push({
        method: m.toUpperCase(), path,
        operation_id: str(op.operationId, 200),
        summary: str(op.summary, 300) ?? str(op.description, 300),
        auth_schemes: schemes(op.security !== undefined ? op.security : rootSec),
        deprecated: op.deprecated === true,
      });
    }
  }
  const info = isObj(doc.info) ? doc.info : {};
  return { endpoints, version, title: str(info.title, 200), skipped_refs: skipped, truncated };
}
