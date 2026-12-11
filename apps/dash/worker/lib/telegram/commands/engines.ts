// 🧰 Engine & hạ tầng in the bot.
//  - `engines` (any member with scan.read): engine catalog, health, whether a runner is online for runner engines,
//    and this org's scan queue.
//  - `infra` (platform admins only): runners, global queue, engine kill switches. Every change (create/disable/
//    enable a runner, enable/disable an engine) is SUPERADMIN-only and needs a fresh TOTP code typed in the chat —
//    the same second factor as the admin plane's step-up — and is written to platform_audit with via=telegram.
//  - A new runner token is shown once inside a spoiler and the message is deleted by the cron after 10 minutes.
import type { Env } from '../../types';
import { id as newId, now, parseJson } from '../../util';
import { manifestOf, type RegistryRow } from '../../orchestrator';
import { mintRunnerToken } from '../../../routes/runner-api';
import { platformAuditStmt, type PlatformAction } from '../../../admin/lib';
import { adminTotpLocked, platformAdminRole, verifyAdminTotp } from '../../admin-totp';
import { b, esc, tgCall, tgCallResult, type TgButton } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import type { TgAction, TgCommand, TgCtx, TgScreen } from '../types';
import { api, errText, short } from './api';
import { forceReply, setPending } from './input';

const HEALTH: Record<string, string> = { HEALTHY: '🟢', DEGRADED: '🟡', DOWN: '🔴', UNKNOWN: '⚪' };
const ONLINE_MS = 5 * 60_000;
export const TOKEN_MESSAGE_TTL_MIN = 10;

interface EngineItem { id: string; name: string; category: string; tier: string; execution: 'WORKER' | 'RUNNER'; health: string; enabled: boolean; version: string | null }
interface RunnerRow { id: string; name: string; token_prefix: string; engines: string; version: string | null; last_heartbeat_at: string | null; disabled_at: string | null; created_at: string; leased: number }

const online = (r: Pick<RunnerRow, 'last_heartbeat_at' | 'disabled_at'>) =>
  !r.disabled_at && !!r.last_heartbeat_at && Date.now() - new Date(r.last_heartbeat_at).getTime() < ONLINE_MS;
function ago(ctx: TgCtx, iso: string | null): string {
  if (!iso) return ctx.t('chưa bao giờ', 'never');
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (m < 1) return ctx.t('vừa xong', 'just now');
  if (m < 60) return ctx.t(`${m} phút trước`, `${m} min ago`);
  const h = Math.round(m / 60);
  return h < 48 ? ctx.t(`${h} giờ trước`, `${h} h ago`) : ctx.t(`${Math.round(h / 24)} ngày trước`, `${Math.round(h / 24)} d ago`);
}
const loadRunners = async (db: D1Database) => (await db.prepare(
  `SELECT r.id, r.name, r.token_prefix, r.engines, r.version, r.last_heartbeat_at, r.disabled_at, r.created_at,
          (SELECT COUNT(*) FROM scan_jobs j WHERE j.leased_by = r.id AND j.status = 'LEASED') AS leased
     FROM runners r ORDER BY r.disabled_at IS NOT NULL, r.created_at DESC LIMIT 20`).all<RunnerRow>()).results;

