// First contact: /start, /link, /unlink, /help, and the "bot not activated" card.
import { auditStmt, type AuditAction } from '../../audit';
import { isBotActive } from '../../botkey';
import { sha256Hex } from '../../util';
import { bindOrgChannel, bindUserChat, claimCode, unbindChat } from '../link';
import { b, esc } from '../render';
import type { Lang, TgAction, TgCommand, TgCtx } from '../types';
import { button, menu, navRow, screenButton } from '../ui';
import { COMMANDS } from './index';

export const LINK_CODE_RE = /^[a-z0-9]{16}$/;

export function howToLink(lang: Lang): string {
  return lang === 'en'
    ? '👋 <b>Link this chat to NoosPire</b>\n1. Open the dash → <b>Notifications → Telegram</b>\n2. Create a link code\n3. Send the code here (or <code>/link &lt;code&gt;</code>)'
    : '👋 <b>Liên kết cuộc trò chuyện này với NoosPire</b>\n1. Mở trang Dash → <b>Thông báo → Telegram</b>\n2. Bấm tạo mã liên kết\n3. Gửi mã đó vào đây (hoặc <code>/link &lt;mã&gt;</code>)';
}

export async function botOffCard(ctx: TgCtx): Promise<void> {
  const rows = ctx.can('integration.manage') ? [[await button(ctx, ctx.t('🔑 Nhập secret key', '🔑 Enter secret key'), 'botkey.ask')]] : [];
  rows.push([await screenButton(ctx, ctx.t('🏢 Đổi doanh nghiệp', '🏢 Switch org'), 'org')]);
  await ctx.reply(`🔒 ${esc(ctx.t(
    `Bot chưa được kích hoạt cho doanh nghiệp ${ctx.orgName ?? ''}. Quản trị viên doanh nghiệp dán secret key do NoosPire cấp vào đây, hoặc nhập tại Dash → Thông báo → Bot Telegram.`,
    `The bot is not activated for ${ctx.orgName ?? 'this organization'}. An org admin pastes the secret key issued by NoosPire here, or enters it in Dash → Notifications → Telegram bot.`,
  ))}`, { buttons: rows });
}

/** Why a code did not work, so the person knows what to do next. */
async function codeProblem(ctx: TgCtx, code: string): Promise<string> {
  const row = await ctx.db.prepare('SELECT used_at, expires_at FROM telegram_link_codes WHERE code_hash = ?').bind(await sha256Hex(code)).first<{ used_at: string | null; expires_at: string }>();
  if (!row) return ctx.t('Mã không hợp lệ: có thể bạn đã tạo mã mới hơn, hoặc chép thiếu ký tự. Tạo lại mã trong Dash rồi gửi vào đây.', 'Invalid code: you may have created a newer one, or missed a character. Create a new code in the dash and send it here.');
  if (row.used_at) return ctx.t('Mã này đã được dùng rồi. Tạo mã mới trong Dash rồi gửi vào đây.', 'This code was already used. Create a new one in the dash and send it here.');
  return ctx.t('Mã đã hết hạn. Tạo mã mới trong Dash rồi gửi vào đây.', 'This code has expired. Create a new one in the dash and send it here.');
}

