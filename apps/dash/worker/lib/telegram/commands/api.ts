// Shared plumbing for the Telegram feature screens (assets, findings, scan, AI, reports, scope, monitor).
//
// The bot is "another client of the same API rules": state changes and listings go through the SAME route
// handlers the dash uses (routes/findings, scope, discovery, reports, monitors, assets), mounted on an in-process
// Hono app whose org/user come from the chat's re-resolved membership (never from Telegram input). The route's own
// requirePerm/projectFilter checks run again on top of the registry's RBAC check. Lib functions that take a Hono
// Ctx (ai-features, findingDetail, queryFindings) get a minimal shim with the same org/user.
import { Hono } from 'hono';
import type { AppEnv, Ctx, OrgContext, SessionUser } from '../../types';
import { HttpError } from '../../errors';
import { redact } from '../../redact';
import assetsRoutes from '../../../routes/assets';
import findingsRoutes from '../../../routes/findings';
import scopeRoutes from '../../../routes/scope';
import discoveryRoutes from '../../../routes/discovery';
import reportsRoutes from '../../../routes/reports';
import monitorsRoutes from '../../../routes/monitors';
import { automationRoutes, batchRoutes } from '../../../routes/automation';
import scansRoutes from '../../../routes/scans';
import intelRoutes from '../../../routes/intel';
import { esc } from '../render';
import type { TgCtx } from '../types';

export const SEV_ICON: Record<string, string> = { CRITICAL: '🔴', HIGH: '🟠', MEDIUM: '🟡', LOW: '🟢', INFO: '⚪' };
const SEV_VI: Record<string, string> = { CRITICAL: 'Nghiêm trọng', HIGH: 'Cao', MEDIUM: 'Trung bình', LOW: 'Thấp', INFO: 'Thông tin' };
export const sevName = (ctx: TgCtx, s: string) => (ctx.lang === 'en' ? s.charAt(0) + s.slice(1).toLowerCase() : SEV_VI[s] ?? s);
export const short = (s: unknown, n: number) => { const x = String(s ?? ''); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
/** Untrusted stored text → redacted, trimmed, HTML-escaped. */
export const safeText = (s: unknown, n: number) => esc(redact(String(s ?? ''), n) ?? '');

/* ---------------- in-process API bridge ---------------- */
const who = new WeakMap<Request, { org: OrgContext; user: SessionUser }>();
let bridgeApp: Hono<AppEnv> | null = null;
function bridge(): Hono<AppEnv> {
  if (bridgeApp) return bridgeApp;
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    const w = who.get(c.req.raw);
    if (!w) return c.json({ error: { code: 'forbidden', message: 'no actor' } }, 403);
    c.set('org', w.org);
    c.set('user', w.user);
    await next();
  });
  app.route('/assets', assetsRoutes);
  app.route('/findings', findingsRoutes);
  app.route('/scope', scopeRoutes);
  app.route('/discovery', discoveryRoutes);
  app.route('/reports', reportsRoutes);
  app.route('/monitors', monitorsRoutes);
  app.route('/automation', automationRoutes);
  app.route('/scan-batches', batchRoutes);
  app.route('/intel', intelRoutes);
  app.route('/', scansRoutes);
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as 400);
    console.error('telegram bridge', redact(err instanceof Error ? err.message : String(err), 200));
    return c.json({ error: { code: 'internal', message: 'Internal error' } }, 500);
  });
  bridgeApp = app;
  return app;
}

export interface ApiOut<T = any> { ok: boolean; status: number; body: T; code: string | null }

/** Retry config for idempotent GET requests on 429/5xx. */
const RETRY_CONFIG = { maxRetries: 3, baseDelayMs: 500, maxDelayMs: 8000, jitter: 0.25 };

/** Calls a tenant route as the chat's user in the chat's active org.
 * Retries idempotent GET requests on 429 (rate limited) or 5xx with exponential backoff + jitter. */