/* ---------------- engines (members) ---------------- */
export const enginesScreen: TgScreen = {
  name: 'engines', action: 'scan.read',
  keyboardLabel: { vi: '🧰 Engine', en: '🧰 Engines' },
  async render(ctx) {
    const r = await api<EngineItem[]>(ctx, 'GET', '/engines');
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'main' })] };
    const runners = await loadRunners(ctx.db);
    const live = new Set(runners.filter(online).flatMap((x) => parseJson<string[]>(x.engines, [])));
    const q = (await ctx.db.prepare(`SELECT status, COUNT(*) AS n FROM scan_jobs WHERE org_id = ? AND status IN ('QUEUED','LEASED') GROUP BY status`)
      .bind(ctx.org!.orgId).all<{ status: string; n: number }>()).results;
    const qn = (s: string) => q.find((x) => x.status === s)?.n ?? 0;
    const line = (e: EngineItem) => {
      const avail = !e.enabled ? '⏸' : e.execution === 'RUNNER' ? (live.has(e.id) ? '✅' : '⛔') : '✅';
      return `${avail} ${HEALTH[e.health] ?? '⚪'} ${b(e.name)} <code>${esc(e.id)}</code> · ${esc(e.tier)}`;
    };
    const worker = r.body.filter((e) => e.execution === 'WORKER');
    const runner = r.body.filter((e) => e.execution === 'RUNNER');
    const lines = [
      `🧰 ${b(ctx.t('Engine & hạ tầng quét', 'Scan engines & infrastructure'))}`,
      '',
      `⚡ ${b(ctx.t('Chạy trên nền tảng NoosPire', 'Built into NoosPire'))} (${worker.length})`,
      ...worker.map(line),
      '',
      `🛰 ${b(ctx.t('Cần runner tự host', 'Need a self-hosted runner'))} (${runner.length})`,
      ...(runner.length ? runner.map(line) : [esc(ctx.t('Chưa đăng ký engine runner nào.', 'No runner engines registered.'))]),
      '',
      `🖥 ${esc(ctx.t('Runner trực tuyến', 'Runners online'))}: ${b(runners.filter(online).length)}/${runners.filter((x) => !x.disabled_at).length}`,
      `📥 ${esc(ctx.t('Hàng đợi của doanh nghiệp', 'Your org queue'))}: ${esc(ctx.t(`${qn('QUEUED')} chờ · ${qn('LEASED')} đang chạy`, `${qn('QUEUED')} queued · ${qn('LEASED')} running`))}`,
      '',
      `<i>${esc(ctx.t('✅ sẵn sàng · ⛔ chưa có runner trực tuyến · ⏸ tạm tắt bởi nền tảng', '✅ ready · ⛔ no runner online · ⏸ disabled by the platform'))}</i>`,
    ];
    const rows: TgButton[][] = [[await screenButton(ctx, ctx.t('🔄 Làm mới', '🔄 Refresh'), 'engines')]];
    if (ctx.user && (await platformAdminRole(ctx.db, ctx.user.id))) rows.push([await screenButton(ctx, ctx.t('🏗 Quản trị hạ tầng', '🏗 Manage infrastructure'), 'infra')]);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

/* ---------------- infra (platform admins) ---------------- */
const notAdmin = async (ctx: TgCtx) => ({
  html: `🔒 ${esc(ctx.t('Chỉ quản trị viên nền tảng NoosPire mới xem được mục này.', 'Only NoosPire platform administrators can open this.'))}`,
  buttons: [await navRow(ctx, { screen: 'engines' })],
});

