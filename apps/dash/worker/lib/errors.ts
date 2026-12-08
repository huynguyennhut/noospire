// Uniform API errors: { error: { code, message, details? } }.
export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export const notFound = () => new HttpError(404, 'not_found', 'Not found');
export const badRequest = (message: string, details?: unknown) => new HttpError(400, 'bad_request', message, details);
export const conflict = (message: string) => new HttpError(409, 'conflict', message);

/* ---- Additive (core agent): validation + bounded body reading helpers. ---- */
export const validationError = (issues: unknown) => new HttpError(422, 'validation', 'Invalid input', issues);
export const tooLarge = (maxBytes: number) => new HttpError(413, 'too_large', `Body exceeds ${maxBytes} bytes`);
export const forbidden = (message = 'Forbidden') => new HttpError(403, 'forbidden', message);

/** zod parse → 422 `validation` with issues in details. */
export function parseWith<T>(schema: { safeParse(d: unknown): { success: true; data: T } | { success: false; error: { issues: unknown } } }, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw validationError(r.error.issues);
  return r.data;
}

/** Reads the request body as text, aborting with 413 once it exceeds maxBytes (streams; never buffers more). */
export async function readBodyText(req: { header(name: string): string | undefined; raw: Request }, maxBytes: number): Promise<string> {
  const len = Number(req.header('content-length') || '0');
  if (len > maxBytes) throw tooLarge(maxBytes);
  const body = req.raw.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw tooLarge(maxBytes); }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { all.set(ch, off); off += ch.byteLength; }
  return new TextDecoder().decode(all);
}

/** JSON body ≤ maxBytes (default 64 KiB); malformed JSON → 400. */
export async function readJsonBody(req: { header(name: string): string | undefined; raw: Request }, maxBytes = 64 * 1024): Promise<unknown> {
  const text = await readBodyText(req, maxBytes);
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw badRequest('Malformed JSON body'); }
}
