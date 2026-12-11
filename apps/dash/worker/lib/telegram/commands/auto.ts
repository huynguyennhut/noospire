// 0015 — bot: 🚀 scan all (batch through lib/automation, every per-run gate still applies), 🧩 engine selection
// (a subset of the profile — never more engines or a higher tier), ⏱ automatic scanning every 3/6/12/24 h/weekly
// + 📰 security-news auto check, 📄 international vulnerability report (PDF, English) for one finding, and
// 🔑 secret-key activation of the bot from Telegram (same rate limit + audit as the dash).
import { CONSENT_TEXT, CONSENT_TEXT_VERSION, manifestOf, type ProfileRow, type RegistryRow } from '../../orchestrator';
import { INTERVALS, automationView, batchText, batchView, cancelBatch, loadAutomation, saveAutomation, scannableAssets, startBatch, type BatchRow } from '../../automation';
import { activateBotKey, BOT_KEY_RE, botAccessView, loadBotAccess } from '../../botkey';
import { enqueueReport } from '../report-jobs';
import { HttpError } from '../../errors';
import { parseJson } from '../../util';
import { redact } from '../../redact';
import { b, esc, tgCall, type TgButton } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import type { TgAction, TgCommand, TgCtx, TgScreen } from '../types';
import { codeOf, errText, short } from './api';
import { forceReply, setPending } from './input';

const PROFILES = ['QUICK', 'STANDARD', 'ADVANCED'] as const;
const TG_BATCHES_PER_HOUR = 2;
const needsConsent = (p: ProfileRow) => p.max_tier !== 'L0' || p.requires_consent === 1;
const profileRow = (ctx: TgCtx, id: string) => ctx.db.prepare('SELECT * FROM scan_profiles WHERE id = ?').bind(id).first<ProfileRow>();
const listArg = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^[a-z0-9_]{2,40}$/.test(x)).slice(0, 30) : []);
const pName = (ctx: TgCtx, p: ProfileRow) => (ctx.lang === 'en' ? p.name_en : p.name_vi);
const engineLine = (ctx: TgCtx, list: string[]) => `🧩 ${esc(ctx.t('Engine', 'Engines'))}: ${list.length ? esc(list.join(', ')) : esc(ctx.t('tất cả trong hồ sơ', 'all in the profile'))}`;
const hours = (ctx: TgCtx, h: number) => (h === 168 ? ctx.t('hằng tuần', 'weekly') : ctx.t(`mỗi ${h} giờ`, `every ${h} h`));

