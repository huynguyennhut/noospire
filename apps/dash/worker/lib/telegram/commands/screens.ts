// Main menu, Tổng quan (overview) and Cài đặt (settings) screens + /status, /org, /notify, /lang and their button actions.
import { can as MATRIX_CAN, projectFilter, type Action } from '../../rbac';
import { now } from '../../util';
import { SEVERITIES } from '../../types';
import { b, esc, type TgButton } from '../render';
import { ensurePersonalChannel, memberContext, personalChannel } from '../link';
import { button, menu, navRow, screenButton } from '../ui';
import type { TgAction, TgCommand, TgCtx, TgScreen } from '../types';
import { askUnlink } from './start';

const SEV_ICON: Record<string, string> = { CRITICAL: '🔴', HIGH: '🟠', MEDIUM: '🟡', LOW: '🟢', INFO: '⚪' };
const SEV_VI: Record<string, string> = { CRITICAL: 'Nghiêm trọng', HIGH: 'Cao', MEDIUM: 'Trung bình', LOW: 'Thấp', INFO: 'Thông tin' };
const sevName = (ctx: TgCtx, s: string) => (ctx.lang === 'en' ? s.charAt(0) + s.slice(1).toLowerCase() : SEV_VI[s] ?? s);
const orgLine = (ctx: TgCtx) => (ctx.orgName ? `🏢 ${b(ctx.orgName)}` : esc(ctx.t('Chưa chọn doanh nghiệp (/org).', 'No organization selected (/org).')));

/* ---------------- main ---------------- */
export const mainScreen: TgScreen = {
  name: 'main', action: null,
  async render(ctx) {
    const lines = [`🛡 ${b('NoosPire')}`, orgLine(ctx)];
    const org = ctx.org;
    if (org && ctx.can('finding.read')) {
      // What needs attention, before any tapping.
      const pf = projectFilter(org, 'project_id');
      const [f, r] = await Promise.all([
        ctx.db.prepare(`SELECT SUM(severity = 'CRITICAL') AS crit, SUM(severity = 'HIGH') AS high, COUNT(*) AS total FROM findings
            WHERE org_id = ? AND ${pf.sql} AND status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION')`).bind(org.orgId, ...pf.binds).first<{ crit: number | null; high: number | null; total: number }>(),
        ctx.can('scan.read') ? ctx.db.prepare(`SELECT COUNT(*) AS n FROM scan_runs WHERE org_id = ? AND ${pf.sql} AND status IN ('QUEUED','RUNNING')`).bind(org.orgId, ...pf.binds).first<{ n: number }>() : null,
      ]);
      const crit = f?.crit ?? 0; const high = f?.high ?? 0;
      lines.push('', crit + high > 0
        ? `🚨 ${esc(ctx.t(`Cần xử lý: ${crit} nghiêm trọng, ${high} cao`, `Needs attention: ${crit} critical, ${high} high`))}`
        : `✅ ${esc(ctx.t('Không có lỗ hổng nghiêm trọng hoặc cao đang mở', 'No open critical or high findings'))}`);
      if (r?.n) lines.push(`📡 ${esc(ctx.t(`Đang quét: ${r.n}`, `Scans running: ${r.n}`))}`);
    }
    // Only what this person may open.
    const items: [string, string, string, Action | null][] = [
      ['overview', '📊 Tổng quan', '📊 Overview', 'asset.read'], ['findings', '🚨 Lỗ hổng', '🚨 Findings', 'finding.read'],
      ['assets', '🌐 Tài sản', '🌐 Assets', 'asset.read'], ['scan', '📡 Quét', '📡 Scan', 'scan.run'],
      ['ai', '✨ Hỏi AI', '✨ Ask AI', 'ai.use'], ['report', '📑 Báo cáo', '📑 Reports', 'report.export'],
      ['auto', '⏱ Tự động quét', '⏱ Auto-scan', 'scan.read'], ['news', '📰 Tin bảo mật', '📰 Security news', 'intel.read'],
      ['history', '📜 Lịch sử', '📜 History', 'scan.read'], ['engines', '🧰 Engine', '🧰 Engines', 'scan.read'],
      ['settings', '⚙️ Cài đặt', '⚙️ Settings', null],
    ];
    const ok = items.filter(([, , , a]) => !a || ctx.can(a));
    const btns = await Promise.all(ok.map(([screen, vi, en]) => screenButton(ctx, ctx.t(vi, en), screen)));
    const rows: TgButton[][] = [];
    for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
    rows.push([{ text: ctx.t('👤 Liên hệ admin @nhutnhd', '👤 Contact admin @nhutnhd'), url: 'https://t.me/nhutnhd' }]);
    return { html: lines.join('\n'), buttons: rows };
  },
};