/** Uses a link code (private chat → the user's account; group or private → an org notification channel). */
export async function linkWith(ctx: TgCtx, raw: string): Promise<void> {
  const codeText = raw.trim().toLowerCase();
  const c = /^[a-z0-9]{8,64}$/.test(codeText) ? await claimCode(ctx.db, codeText) : null;
  if (!c) {
    // Tapping the same deep link twice: already done.
    if (ctx.link && ctx.user) { await ctx.reply(`✅ ${esc(ctx.t('Cuộc trò chuyện này đã liên kết rồi.', 'This chat is already linked.'))}`, { keyboard: true }); return; }
    await ctx.reply(`❌ ${esc(await codeProblem(ctx, codeText))}`);
    return;
  }
  if (c.kind === 'USER') {
    if (ctx.chatType !== 'private' || !c.user_id) { await ctx.reply(esc(ctx.t('Chỉ liên kết tài khoản trong trò chuyện riêng với bot.', 'Accounts can only be linked in a private chat with the bot.'))); return; }
    await bindUserChat(ctx.env, { chatId: ctx.chatId, chatType: 'private', fromId: ctx.chatId, userId: c.user_id, via: 'code' });
    const orgs = (await ctx.db.prepare('SELECT org_id FROM memberships WHERE user_id = ?').bind(c.user_id).all<{ org_id: string }>()).results;
    if (orgs.length) {
      await ctx.db.batch(orgs.map((o) => auditStmt(ctx.db, { orgId: o.org_id, actor: `telegram:${c.user_id}`, actorLabel: 'Telegram', action: 'integration.telegram_linked' as AuditAction,
        objectType: 'telegram_chat', objectId: ctx.chatRef.slice(0, 16), meta: { kind: 'USER' } })));
    }
    await ctx.reply(`✅ ${b(ctx.t('Đã liên kết tài khoản NoosPire', 'Your NoosPire account is linked'))}\n${esc(ctx.t('Dùng bàn phím bên dưới, hoặc gõ /menu để bắt đầu.', 'Use the keyboard below, or type /menu to start.'))}`, { keyboard: true });
    return;
  }
  if (!c.org_id || !c.channel_id) return;
  await bindOrgChannel(ctx.env, c.org_id, c.channel_id, { id: ctx.chatId, type: ctx.chatType });
  await auditStmt(ctx.db, { orgId: c.org_id, actor: 'system', actorLabel: 'telegram', action: 'integration.telegram_linked' as AuditAction,
    objectType: 'notification_channel', objectId: c.channel_id, meta: { kind: 'CHANNEL', chat_type: ctx.chatType } }).run();
  const org = await ctx.db.prepare('SELECT name FROM organizations WHERE id = ?').bind(c.org_id).first<{ name: string }>();
  await ctx.reply(`✅ ${esc(ctx.t(`Kênh thông báo đã liên kết với ${org?.name ?? 'NoosPire'}.`, `Notification channel linked to ${org?.name ?? 'NoosPire'}.`))}`);
}

const WELCOME = (ctx: TgCtx) => `🛡 ${b(ctx.t('Chào mừng đến với NoosPire', 'Welcome to NoosPire'))}\n${esc(ctx.t('Hạ tầng triển khai bảo mật trên', 'Security deployment infrastructure by'))} <b>Empire Team × NoosForge Lab</b> <i>${esc(ctx.t('(Bản thử nghiệm)', '(Beta)'))}</i>\n\n${esc(ctx.t(
  'Theo dõi tài sản, quét lỗ hổng, nhận cảnh báo và báo cáo ngay trong Telegram.', 'Watch your assets, scan for vulnerabilities, get alerts and reports right in Telegram.'))}`;

export const start: TgCommand = {
  name: 'start', requiresLink: false, action: null,
  description: { vi: 'Bắt đầu, mở menu chính', en: 'Start, open the main menu' },
  async handle(ctx) {
    if (ctx.args[0]) { await linkWith(ctx, ctx.args[0]); return; }
    if (!ctx.link) { await ctx.reply(`${WELCOME(ctx)}\n\n${howToLink(ctx.lang)}`); return; }
    await ctx.reply(`${WELCOME(ctx)}\n\n${esc(ctx.t(`Xin chào ${ctx.user?.name ?? ''}!`, `Hello ${ctx.user?.name ?? ''}!`))}`, { keyboard: true });
    if (ctx.org && !(await isBotActive(ctx.db, ctx.org.orgId))) { await botOffCard(ctx); return; }
    await menu(ctx, 'main');
  },
};

export const link: TgCommand = {
  name: 'link', requiresLink: false, action: null,
  description: { vi: 'Liên kết bằng mã: /link <mã>', en: 'Link with a code: /link <code>' },
  async handle(ctx) { if (ctx.args[0]) await linkWith(ctx, ctx.args[0]); else await ctx.reply(howToLink(ctx.lang)); },
};