/* ======================= 🧩 engine picker (shared) ======================= */
// args: { target: 'scan' | 'scanall' | 'auto', profile, engines: string[], asset_id?, trigger? }
export const enginePickScreen: TgScreen = {
  name: 'engines.pick', action: 'scan.run',
  async render(ctx, args) {
    const target = String(args.target ?? 'scan');
    const p = await profileRow(ctx, String(args.profile ?? 'QUICK'));
    if (!p) return { html: esc(errText(ctx, 'validation')), buttons: [await navRow(ctx, { screen: 'scan' })] };
    const inProfile = parseJson<string[]>(p.engines, []);
    const reg = new Map((await ctx.db.prepare('SELECT * FROM engine_registry').all<RegistryRow>()).results.map((r) => [r.id, r]));
    const sel = listArg(args.engines).filter((e) => inProfile.includes(e));
    const lines = [`🧩 ${b(ctx.t('Chọn engine', 'Choose engines'))} · ${esc(pName(ctx, p))}`,
      esc(ctx.t('Chỉ chọn được trong engine của hồ sơ đã chọn. Không chọn gì = chạy tất cả.', 'Only engines of the chosen profile. Nothing selected = run all.')), ''];
    const rows: TgButton[][] = [];
    for (const id of inProfile) {
      const r = reg.get(id);
      const on = sel.includes(id);
      const usable = !!r && r.enabled === 1;
      const m = r ? manifestOf(r) : null;
      lines.push(`${usable ? (on || !sel.length ? '✅' : '▫️') : '🚫'} ${b(r?.name ?? id)} <code>${esc(id)}</code>${r ? ` · ${esc(r.execution === 'RUNNER' ? 'runner' : 'worker')} ${esc(m?.tier ?? r.tier)}` : ''}${usable ? '' : ` · ${esc(ctx.t('đang tắt', 'disabled'))}`}`);
      if (!usable) continue;
      const next = on ? sel.filter((x) => x !== id) : [...sel, id];
      rows.push([await screenButton(ctx, `${on ? '✅' : '▫️'} ${short(r!.name, 40)}`, 'engines.pick', { ...args, engines: next.length === inProfile.length ? [] : next })]);
    }
    const done = { ...args, engines: sel };
    const back = target === 'scanall' ? await screenButton(ctx, ctx.t('✅ Xong', '✅ Done'), 'scanall.confirm', done)
      : target === 'auto' ? await button(ctx, ctx.t('✅ Lưu cho tự động quét', '✅ Save for auto-scan'), 'auto.set', { op: 'engines', engines: sel }, { singleUse: true })
        : await screenButton(ctx, ctx.t('✅ Xong', '✅ Done'), 'scan.confirm', done);
    rows.push([back, await screenButton(ctx, ctx.t('↺ Tất cả', '↺ All'), 'engines.pick', { ...args, engines: [] })]);
    rows.push(await navRow(ctx, { screen: 'scan' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

/* ======================= 🚀 scan all ======================= */
export const scanAllScreen: TgScreen = {
  name: 'scanall', action: 'scan.run',
  async render(ctx) {
    const assets = await scannableAssets(ctx.db, ctx.org!);
    const profiles = (await ctx.db.prepare(`SELECT * FROM scan_profiles WHERE id IN ('QUICK','STANDARD','ADVANCED')`).all<ProfileRow>()).results
      .sort((x, y) => PROFILES.indexOf(x.id as typeof PROFILES[number]) - PROFILES.indexOf(y.id as typeof PROFILES[number]));
    const lim = ctx.org!.limits.max_scans_per_day;
    const lines = [`🚀 ${b(ctx.t('Quét tất cả tài sản', 'Scan all assets'))}`,
      esc(ctx.t(`${assets.length} tài sản đã xác minh và trong phạm vi sẽ được quét lần lượt (tối đa 2 cùng lúc).`,
        `${assets.length} verified, in-scope assets are scanned in turn (at most 2 at a time).`)),
      esc(ctx.t(`Hạn mức: ${lim} lần quét/ngày.`, `Quota: ${lim} scans/day.`)), '', b(ctx.t('Chọn hồ sơ quét:', 'Choose a scan profile:'))];
    for (const p of profiles) lines.push(`• ${b(pName(ctx, p))} (${esc(p.max_tier)})${needsConsent(p) ? ` — ${esc(ctx.t('cần đồng ý', 'needs consent'))}` : ''}`);
    const rows: TgButton[][] = [];
    if (assets.length) for (const p of profiles) rows.push([await screenButton(ctx, `⚙️ ${pName(ctx, p)}`, 'scanall.confirm', { profile: p.id, engines: [] })]);
    else lines.push('', esc(ctx.t('Chưa có tài sản nào quét được.', 'No scannable assets yet.')));
    rows.push(await navRow(ctx, { screen: 'scan' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const scanAllConfirmScreen: TgScreen = {
  name: 'scanall.confirm', action: 'scan.run',
  async render(ctx, args) {
    const p = await profileRow(ctx, PROFILES.includes(args.profile as typeof PROFILES[number]) ? String(args.profile) : 'QUICK');
    if (!p) return { html: esc(errText(ctx, 'validation')), buttons: [await navRow(ctx, { screen: 'scanall' })] };
    const engines = listArg(args.engines);
    const n = (await scannableAssets(ctx.db, ctx.org!)).length;
    const consent = needsConsent(p);
    const lines = [`🚀 ${b(ctx.t('Xác nhận quét tất cả', 'Confirm scan all'))}`, `🌐 ${esc(ctx.t(`${n} tài sản`, `${n} assets`))}`,
      `⚙️ ${b(pName(ctx, p))} (${esc(p.max_tier)})`, engineLine(ctx, engines), esc(short(ctx.lang === 'en' ? p.explain_en : p.explain_vi, 500))];
    if (consent) lines.push('', `📝 ${b(ctx.t('Điều khoản đồng ý', 'Consent'))} (${esc(CONSENT_TEXT_VERSION)})`, `<i>${esc(CONSENT_TEXT[ctx.lang])}</i>`);
    lines.push('', esc(ctx.t('Nút xác nhận dùng một lần, hết hạn sau 2 phút.', 'The confirm button works once and expires in 2 minutes.')));
    return {
      html: lines.join('\n'),
      buttons: [
        [await button(ctx, consent ? ctx.t('✅ Tôi đồng ý & quét tất cả', '✅ I consent & scan all') : ctx.t('✅ Quét tất cả', '✅ Scan all'), 'scanall.run',
          { profile: p.id, engines, consent }, { singleUse: true })],
        [await screenButton(ctx, ctx.t('🧩 Chọn engine', '🧩 Choose engines'), 'engines.pick', { target: 'scanall', profile: p.id, engines })],
        await navRow(ctx, { screen: 'scanall' }),
      ],
    };
  },
};

async function batchButtons(ctx: TgCtx, r: BatchRow): Promise<TgButton[][]> {
  const active = r.status === 'QUEUED' || r.status === 'RUNNING';
  const rows: TgButton[][] = [];
  const r1 = [await screenButton(ctx, ctx.t('🔄 Làm mới', '🔄 Refresh'), 'batch', { id: r.id })];
  if (active && ctx.can('scan.cancel')) r1.push(await button(ctx, ctx.t('⛔ Dừng lô quét', '⛔ Stop batch'), 'batch.cancel', { id: r.id }, { singleUse: true }));
  rows.push(r1);
  if (!active && ctx.can('finding.read')) rows.push([await screenButton(ctx, ctx.t('🚨 Lỗ hổng đang mở', '🚨 Open findings'), 'findings')]);
  rows.push(await navRow(ctx, { screen: 'scan' }));
  return rows;
}

export const scanAllRunAction: TgAction = {
  name: 'scanall.run', action: 'scan.run', write: true,
  async handle(ctx, args) {
    const back = [await navRow(ctx, { screen: 'scanall' })];
    const since = new Date(Date.now() - 3600_000).toISOString();
    const recent = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE actor = ? AND action = 'telegram.scan_all' AND at > ?`)
      .bind(`telegram:${ctx.user!.id}`, since).first<{ n: number }>();
    if ((recent?.n ?? 0) >= TG_BATCHES_PER_HOUR) { await ctx.edit(`⛔ ${esc(errText(ctx, 'tg_scan_rate'))}`, back); return; }
    const profile = String(args.profile ?? 'QUICK');
    const engines = listArg(args.engines);
    await ctx.edit(`⏳ <i>${esc(ctx.t('Đang xếp hàng các tài sản…', 'Queuing assets…'))}</i>`, []);
    let v;
    try {
      v = await startBatch(ctx.env, ctx.org!, ctx.user!, {
        profile_id: profile, engines: engines.length ? engines : null, source: 'MANUAL',
        consent: args.consent === true ? { accepted: true, text_version: CONSENT_TEXT_VERSION } : null,
        notify: { chat_ref: ctx.chatRef, message_id: ctx.messageId },
      });
    } catch (e) {
      await ctx.edit(`⛔ ${esc(errText(ctx, codeOf(e)))}`, back);
      await ctx.audit('telegram.scan_all_refused', { profile, code: codeOf(e) });
      return;
    }
    await ctx.audit('telegram.scan_all', { batch_id: v.id, profile, engines, assets: v.total });
    const r = (await ctx.db.prepare('SELECT * FROM scan_batches WHERE id = ?').bind(v.id).first<BatchRow>())!;
    await ctx.edit(await batchText(ctx.db, r, ctx.lang), await batchButtons(ctx, r));
  },
};

export const batchScreen: TgScreen = {
  name: 'batch', action: 'scan.read',
  async render(ctx, args) {
    const r = await ctx.db.prepare('SELECT * FROM scan_batches WHERE id = ? AND org_id = ?').bind(String(args.id ?? ''), ctx.org!.orgId).first<BatchRow>();
    if (!r) return { html: esc(errText(ctx, 'not_found')), buttons: [await navRow(ctx, { screen: 'scan' })] };
    return { html: await batchText(ctx.db, r, ctx.lang), buttons: await batchButtons(ctx, r) };
  },
};

export const batchCancelAction: TgAction = {
  name: 'batch.cancel', action: 'scan.cancel', write: true,
  async handle(ctx, args) {
    const id = String(args.id ?? '');
    const ok = await cancelBatch(ctx.db, ctx.org!.orgId, id);
    if (ok) await ctx.audit('telegram.scan_all_cancel', { batch_id: id });
    await menu(ctx, 'batch', { id });
  },
};

/* ======================= ⏱ automation ======================= */
export const autoScreen: TgScreen = {
  name: 'auto', action: 'scan.read',
  async render(ctx) {
    const a = automationView(await loadAutomation(ctx.db, ctx.org!.orgId));
    const n = (await scannableAssets(ctx.db, ctx.org!)).length;
    const lim = ctx.org!.limits.max_scans_per_day;
    const perDay = a.interval_hours === 168 ? Math.ceil(n / 7) : Math.ceil((24 / a.interval_hours) * n);
    const lines = [`⏱ ${b(ctx.t('Tự động quét & tin bảo mật', 'Auto-scan & security news'))} · ${esc(ctx.orgName)}`, '',
      `${a.scan_enabled ? '🟢' : '⚪'} ${b(ctx.t('Tự động quét tất cả', 'Auto-scan all assets'))}: ${a.scan_enabled ? esc(hours(ctx, a.interval_hours)) : esc(ctx.t('đang tắt', 'off'))}`,
      `⚙️ ${esc(a.profile_id)} · ${engineLine(ctx, a.engines ?? [])}`,
      `🌐 ${esc(ctx.t(`${n} tài sản quét được`, `${n} scannable assets`))}`];
    if (a.scan_enabled && a.next_scan_at) lines.push(`🕒 ${esc(ctx.t('Lần tới', 'Next'))}: ${esc(a.next_scan_at.slice(0, 16).replace('T', ' '))} UTC`);
    if (a.last_status && a.last_status !== 'STARTED') lines.push(`⚠️ ${esc(ctx.t('Lần gần nhất', 'Last run'))}: ${esc(errText(ctx, a.last_status))}`);
    if (perDay > lim) lines.push(`⚠️ ${esc(ctx.t(`Cần ~${perDay} lần quét/ngày nhưng hạn mức là ${lim}. Các tài sản vượt hạn mức sẽ bị bỏ qua — liên hệ quản trị NoosPire để nâng hạn mức.`,
      `Needs ~${perDay} scans/day but the quota is ${lim}. Assets over quota are skipped — ask the NoosPire admin to raise it.`))}`);
    lines.push('', `${a.news_enabled ? '🟢' : '⚪'} ${b(ctx.t('Tự kiểm tra tin bảo mật mới', 'Auto-check security news'))}: ${a.news_enabled
      ? esc(ctx.t('bật, gửi 1 lần mỗi ngày lúc 8:00; tin liên quan tài sản của bạn được gửi ngay', 'on, once a day at 08:00; news about your assets is sent at once'))
      : esc(ctx.t('đang tắt', 'off'))}`);
    const rows: TgButton[][] = [];
    if (ctx.can('monitor.manage')) {
      rows.push(await Promise.all(INTERVALS.slice(0, 3).map((h) => button(ctx, `${a.scan_enabled && a.interval_hours === h ? '✅ ' : ''}${h}h`, 'auto.set', { op: 'interval', h }, { singleUse: true }))));
      rows.push(await Promise.all(INTERVALS.slice(3).map((h) => button(ctx, `${a.scan_enabled && a.interval_hours === h ? '✅ ' : ''}${h === 168 ? ctx.t('7 ngày', '7 days') : `${h}h`}`, 'auto.set', { op: 'interval', h }, { singleUse: true }))));
      if (a.scan_enabled) rows.push([await button(ctx, ctx.t('⏸ Tắt tự động quét', '⏸ Turn auto-scan off'), 'auto.set', { op: 'off' }, { singleUse: true })]);
      rows.push(await Promise.all(PROFILES.map((p) => screenButton(ctx, `${a.profile_id === p ? '✅ ' : ''}${p}`, 'auto.profile', { profile: p }))));
      rows.push([await screenButton(ctx, ctx.t('🧩 Chọn engine', '🧩 Choose engines'), 'engines.pick', { target: 'auto', profile: a.profile_id, engines: a.engines ?? [] }),
        await button(ctx, a.news_enabled ? ctx.t('📰 Tắt tin tự động', '📰 News off') : ctx.t('📰 Bật tin tự động', '📰 News on'), 'auto.set', { op: 'news', on: !a.news_enabled }, { singleUse: true })]);
    } else lines.push('', esc(ctx.t('Chỉ Owner/Admin đổi được cài đặt này.', 'Only owners/admins can change these settings.')));
    if (ctx.can('scan.run')) rows.push([await screenButton(ctx, ctx.t('🚀 Quét tất cả ngay', '🚀 Scan all now'), 'scanall')]);
    rows.push([await screenButton(ctx, `${a.deep_enabled ? '🟢' : '⚪'} ${ctx.t('Quét sâu ban đêm', 'Nightly deep scan')}`, 'deep')]);
    if (a.last_batch_id) rows.push([await screenButton(ctx, ctx.t('📋 Lô quét gần nhất', '📋 Last batch'), 'batch', { id: a.last_batch_id })]);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

/** Profile change for automation: L1 profiles show the consent text first. */
export const autoProfileScreen: TgScreen = {
  name: 'auto.profile', action: 'monitor.manage',
  async render(ctx, args) {
    const p = await profileRow(ctx, PROFILES.includes(args.profile as typeof PROFILES[number]) ? String(args.profile) : 'QUICK');
    if (!p) return { html: esc(errText(ctx, 'validation')), buttons: [await navRow(ctx, { screen: 'auto' })] };
    const consent = needsConsent(p);
    const lines = [`⚙️ ${b(ctx.t('Hồ sơ cho tự động quét', 'Profile for auto-scan'))}: ${b(pName(ctx, p))} (${esc(p.max_tier)})`,
      esc(short(ctx.lang === 'en' ? p.explain_en : p.explain_vi, 500))];
    if (consent) lines.push('', `📝 ${b(ctx.t('Điều khoản đồng ý', 'Consent'))} (${esc(CONSENT_TEXT_VERSION)})`, `<i>${esc(CONSENT_TEXT[ctx.lang])}</i>`);
    return {
      html: lines.join('\n'),
      buttons: [[await button(ctx, consent ? ctx.t('✅ Tôi đồng ý & dùng hồ sơ này', '✅ I consent & use it') : ctx.t('✅ Dùng hồ sơ này', '✅ Use this profile'),
        'auto.set', { op: 'profile', profile: p.id, consent }, { singleUse: true })], await navRow(ctx, { screen: 'auto' })],
    };
  },
};

export const autoSetAction: TgAction = {
  name: 'auto.set', action: 'monitor.manage', write: true,
  async handle(ctx, args) {
    const op = String(args.op ?? '');
    const patch: Parameters<typeof saveAutomation>[3] = {};
    if (op === 'interval') { const h = Number(args.h); if (!(INTERVALS as readonly number[]).includes(h)) return; patch.interval_hours = h as typeof INTERVALS[number]; patch.scan_enabled = true; }
    else if (op === 'off') patch.scan_enabled = false;
    else if (op === 'news') { patch.news_enabled = args.on === true; }
    else if (op === 'engines') patch.engines = listArg(args.engines).length ? listArg(args.engines) : null;
    else if (op === 'profile') {
      patch.profile_id = PROFILES.includes(args.profile as typeof PROFILES[number]) ? String(args.profile) : 'QUICK';
      patch.engines = null;
      if (args.consent === true) patch.consent = { accepted: true, text_version: CONSENT_TEXT_VERSION };
    } else return;
    try {
      await saveAutomation(ctx.env, ctx.org!, ctx.user!, patch);
    } catch (e) {
      if (codeOf(e) === 'consent_required') { const a = await loadAutomation(ctx.db, ctx.org!.orgId); await menu(ctx, 'auto.profile', { profile: a?.profile_id ?? 'QUICK' }); return; }
      await ctx.edit(`⛔ ${esc(errText(ctx, codeOf(e)))}`, [await navRow(ctx, { screen: 'auto' })]);
      return;
    }
    await ctx.audit('telegram.automation', { op, ...patch, consent: undefined });
    await menu(ctx, 'auto');
  },
};

export const autoCmd: TgCommand = {
  name: 'auto', aliases: ['tudong', 'schedule', 'lich'], action: 'scan.read',
  description: { vi: 'Tự động quét theo chu kỳ & tin bảo mật', en: 'Scheduled auto-scan & security news' },
  async handle(ctx) { await menu(ctx, 'auto'); },
};
export const scanAllCmd: TgCommand = {
  name: 'scanall', aliases: ['quettatca'], action: 'scan.run',
  description: { vi: 'Quét tất cả tài sản', en: 'Scan all assets' },
  async handle(ctx) { await menu(ctx, 'scanall'); },
};

/* ======================= 📄 vulnerability report ======================= */
export const bugReportAction: TgAction = {
  name: 'finding.bugreport', action: 'finding.read',
  async handle(ctx, args) {
    const jobId = await enqueueReport(ctx, { kind: 'BUG', finding_id: String(args.id ?? ''), format: args.format === 'MD' ? 'MD' : 'PDF' });
    await ctx.edit(`📄 ${esc(ctx.t('Đã nhận yêu cầu bug report. Tiến độ sẽ cập nhật tại đây.', 'Vulnerability report queued. Progress will update here.'))}\n<code>${esc(jobId)}</code>`, []);
  },
};

/* ======================= 🔑 secret key from Telegram ======================= */
export const botKeyAskAction: TgAction = {
  name: 'botkey.ask', action: 'integration.manage',
  async handle(ctx) {
    await setPending(ctx, 'botkey');
    await tgCall(ctx.env, 'sendMessage', {
      chat_id: ctx.chatId, parse_mode: 'HTML',
      text: `🔑 ${esc(ctx.t(`Dán secret key do NoosPire cấp cho ${ctx.orgName ?? 'doanh nghiệp'} (dạng nbk_…). Tin nhắn chứa khoá sẽ được xoá ngay sau khi kiểm tra.`,
        `Paste the secret key NoosPire issued to ${ctx.orgName ?? 'your organization'} (nbk_…). The message with the key is deleted right after the check.`))}`,
      reply_markup: forceReply('nbk_…'),
    });
  },
};

/** Called for any text that looks like a bot key (and by /key <key>). Deletes the pasted key, activates through lib/botkey. */
export async function onBotKey(ctx: TgCtx, key: string): Promise<void> {
  if (ctx.msgId) await tgCall(ctx.env, 'deleteMessage', { chat_id: ctx.chatId, message_id: ctx.msgId }).catch(() => undefined);
  if (!ctx.org || !ctx.user) { await ctx.reply(esc(ctx.t('Chọn doanh nghiệp trước (/org).', 'Pick an organization first (/org).'))); return; }
  if (!ctx.can('integration.manage')) { await ctx.reply(esc(ctx.t('Chỉ Owner/Admin của doanh nghiệp nhập được secret key.', 'Only org owners/admins can enter the secret key.'))); return; }
  try {
    await activateBotKey(ctx.db, ctx.org.orgId, ctx.user.id, { actor: `telegram:${ctx.user.id}`, actorLabel: `${ctx.user.name} (Telegram)` }, key);
  } catch (e) {
    await ctx.reply(`⛔ ${esc(errText(ctx, codeOf(e)))}`);
    return;
  }
  await ctx.reply(`✅ ${b(ctx.t(`Đã kích hoạt bot cho ${ctx.orgName}`, `Bot activated for ${ctx.orgName}`))}\n${esc(ctx.t('Tin nhắn chứa khoá đã được xoá.', 'The message with the key was deleted.'))}`, { keyboard: true });
  await menu(ctx, 'main');
}

export const keyCmd: TgCommand = {
  name: 'key', aliases: ['activate', 'kichhoat'], action: null,
  description: { vi: 'Kích hoạt bot bằng secret key', en: 'Activate the bot with a secret key' },
  async handle(ctx) {
    const k = ctx.args[0];
    if (k && BOT_KEY_RE.test(k)) { await onBotKey(ctx, k); return; }
    if (k) { if (ctx.msgId) await tgCall(ctx.env, 'deleteMessage', { chat_id: ctx.chatId, message_id: ctx.msgId }).catch(() => undefined); await ctx.reply(`⛔ ${esc(errText(ctx, 'invalid_bot_key'))}`); return; }
    if (!ctx.org) { await ctx.reply(esc(ctx.t('Chọn doanh nghiệp trước (/org).', 'Pick an organization first (/org).'))); return; }
    const v = botAccessView(await loadBotAccess(ctx.db, ctx.org.orgId));
    const state = { NONE: ctx.t('chưa được cấp khoá', 'no key issued'), ISSUED: ctx.t('đã cấp, chưa kích hoạt', 'issued, not activated'),
      ACTIVE: ctx.t('đang hoạt động', 'active'), REVOKED: ctx.t('đã thu hồi', 'revoked') }[v.state];
    const rows: TgButton[][] = [];
    if (ctx.can('integration.manage') && v.state === 'ISSUED') rows.push([await button(ctx, ctx.t('🔑 Nhập secret key', '🔑 Enter secret key'), 'botkey.ask')]);
    await ctx.reply(`🔑 ${b(ctx.t('Secret key của bot', 'Bot secret key'))} · ${esc(ctx.orgName)}\n${esc(ctx.t('Trạng thái', 'State'))}: ${esc(state)}${v.state === 'NONE' || v.state === 'REVOKED'
      ? `\n${esc(ctx.t('Liên hệ quản trị NoosPire để được cấp khoá.', 'Ask the NoosPire administrator for a key.'))}` : ''}`, { buttons: rows });
  },
};