/* ---------------- overview (Tổng quan) ---------------- */
export const overviewScreen: TgScreen = {
  name: 'overview', action: 'asset.read',
  keyboardLabel: { vi: '📊 Tổng quan', en: '📊 Overview' },
  async render(ctx) {
    const org = ctx.org!;
    const pf = projectFilter(org, 'project_id');
    const lines = [`📊 ${b(ctx.t('Tổng quan', 'Overview'))} · ${esc(ctx.orgName)}`];
    if (ctx.can('finding.read')) {
      const sev = (await ctx.db.prepare(`SELECT severity, COUNT(*) AS n FROM findings WHERE org_id = ? AND ${pf.sql}
          AND status IN ('NEW','CONFIRMED','IN_PROGRESS','PENDING_VERIFICATION') GROUP BY severity`).bind(org.orgId, ...pf.binds).all<{ severity: string; n: number }>()).results;
      const by = Object.fromEntries(sev.map((x) => [x.severity, x.n]));
      const total = sev.reduce((s, x) => s + x.n, 0);
      lines.push('', b(ctx.t(`Lỗ hổng đang mở: ${total}`, `Open findings: ${total}`)));
      for (const s of SEVERITIES) lines.push(`${SEV_ICON[s]} ${esc(sevName(ctx, s))}: ${by[s] ?? 0}`);
    }
    const apf = projectFilter(org, 'a.project_id');
    const last = (await ctx.db.prepare(
      `SELECT a.name, r.status, r.profile_id, r.created_at FROM assets a
         JOIN scan_runs r ON r.id = (SELECT id FROM scan_runs s WHERE s.org_id = a.org_id AND s.asset_id = a.id ORDER BY s.created_at DESC LIMIT 1)
        WHERE a.org_id = ? AND a.archived_at IS NULL AND ${apf.sql} ORDER BY r.created_at DESC LIMIT 8`,
    ).bind(org.orgId, ...apf.binds).all<{ name: string; status: string; profile_id: string; created_at: string }>()).results;
    lines.push('', b(ctx.t('Lần quét gần nhất theo tài sản', 'Last scan per asset')));
    if (!last.length) lines.push(esc(ctx.t('Chưa có lần quét nào.', 'No scans yet.')));
    for (const r of last) lines.push(`• ${esc(r.name)} — ${esc(r.profile_id)} ${esc(r.status)} · ${esc(r.created_at.slice(0, 16).replace('T', ' '))} UTC`);
    const mon = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM monitors WHERE org_id = ? AND enabled = 1 AND kind = 'SCAN' AND ${pf.sql}`).bind(org.orgId, ...pf.binds).first<{ n: number }>();
    lines.push('', esc(ctx.t(`Lịch giám sát đang bật: ${mon?.n ?? 0}`, `Active scheduled monitors: ${mon?.n ?? 0}`)));
    return {
      html: lines.join('\n'),
      buttons: [
        [await screenButton(ctx, ctx.t('🔴 Lỗ hổng nghiêm trọng', '🔴 Critical findings'), 'findings', { severity: 'CRITICAL' }),
          await screenButton(ctx, ctx.t('📋 Lần quét gần nhất', '📋 Latest scans'), 'scans')],
        [await screenButton(ctx, ctx.t('📰 Tin bảo mật mới', '📰 Security news'), 'news'), await screenButton(ctx, ctx.t('📑 Báo cáo PDF', '📑 PDF report'), 'report')],
        await navRow(ctx, { screen: 'main' }),
      ],
    };
  },
};

/* ---------------- org switch ---------------- */
export const orgScreen: TgScreen = {
  name: 'org', action: null,
  async render(ctx) {
    const orgs = (await ctx.db.prepare(`SELECT o.id, o.name FROM memberships m JOIN organizations o ON o.id = m.org_id
        WHERE m.user_id = ? AND o.status IN ('ACTIVE','SUSPENDED') ORDER BY o.name LIMIT 20`).bind(ctx.user!.id).all<{ id: string; name: string }>()).results;
    const rows: TgButton[][] = [];
    for (const o of orgs) rows.push([await button(ctx, `${o.id === ctx.org?.orgId ? '✅ ' : ''}${o.name}`.slice(0, 60), 'org.set', { org_id: o.id })]);
    rows.push(await navRow(ctx, { screen: 'settings' }));
    return { html: `${b(ctx.t('Chọn doanh nghiệp', 'Choose organization'))}\n${orgLine(ctx)}`, buttons: rows };
  },
};

async function switchOrg(ctx: TgCtx, orgId: string): Promise<boolean> {
  const mc = await memberContext(ctx.db, ctx.user!.id, orgId);
  if (!mc) return false;
  await ctx.db.prepare('UPDATE telegram_chats SET active_org_id = ? WHERE chat_ref = ? AND user_id = ?').bind(orgId, ctx.chatRef, ctx.user!.id).run();
  Object.assign(ctx, { org: mc.org, orgName: mc.orgName, emailOk: mc.emailOk });
  ctx.can = (a) => (MATRIX_CAN(mc.org, a));
  return true;
}

export const orgSet: TgAction = {
  name: 'org.set', action: null,
  async handle(ctx, args) {
    if (!(await switchOrg(ctx, String(args.org_id ?? '')))) { await ctx.edit(esc(ctx.t('Bạn không còn là thành viên của doanh nghiệp này.', 'You are no longer a member of that organization.'))); return; }
    await menu(ctx, 'main');
  },
};

export const orgCmd: TgCommand = {
  name: 'org', action: null,
  description: { vi: 'Xem hoặc đổi doanh nghiệp: /org [tên]', en: 'Show or switch organization: /org [name]' },
  async handle(ctx) {
    const q = ctx.args.join(' ').trim().toLowerCase();
    if (q) {
      const hit = (await ctx.db.prepare(`SELECT o.id, o.name FROM memberships m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = ?`).bind(ctx.user!.id)
        .all<{ id: string; name: string }>()).results.find((o) => o.name.toLowerCase().includes(q));
      if (hit && (await switchOrg(ctx, hit.id))) { await ctx.reply(`✅ ${orgLine(ctx)}`); return; }
      await ctx.reply(esc(ctx.t('Không tìm thấy doanh nghiệp phù hợp.', 'No matching organization.')));
      return;
    }
    await menu(ctx, 'org');
  },
};

/* ---------------- settings (Cài đặt) ---------------- */
const THRESHOLDS: { sev: string; vi: string; en: string }[] = [
  { sev: 'INFO', vi: 'Mọi mức', en: 'All' }, { sev: 'MEDIUM', vi: '≥ Trung bình', en: '≥ Medium' },
  { sev: 'HIGH', vi: '≥ Cao', en: '≥ High' }, { sev: 'CRITICAL', vi: 'Chỉ nghiêm trọng', en: 'Critical only' },
];
const QUIET: (null | [number, number])[] = [null, [22, 6], [21, 7], [23, 7]];

export const settingsScreen: TgScreen = {
  name: 'settings', action: null,
  keyboardLabel: { vi: '⚙️ Cài đặt', en: '⚙️ Settings' },
  async render(ctx) {
    const lines = [`⚙️ ${b(ctx.t('Cài đặt', 'Settings'))}`, orgLine(ctx), `🌐 ${esc(ctx.t('Ngôn ngữ: Tiếng Việt', 'Language: English'))}`];
    const rows: TgButton[][] = [
      [await screenButton(ctx, ctx.t('🏢 Đổi doanh nghiệp', '🏢 Switch org'), 'org'),
        await button(ctx, ctx.lang === 'en' ? '🇻🇳 Tiếng Việt' : '🇬🇧 English', 'settings.lang', { lang: ctx.lang === 'en' ? 'vi' : 'en' })],
    ];
    if (ctx.org && ctx.can('finding.read')) {
      const ch = await personalChannel(ctx.db, ctx.org.orgId, ctx.chatRef);
      const on = ch?.status === 'ACTIVE';
      lines.push('', b(ctx.t('Thông báo tại đây', 'Notifications here')));
      lines.push(on ? `🔔 ${esc(ctx.t('Đang bật', 'On'))} · ${esc(ctx.t('ngưỡng', 'threshold'))} ${esc(sevName(ctx, ch!.min_severity))}+ · ${ch!.mode === 'DIGEST' ? esc(ctx.t('bản tin hằng ngày 08:00', 'daily digest 08:00')) : esc(ctx.t('gửi ngay', 'immediate'))}`
        + (ch!.quiet_start !== null && ch!.quiet_end !== null ? ` · ${esc(ctx.t('giờ yên lặng', 'quiet'))} ${ch!.quiet_start}:00–${ch!.quiet_end}:00` : '')
        : `🔕 ${esc(ctx.t('Đang tắt', 'Off'))}`);
      if (ctx.can('integration.manage')) {
        rows.push([await button(ctx, on ? ctx.t('🔕 Tắt thông báo', '🔕 Turn off') : ctx.t('🔔 Bật thông báo', '🔔 Turn on'), 'notify.toggle', { on: !on })]);
        if (on) {
          rows.push(await Promise.all(THRESHOLDS.slice(0, 2).map((x) => button(ctx, `${ch!.min_severity === x.sev ? '✅ ' : ''}${x[ctx.lang]}`, 'notify.threshold', { sev: x.sev }))));
          rows.push(await Promise.all(THRESHOLDS.slice(2).map((x) => button(ctx, `${ch!.min_severity === x.sev ? '✅ ' : ''}${x[ctx.lang]}`, 'notify.threshold', { sev: x.sev }))));
          rows.push([
            await button(ctx, ch!.mode === 'DIGEST' ? ctx.t('📰 Bản tin: bật', '📰 Digest: on') : ctx.t('📰 Bản tin: tắt', '📰 Digest: off'), 'notify.digest', { on: ch!.mode !== 'DIGEST' }),
            await button(ctx, ctx.t('🌙 Giờ yên lặng', '🌙 Quiet hours'), 'notify.quiet', {}),
          ]);
        }
      } else lines.push(esc(ctx.t('(Chỉ chủ sở hữu/quản trị viên đổi được quy tắc thông báo.)', '(Only owners/admins can change notification rules.)')));
    }
    rows.push([await button(ctx, ctx.t('🔓 Huỷ liên kết', '🔓 Unlink'), 'unlink.ask', {})]);
    rows.push(await navRow(ctx, { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const unlinkAsk: TgAction = { name: 'unlink.ask', action: null, async handle(ctx) { await askUnlink(ctx); } };

export const langSet: TgAction = {
  name: 'settings.lang', action: null,
  async handle(ctx, args) {
    const lang = args.lang === 'en' ? 'en' : 'vi';
    await ctx.db.prepare('UPDATE telegram_chats SET locale = ? WHERE chat_ref = ?').bind(lang, ctx.chatRef).run();
    ctx.lang = lang;
    await ctx.reply(esc(ctx.t('Đã đổi ngôn ngữ.', 'Language changed.')), { keyboard: true });
    await menu(ctx, 'settings');
  },
};

async function updateChannel(ctx: TgCtx, sql: string, binds: unknown[], meta: Record<string, unknown>) {
  const org = ctx.org!;
  const ch = await ensurePersonalChannel(ctx.env, { orgId: org.orgId, chatRef: ctx.chatRef, chatId: ctx.chatId, userId: ctx.user!.id, locale: ctx.lang });
  await ctx.db.prepare(`UPDATE notification_channels SET ${sql}, updated_at = ? WHERE id = ? AND org_id = ?`).bind(...binds, now(), ch.id, org.orgId).run();
  await ctx.audit('integration.channel_update', { channel_id: ch.id, via: 'telegram', ...meta });
  await menu(ctx, 'settings');
}

export const notifyToggle: TgAction = {
  name: 'notify.toggle', action: 'integration.manage', write: true,
  async handle(ctx, args) {
    const on = args.on === true;
    await updateChannel(ctx, `status = ?, failure_count = 0, disabled_reason = ?`, [on ? 'ACTIVE' : 'DISABLED', on ? null : 'user'], { enabled: on });
  },
};
export const notifyThreshold: TgAction = {
  name: 'notify.threshold', action: 'integration.manage', write: true,
  async handle(ctx, args) {
    const sev = THRESHOLDS.find((x) => x.sev === args.sev)?.sev ?? 'HIGH';
    await updateChannel(ctx, 'min_severity = ?', [sev], { min_severity: sev });
  },
};
export const notifyDigest: TgAction = {
  name: 'notify.digest', action: 'integration.manage', write: true,
  async handle(ctx, args) {
    await updateChannel(ctx, `mode = ?, digest_hour = 8, timezone = 'Asia/Ho_Chi_Minh'`, [args.on === true ? 'DIGEST' : 'IMMEDIATE'], { digest: args.on === true });
  },
};
export const notifyQuiet: TgAction = {
  name: 'notify.quiet', action: 'integration.manage', write: true,
  async handle(ctx) {
    const ch = await personalChannel(ctx.db, ctx.org!.orgId, ctx.chatRef);
    const i = QUIET.findIndex((q) => (q === null ? ch?.quiet_start == null : q[0] === ch?.quiet_start && q[1] === ch?.quiet_end));
    const next = QUIET[(i + 1) % QUIET.length];
    await updateChannel(ctx, 'quiet_start = ?, quiet_end = ?', [next?.[0] ?? null, next?.[1] ?? null], { quiet: next });
  },
};

/* ---------------- commands ---------------- */
export const statusCmd: TgCommand = {
  name: 'status', action: 'asset.read',
  description: { vi: 'Lỗ hổng đang mở theo mức độ, lần quét gần nhất', en: 'Open findings by severity, last scans' },
  async handle(ctx) { await menu(ctx, 'overview'); },
};
export const notifyCmd: TgCommand = {
  name: 'notify', action: 'finding.read',
  description: { vi: 'Xem/đổi quy tắc thông báo của cuộc trò chuyện này', en: "Show/change this chat's notification rules" },
  async handle(ctx) { await menu(ctx, 'settings'); },
};
export const menuCmd: TgCommand = {
  name: 'menu', action: null,
  description: { vi: 'Menu chính', en: 'Main menu' },
  async handle(ctx) { await ctx.reply(esc(ctx.t('Menu', 'Menu')), { keyboard: true }); await menu(ctx, 'main'); },
};
export const langCmd: TgCommand = {
  name: 'lang', action: null,
  description: { vi: 'Ngôn ngữ: /lang vi|en', en: 'Language: /lang vi|en' },
  async handle(ctx) { await langSet.handle(ctx, { lang: ctx.args[0] === 'en' ? 'en' : 'vi' }); },
};