export const infraScreen: TgScreen = {
  name: 'infra', action: null,
  async render(ctx) {
    const role = ctx.user ? await platformAdminRole(ctx.db, ctx.user.id) : null;
    if (!role) return notAdmin(ctx);
    const db = ctx.db;
    const runners = await loadRunners(db);
    const [queue, failed, oldest, disabled] = await db.batch([
      db.prepare(`SELECT execution, status, COUNT(*) AS n FROM scan_jobs WHERE status IN ('QUEUED','LEASED') GROUP BY execution, status`),
      db.prepare(`SELECT COUNT(*) AS n FROM scan_jobs WHERE status IN ('FAILED','DEAD') AND finished_at > datetime('now','-1 day')`),
      db.prepare(`SELECT MIN(created_at) AS t FROM scan_jobs WHERE status = 'QUEUED' AND execution = 'RUNNER'`),
      db.prepare(`SELECT id FROM engine_registry WHERE enabled = 0 ORDER BY id`),
    ]);
    const qs = queue.results as { execution: string; status: string; n: number }[];
    const qn = (e: string, s: string) => qs.find((x) => x.execution === e && x.status === s)?.n ?? 0;
    const oldestT = (oldest.results[0] as { t: string | null } | undefined)?.t ?? null;
    const lines = [
      `🏗 ${b(ctx.t('Quản trị hạ tầng engine', 'Engine infrastructure'))} · ${esc(role)}`,
      '',
      `🖥 ${b(ctx.t('Runner', 'Runners'))} (${runners.length})`,
    ];
    if (!runners.length) lines.push(esc(ctx.t('Chưa có runner. Tạo runner rồi cài lên VPS để chạy ZAP, Nuclei, TLS.', 'No runners yet. Create one and install it on a VPS to run ZAP, Nuclei and TLS scans.')));
    for (const x of runners) {
      const st = x.disabled_at ? '⏸' : online(x) ? '🟢' : '🔴';
      const eng = parseJson<string[]>(x.engines, []);
      lines.push(`${st} ${b(short(x.name, 40))} <code>nrn_${esc(x.token_prefix)}</code>`);
      lines.push(`   ${esc(ctx.t('nhịp tim', 'heartbeat'))} ${esc(ago(ctx, x.last_heartbeat_at))} · v${esc(x.version ?? '?')} · ${esc(ctx.t(`${x.leased} job`, `${x.leased} job(s)`))}`);
      lines.push(`   ${esc(eng.length ? eng.join(', ') : ctx.t('chưa báo engine', 'no engines advertised'))}`);
    }
    lines.push('', `📥 ${b(ctx.t('Hàng đợi toàn nền tảng', 'Platform queue'))}`,
      esc(ctx.t(`Runner: ${qn('RUNNER', 'QUEUED')} chờ · ${qn('RUNNER', 'LEASED')} đang chạy`, `Runner: ${qn('RUNNER', 'QUEUED')} queued · ${qn('RUNNER', 'LEASED')} running`)),
      esc(ctx.t(`Worker: ${qn('WORKER', 'QUEUED')} chờ · ${qn('WORKER', 'LEASED')} đang chạy`, `Worker: ${qn('WORKER', 'QUEUED')} queued · ${qn('WORKER', 'LEASED')} running`)),
      esc(ctx.t(`Lỗi 24 giờ: ${(failed.results[0] as { n: number }).n}`, `Failed (24 h): ${(failed.results[0] as { n: number }).n}`)));
    if (oldestT) lines.push(`⏳ ${esc(ctx.t('Job runner chờ lâu nhất', 'Oldest queued runner job'))}: ${esc(ago(ctx, oldestT))}`);
    const dis = (disabled.results as { id: string }[]).map((x) => x.id);
    lines.push('', `⏸ ${esc(ctx.t('Engine đang tắt', 'Disabled engines'))}: ${esc(dis.length ? dis.join(', ') : ctx.t('không có', 'none'))}`);

    const rows: TgButton[][] = [];
    if (role === 'SUPERADMIN') {
      rows.push([await button(ctx, ctx.t('➕ Tạo runner mới', '➕ New runner'), 'infra.ask', { op: 'runner.create' })]);
      for (const x of runners.slice(0, 6)) {
        rows.push([await button(ctx, `${x.disabled_at ? '▶️ ' + ctx.t('Bật', 'Enable') : '⏸ ' + ctx.t('Tắt', 'Disable')} ${short(x.name, 30)}`, 'infra.ask',
          { op: x.disabled_at ? 'runner.enable' : 'runner.disable', id: x.id, name: x.name })]);
      }
      rows.push([await screenButton(ctx, ctx.t('🎛 Bật/tắt engine', '🎛 Engine switches'), 'infra.engines')]);
    }
    rows.push([await screenButton(ctx, ctx.t('📘 Hướng dẫn cài runner', '📘 Runner install guide'), 'infra.guide'), await screenButton(ctx, ctx.t('🔄 Làm mới', '🔄 Refresh'), 'infra')]);
    rows.push(await navRow(ctx, { screen: 'engines' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const infraEnginesScreen: TgScreen = {
  name: 'infra.engines', action: null,
  async render(ctx) {
    if (!ctx.user || (await platformAdminRole(ctx.db, ctx.user.id)) !== 'SUPERADMIN') return notAdmin(ctx);
    const es = (await ctx.db.prepare('SELECT id, name, execution, tier, enabled, manifest, health FROM engine_registry ORDER BY execution, tier, id').all<RegistryRow>()).results;
    const lines = [`🎛 ${b(ctx.t('Công tắc engine (toàn nền tảng)', 'Engine kill switches (platform-wide)'))}`,
      esc(ctx.t('Tắt một engine sẽ dừng engine đó cho mọi doanh nghiệp. Mỗi thay đổi cần mã TOTP.', 'Disabling an engine stops it for every organization. Each change needs a TOTP code.'))];
    const rows: TgButton[][] = [];
    for (const e of es) {
      const destructive = !!manifestOf(e).destructive;
      lines.push(`${e.enabled ? '🟢' : '⏸'} ${b(e.name)} <code>${esc(e.id)}</code> · ${esc(e.execution)} ${esc(e.tier)}`);
      if (destructive && !e.enabled) continue;
      rows.push([await button(ctx, `${e.enabled ? '⏸ ' + ctx.t('Tắt', 'Disable') : '▶️ ' + ctx.t('Bật', 'Enable')} ${short(e.name, 34)}`, 'infra.ask',
        { op: e.enabled ? 'engine.disable' : 'engine.enable', id: e.id, name: e.name })]);
    }
    rows.push(await navRow(ctx, { screen: 'infra' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const infraGuideScreen: TgScreen = {
  name: 'infra.guide', action: null,
  async render(ctx) {
    if (!ctx.user || !(await platformAdminRole(ctx.db, ctx.user.id))) return notAdmin(ctx);
    const url = ctx.env.DASH_URL ?? 'https://<dash-host>';
    const lines = [
      `📘 ${b(ctx.t('Cài runner trên VPS (Docker)', 'Install a runner on a VPS (Docker)'))}`,
      esc(ctx.t('Yêu cầu: Docker ≥ 24 + Compose v2, 2 vCPU, 4–6 GB RAM, chỉ cần HTTPS đi ra (không mở cổng vào).',
        'Needs Docker ≥ 24 + Compose v2, 2 vCPU, 4–6 GB RAM, outbound HTTPS only (no inbound ports).')),
      '',
      esc(ctx.t('1. Bấm ➕ Tạo runner mới, nhập mã TOTP, sao chép token (tin nhắn tự xoá sau 10 phút).', '1. Press ➕ New runner, enter your TOTP code, copy the token (the message deletes itself after 10 minutes).')),
      esc(ctx.t('2. Trên VPS:', '2. On the VPS:')),
      `<pre>git clone &lt;repo&gt; noospire &amp;&amp; cd noospire
install -d -m 700 runner/secrets
install -m 400 -o 1000 -g 1000 /dev/stdin runner/secrets/runner_token
export NOOSPIRE_CONTROL_URL=${esc(url)}
docker compose -f runner/docker-compose.yml up -d --build</pre>`,
      esc(ctx.t('3. Mở lại 🏗 Quản trị hạ tầng: runner hiện 🟢 cùng danh sách engine (tls_scan, zap_baseline, nuclei_safe).',
        '3. Reopen 🏗 Manage infrastructure: the runner shows 🟢 with its engines (tls_scan, zap_baseline, nuclei_safe).')),
    ];
    return { html: lines.join('\n'), buttons: [await navRow(ctx, { screen: 'infra' })] };
  },
};

/* ---------------- TOTP-confirmed infra changes ---------------- */
const OPS = ['runner.create', 'runner.disable', 'runner.enable', 'engine.disable', 'engine.enable'] as const;
type Op = typeof OPS[number];
function opText(ctx: TgCtx, op: Op, name?: string): string {
  const n = name ? ` "${short(name, 40)}"` : '';
  switch (op) {
    case 'runner.create': return ctx.t('tạo runner mới', 'create a new runner');
    case 'runner.disable': return ctx.t(`tắt runner${n}`, `disable runner${n}`);
    case 'runner.enable': return ctx.t(`bật runner${n}`, `enable runner${n}`);
    case 'engine.disable': return ctx.t(`tắt engine${n} cho toàn nền tảng`, `disable engine${n} platform-wide`);
    case 'engine.enable': return ctx.t(`bật engine${n}`, `enable engine${n}`);
  }
}

export const infraAskAction: TgAction = {
  name: 'infra.ask', action: null,
  async handle(ctx, args) {
    const op = String(args.op ?? '') as Op;
    if (!OPS.includes(op) || !ctx.user || (await platformAdminRole(ctx.db, ctx.user.id)) !== 'SUPERADMIN') {
      await ctx.reply(`🔒 ${esc(ctx.t('Chỉ SUPERADMIN mới thay đổi được hạ tầng.', 'Only a SUPERADMIN can change infrastructure.'))}`); return;
    }
    await setPending(ctx, 'totp', { op, id: typeof args.id === 'string' ? args.id : null, name: typeof args.name === 'string' ? args.name : null });
    await tgCall(ctx.env, 'sendMessage', {
      chat_id: ctx.chatId, parse_mode: 'HTML',
      text: `🔐 ${b(ctx.t('Xác nhận bằng mã TOTP', 'Confirm with your TOTP code'))}\n${esc(ctx.t('Thao tác', 'Action'))}: ${esc(opText(ctx, op, args.name as string | undefined))}\n`
        + esc(ctx.t('Trả lời tin này bằng mã 6 số trong ứng dụng xác thực của tài khoản quản trị (hiệu lực 10 phút).',
          'Reply with the 6-digit code from your admin authenticator app (valid for 10 minutes).')),
      reply_markup: forceReply(ctx.t('Mã 6 số', '6-digit code')),
    });
  },
};

/** Free-text hook: the reply to an infra.ask prompt. */
export async function onInfraTotp(ctx: TgCtx, args: Record<string, unknown>, text: string): Promise<void> {
  const user = ctx.user!;
  const role = await platformAdminRole(ctx.db, user.id);
  if (role !== 'SUPERADMIN') { await ctx.reply(`🔒 ${esc(ctx.t('Không có quyền.', 'Not permitted.'))}`); return; }
  const admin = { id: user.id, email: user.email, name: user.name, role };
  if (await adminTotpLocked(ctx.db, user.id)) { await ctx.reply(`⏳ ${esc(ctx.t('Nhập sai quá nhiều lần, thử lại sau 15 phút.', 'Too many wrong codes, try again in 15 minutes.'))}`); return; }
  const op = String(args.op ?? '') as Op;
  if (!OPS.includes(op)) return;
  if (!(await verifyAdminTotp(ctx.env, user.id, text))) {
    await platformAuditStmt(ctx.db, { admin, action: 'admin.mfa_failed', objectType: 'user', objectId: user.id, meta: { via: 'telegram', op } }).run();
    await ctx.reply(`❌ ${esc(ctx.t('Mã không đúng hoặc đã dùng. Bấm lại nút để thử lại.', 'Wrong or already used code. Press the button again to retry.'))}`);
    return;
  }
  const db = ctx.db;
  const t = now();
  const audit = (action: string, objectType: string, objectId: string, meta: Record<string, unknown> = {}) =>
    platformAuditStmt(db, { admin, action: action as PlatformAction, objectType, objectId, meta: { ...meta, via: 'telegram' } });
  const id = typeof args.id === 'string' ? args.id : '';
  if (op === 'runner.create') {
    const { token, prefix, hash } = await mintRunnerToken();
    const rid = newId('rnr');
    const name = `tg-${t.slice(0, 16).replace(/[-:T]/g, '')}`;
    await db.batch([
      db.prepare('INSERT INTO runners (id, name, token_hash, token_prefix, engines, created_at) VALUES (?,?,?,?,?,?)').bind(rid, name, hash, prefix, '[]', t),
      audit('runner.create', 'runner', rid, { name, prefix }),
    ]);
    const msg = await tgCallResult<{ message_id: number }>(ctx.env, 'sendMessage', {
      chat_id: ctx.chatId, parse_mode: 'HTML', disable_web_page_preview: true,
      text: `✅ ${b(ctx.t('Đã tạo runner', 'Runner created'))} ${b(name)}\n\n🔑 ${esc(ctx.t('Token (chỉ hiện một lần, bấm để xem):', 'Token (shown once, tap to reveal):'))}\n<tg-spoiler><code>${esc(token)}</code></tg-spoiler>\n\n`
        + `⏱ ${esc(ctx.t(`Tin nhắn này sẽ tự xoá sau ${TOKEN_MESSAGE_TTL_MIN} phút. Lưu token vào runner/secrets/runner_token trên VPS (xem 📘 Hướng dẫn).`,
          `This message deletes itself in ${TOKEN_MESSAGE_TTL_MIN} minutes. Save the token to runner/secrets/runner_token on the VPS (see 📘 guide).`))}`,
    });
    if (msg?.message_id) {
      await db.prepare('INSERT INTO tg_ephemeral (id, chat_ref, message_id, delete_at) VALUES (?,?,?,?)')
        .bind(newId('tge'), ctx.chatRef, msg.message_id, new Date(Date.now() + TOKEN_MESSAGE_TTL_MIN * 60_000).toISOString()).run();
    }
    await menu(ctx, 'infra');
    return;
  }
  if (op === 'runner.disable' || op === 'runner.enable') {
    const ex = await db.prepare('SELECT id, disabled_at FROM runners WHERE id = ?').bind(id).first<{ id: string; disabled_at: string | null }>();
    if (!ex) { await ctx.reply(esc(errText(ctx, 'not_found'))); return; }
    const disable = op === 'runner.disable';
    if (disable === !!ex.disabled_at) { await menu(ctx, 'infra'); return; }
    const stmts = [db.prepare('UPDATE runners SET disabled_at = ? WHERE id = ?').bind(disable ? t : null, id), audit(op, 'runner', id)];
    if (disable) stmts.push(db.prepare(`UPDATE scan_jobs SET status = 'QUEUED', leased_by = NULL, lease_expires_at = NULL, error = 'runner_disabled' WHERE leased_by = ? AND status = 'LEASED'`).bind(id));
    await db.batch(stmts);
    await ctx.reply(`✅ ${esc(opText(ctx, op, args.name as string | undefined))}`);
    await menu(ctx, 'infra');
    return;
  }
  // engine.enable / engine.disable
  const e = await db.prepare('SELECT * FROM engine_registry WHERE id = ?').bind(id).first<RegistryRow>();
  if (!e) { await ctx.reply(esc(errText(ctx, 'not_found'))); return; }
  const enable = op === 'engine.enable' ? 1 : 0;
  if (enable && manifestOf(e).destructive) { await ctx.reply(`⛔ ${esc(ctx.t('Engine phá huỷ không bao giờ được bật.', 'Destructive engines can never be enabled.'))}`); return; }
  if (e.enabled !== enable) {
    await db.batch([
      db.prepare('UPDATE engine_registry SET enabled = ?, updated_at = ? WHERE id = ? AND enabled <> ?').bind(enable, t, id, enable),
      audit(`engine.${enable ? 'enable' : 'disable'}`, 'engine', id, { reason: 'telegram infra switch' }),
    ]);
  }
  await ctx.reply(`✅ ${esc(opText(ctx, op, args.name as string | undefined))}`);
  await menu(ctx, 'infra.engines');
}

/** Cron: deletes bot messages whose time is up (runner tokens). */
export async function purgeEphemeral(env: Env, max = 20): Promise<{ deleted: number }> {
  await env.DB.prepare('DELETE FROM tg_updates WHERE received_at < ?').bind(new Date(Date.now() - 2 * 86400_000).toISOString()).run().catch(() => undefined); // 0016
  const due = (await env.DB.prepare(`SELECT e.id, e.message_id, e.chat_ref FROM tg_ephemeral e WHERE e.deleted_at IS NULL AND e.delete_at <= ? LIMIT ?`)
    .bind(now(), max).all<{ id: string; message_id: number; chat_ref: string }>()).results;
  if (!due.length) return { deleted: 0 };
  const { chatIdOf } = await import('../context');
  let deleted = 0;
  for (const d of due) {
    const link = await env.DB.prepare('SELECT * FROM telegram_chats WHERE chat_ref = ?').bind(d.chat_ref).first();
    const chatId = link ? await chatIdOf(env, link as never).catch(() => null) : null;
    if (chatId) { try { await tgCall(env, 'deleteMessage', { chat_id: chatId, message_id: d.message_id }); deleted++; } catch { /* already gone / too old */ } }
    await env.DB.prepare('UPDATE tg_ephemeral SET deleted_at = ? WHERE id = ?').bind(now(), d.id).run();
  }
  return { deleted };
}

export const enginesCmd: TgCommand = {
  name: 'engines', aliases: ['engine', 'infra', 'hatang'], action: 'scan.read',
  description: { vi: '🧰 Engine quét và hạ tầng runner', en: '🧰 Scan engines and runner infrastructure' },
  async handle(ctx) { await menu(ctx, 'engines'); },
};