export async function askUnlink(ctx: TgCtx) {
  await ctx.edit(esc(ctx.t('Huỷ liên kết cuộc trò chuyện này khỏi tài khoản NoosPire? Bạn sẽ không nhận thông báo tại đây nữa.',
    'Unlink this chat from your NoosPire account? You will stop receiving notifications here.')),
  [[await button(ctx, ctx.t('✅ Xác nhận huỷ liên kết', '✅ Confirm unlink'), 'unlink.confirm', {}, { singleUse: true }),
    await screenButton(ctx, ctx.t('Không, giữ lại', 'No, keep it'), 'settings')]]);
}
export const unlink: TgCommand = {
  name: 'unlink', action: null,
  description: { vi: 'Huỷ liên kết cuộc trò chuyện này', en: 'Unlink this chat' },
  async handle(ctx) { await askUnlink(ctx); },
};
export const unlinkConfirm: TgAction = {
  name: 'unlink.confirm', action: null,
  async handle(ctx) {
    const userId = ctx.user!.id;
    const { orgs } = await unbindChat(ctx.db, ctx.chatRef);
    const all = new Set(orgs);
    for (const o of (await ctx.db.prepare('SELECT org_id FROM memberships WHERE user_id = ?').bind(userId).all<{ org_id: string }>()).results) all.add(o.org_id);
    if (all.size) {
      await ctx.db.batch([...all].map((o) => auditStmt(ctx.db, { orgId: o, actor: `telegram:${userId}`, actorLabel: 'Telegram',
        action: 'integration.telegram_unlinked' as AuditAction, objectType: 'telegram_chat', objectId: ctx.chatRef.slice(0, 16), meta: {} })));
    }
    await ctx.edit(esc(ctx.t('Đã huỷ liên kết. Muốn dùng lại, tạo mã mới trong Dash.', 'Unlinked. To use the bot again, create a new code in the dash.')));
  },
};

const GROUPS: { vi: string; en: string; names: string[] }[] = [
  { vi: '📊 Theo dõi', en: '📊 Monitor', names: ['menu', 'status', 'live', 'assets', 'findings', 'posture', 'tasks', 'news', 'proposals'] },
  { vi: '📡 Quét', en: '📡 Scan', names: ['scan', 'scanall', 'scans', 'cancel', 'recheck', 'auto', 'deep', 'monitor', 'engines'] },
  { vi: '🛠 Xử lý', en: '🛠 Act', names: ['finding', 'ack', 'fp', 'assign', 'scope', 'discover', 'report'] },
  { vi: '✨ AI', en: '✨ AI', names: ['ai', 'explain'] },
  { vi: '⚙️ Tài khoản', en: '⚙️ Account', names: ['org', 'notify', 'lang', 'key', 'link', 'unlink', 'help'] },
];
export const help: TgCommand = {
  name: 'help', requiresLink: false, action: null,
  description: { vi: 'Danh sách lệnh', en: 'Command list' },
  async handle(ctx) {
    if (!ctx.link) { await ctx.reply(`${WELCOME(ctx)}\n\n${howToLink(ctx.lang)}`); return; }
    const usable = new Map(COMMANDS.filter((c) => !c.hidden && (!c.action || ctx.can(c.action))).map((c) => [c.name, c]));
    const lines = [b(ctx.t('Lệnh bạn dùng được', 'Commands you can use'))];
    for (const g of GROUPS) {
      const cs = g.names.flatMap((n) => usable.get(n) ?? []);
      if (cs.length) lines.push('', b(g[ctx.lang]), ...cs.map((c) => `/${c.name} · ${esc(c.description[ctx.lang])}`));
    }
    lines.push('', esc(ctx.t('Hoặc cứ nhắn bình thường, ví dụ “quét lại trang cms”.', 'Or just type, for example “scan the cms site again”.')));
    await ctx.reply(lines.join('\n'), { buttons: [await navRow(ctx)] });
  },
};