export async function api<T = any>(ctx: TgCtx, method: string, path: string, body?: unknown): Promise<ApiOut<T>> {
  if (!ctx.org || !ctx.user) return { ok: false, status: 403, body: null as T, code: 'forbidden' };

  const isIdempotent = method === 'GET' || method === 'HEAD';
  let attempt = 0;
  let lastRes: Response | null = null;
  let lastParsed: any = null;
  let lastStatus = 0;
  let lastCode: string | null = null;

  while (true) {
    const req = new Request(`https://bot.internal${path}`, {
      method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    who.set(req, { org: ctx.org, user: ctx.user });
    const res = await bridge().fetch(req, ctx.env);
    const text = await res.text();
    try { lastParsed = JSON.parse(text); } catch { lastParsed = null; }
    lastStatus = res.status;
    lastRes = res;
    lastCode = res.status >= 200 && res.status < 300 ? null : (lastParsed?.error?.code ?? `http_${res.status}`);

    const ok = res.status >= 200 && res.status < 300;
    if (ok) return { ok: true, status: res.status, body: lastParsed as T, code: null };

    // Retry on 429 or 5xx for idempotent requests
    const retryable = isIdempotent && (res.status === 429 || (res.status >= 500 && res.status < 600));
    if (retryable && attempt < RETRY_CONFIG.maxRetries) {
      attempt++;
      const delay = Math.min(RETRY_CONFIG.baseDelayMs * 2 ** (attempt - 1), RETRY_CONFIG.maxDelayMs);
      const jitter = delay * RETRY_CONFIG.jitter * Math.random();
      await new Promise((r) => setTimeout(r, delay + jitter));
      continue;
    }

    return { ok: false, status: lastStatus, body: lastParsed as T, code: lastCode };
  }
}

/** Minimal Hono-Ctx shim for lib functions that read c.env / c.get('org'|'user'). */
export function libCtx(ctx: TgCtx): Ctx {
  const vars: Record<string, unknown> = { org: ctx.org, user: ctx.user };
  return { env: ctx.env, get: (k: string) => vars[k], set: (k: string, v: unknown) => { vars[k] = v; } } as unknown as Ctx;
}

/* ---------------- error messages ---------------- */
const ERR: Record<string, [string, string]> = {
  report_failed: ['Tạo/gửi báo cáo gặp lỗi. Xem trạng thái phía trên; nếu đã dừng, hãy yêu cầu lại trong mục Báo cáo.', 'Report generation/delivery failed. Check the status above; if stopped, request it again from Reports.'],
  report_interrupted: ['Worker tạo báo cáo bị ngắt nhiều lần. Hãy yêu cầu lại trong mục Báo cáo hoặc liên hệ quản trị.', 'The report worker was interrupted repeatedly. Request it again from Reports or contact an administrator.'],
  telegram_http_503: ['Telegram tạm không khả dụng; tệp được giữ để gửi lại.', 'Telegram is temporarily unavailable; the file is retained for retry.'],
  telegram_http_429: ['Telegram đang giới hạn tốc độ; tệp được giữ để gửi lại.', 'Telegram is rate limiting uploads; the file is retained for retry.'],
  ownership_required: ['Tài sản chưa được xác minh quyền sở hữu (VERIFIED/INHERITED). Hãy xác minh trong trang quản trị trước khi quét.',
    'Asset ownership is not verified (VERIFIED/INHERITED). Verify it in the dash before scanning.'],
  scope_required: ['Tài sản chưa được duyệt vào phạm vi (IN_SCOPE). Duyệt trong mục Phạm vi trước khi quét.',
    'Asset is not approved as in scope (IN_SCOPE). Approve it under Scope before scanning.'],
  consent_required: ['Cấu hình này cần bạn xác nhận đồng ý.', 'This profile requires your consent.'],
  tier_unavailable: ['Mức kiểm tra này chưa được hỗ trợ.', 'This testing tier is not available.'],
  invalid_target: ['Loại tài sản này không quét được bằng công cụ mạng.', 'This asset type cannot be assessed by network engines.'],
  no_engines: ['Không có công cụ nào đang bật hỗ trợ loại tài sản này.', 'No enabled engine supports this asset type.'],
  concurrency_limit: ['Đang có quá nhiều lần quét chạy cùng lúc. Thử lại sau.', 'Too many scans are running at once. Try again later.'],
  third_party: ['Máy chủ này của bên thứ ba (CDN/SaaS): chỉ được kiểm tra cấu hình, không quét sâu.', 'This host is run by a third party (CDN/SaaS): configuration checks only, no deep scan.'],
  quota_scans: ['Đã hết hạn mức quét trong ngày.', 'Daily scan quota reached.'],
  tg_scan_rate: ['Bạn đã yêu cầu 5 lần quét qua Telegram trong 1 giờ qua. Thử lại sau.', 'You requested 5 scans via Telegram in the last hour. Try again later.'],
  org_inactive: ['Doanh nghiệp đang không hoạt động (chỉ đọc).', 'The organization is not active (read-only).'],
  not_found: ['Không tìm thấy (hoặc bạn không có quyền xem).', 'Not found (or you cannot see it).'],
  forbidden: ['Bạn không có quyền thực hiện thao tác này.', 'You do not have permission for this.'],
  conflict: ['Trạng thái đã thay đổi, không thể thực hiện.', 'The state changed; this cannot be done.'],
  invalid_transition: ['Không thể chuyển sang trạng thái này.', 'This status change is not allowed.'],
  validation: ['Dữ liệu không hợp lệ.', 'Invalid input.'],
  quota_reports: ['Đã hết hạn mức báo cáo trong ngày.', 'Daily report quota reached.'],
  quota_monitors: ['Đã đạt số lịch giám sát tối đa của gói.', 'Monitor limit of your plan reached.'],
  rate_limited: ['Thao tác quá nhanh, thử lại sau ít phút.', 'Too soon, try again in a few minutes.'],
  domain_required: ['Khám phá chỉ chạy trên tài sản loại DOMAIN.', 'Discovery runs on DOMAIN assets only.'],
  discovery_unavailable: ['Nguồn Certificate Transparency đang không khả dụng.', 'The Certificate Transparency source is unavailable.'],
  ai_not_configured: ['AI chưa được cấu hình cho doanh nghiệp này.', 'AI is not configured for this organization.'],
  ai_disabled: ['AI đang tắt cho doanh nghiệp này.', 'AI is turned off for this organization.'],
  ai_rate_limited: ['Bạn hỏi AI quá nhiều trong ít phút, thử lại sau.', 'Too many AI requests; try again in a few minutes.'],
  ai_budget_exhausted: ['Đã dùng hết hạn mức AI tháng này.', 'The monthly AI budget is used up.'],
  ai_citation_invalid: ['Câu trả lời AI trích dẫn dữ liệu không hợp lệ nên đã bị loại.', 'The AI answer cited invalid data and was discarded.'],
  ai_refused: ['AI từ chối trả lời yêu cầu này.', 'The AI declined this request.'],
  ai_upstream_busy: ['Dịch vụ AI đang bận, thử lại sau.', 'The AI service is busy; try again shortly.'],
  telegram_file_too_large: ['Tệp quá lớn để gửi qua Telegram — tải trong trang quản trị.', 'File too large for Telegram — download it in the dash.'],
  batch_active: ['Đang có một lô "quét tất cả" chạy — đợi xong hoặc dừng lô đó.', 'A scan-all batch is already running — wait for it or stop it.'],
  no_assets: ['Chưa có tài sản nào đã xác minh và trong phạm vi để quét.', 'No ownership-verified, in-scope asset to scan.'],
  invalid_bot_key: ['Secret key không đúng cho doanh nghiệp này (hoặc đã bị thu hồi / cấp lại).', 'The secret key is not valid for this organization (or was revoked / re-issued).'],
  owner_not_member: ['Người bật tự động quét không còn quyền quét — bật lại trong /auto.', 'Whoever enabled auto-scan can no longer scan — re-enable it in /auto.'],
  creator_not_member: ['Người tạo lô quét không còn quyền quét.', 'The batch creator can no longer scan.'],
  STARTED: ['Đã chạy', 'Started'],
};
export function errText(ctx: TgCtx, code: string | null | undefined): string {
  const m = ERR[code ?? ''];
  if (m) return ctx.t(m[0], m[1]);
  return ctx.t(`Không thực hiện được (${code ?? 'lỗi'}).`, `Could not do that (${code ?? 'error'}).`);
}
export const codeOf = (e: unknown) => (e instanceof HttpError ? e.code : (e as { code?: string })?.code ?? 'internal');

/** Resolves a typed asset reference (id, exact/partial name or identifier) within the member's projects. */
export async function findAsset(ctx: TgCtx, ref: string): Promise<{ id: string; name: string } | null> {
  const q = ref.trim().slice(0, 200);
  if (!q || !ctx.org) return null;
  const r = await api<{ items: { id: string; name: string; identifier: string }[] }>(ctx, 'GET', `/assets?size=20&q=${encodeURIComponent(q)}`);
  const items = r.ok ? r.body.items : [];
  const lc = q.toLowerCase();
  const exact = items.find((a) => a.id === q || a.name.toLowerCase() === lc || a.identifier.toLowerCase() === lc
    || a.identifier.toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '') === lc.replace(/^https?:\/\//, '').replace(/\/$/, ''));
  if (exact) return exact;
  if (/^ast_[a-z0-9]{8,}$/i.test(q)) {
    const one = await api<{ id: string; name: string }>(ctx, 'GET', `/assets/${encodeURIComponent(q)}`);
    return one.ok ? one.body : null;
  }
  return items.length === 1 ? items[0] : null;
}
