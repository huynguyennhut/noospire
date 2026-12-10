// 🌙 nightly deep scan (on/off, hour, consent) and 💡 proposed checks for new vulnerabilities that concern the org.
// A proposal never runs by itself: approving it is a person's decision (scan.run) and starts one scan of the
// affected assets with the approved checks.
import { CONSENT_TEXT, CONSENT_TEXT_VERSION } from '../../orchestrator';
import { automationView, decideProposal, deepTargets, loadAutomation, saveDeepScan, scannableAssets, type ProposalRow } from '../../automation';
import { parseJson } from '../../util';
import { b, esc, type TgButton } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import { vnTime } from '../status-card';
import type { TgAction, TgCommand, TgScreen } from '../types';
import { codeOf, errText, short } from './api';

const HOURS = [0, 1, 2, 3] as const;

export const deepScreen: TgScreen = {
  name: 'deep', action: 'scan.read',
  async render(ctx) {
    const a = automationView(await loadAutomation(ctx.db, ctx.org!.orgId));
    const targets = deepTargets(await scannableAssets(ctx.db, ctx.org!));
    const lines = [`🌙 ${b(ctx.t('Quét sâu ban đêm', 'Nightly deep scan'))} · ${esc(ctx.orgName)}`, '',
      a.deep_enabled ? `🟢 ${esc(ctx.t(`Đang bật, chạy lúc ${a.deep_hour}:00 mỗi đêm`, `On, every night at ${a.deep_hour}:00`))}` : `⚪ ${esc(ctx.t('Đang tắt', 'Off'))}`];
    if (a.deep_enabled) lines.push(`🕒 ${esc(ctx.t('Lần tới', 'Next'))}: ${esc(vnTime(a.deep_next_at))}`);
    if (a.deep_last_status && a.deep_last_status !== 'STARTED') lines.push(`⚠️ ${esc(ctx.t('Lần gần nhất', 'Last run'))}: ${esc(errText(ctx, a.deep_last_status))}`);
    lines.push('', esc(ctx.t('Dùng OWASP ZAP, Nuclei và kiểm tra TLS. Tối đa 5 yêu cầu mỗi giây, không dò mật khẩu, không gây quá tải.', 'Uses OWASP ZAP, Nuclei and TLS checks. At most 5 requests per second, no password guessing, no overload.')),
      '', b(ctx.t(`Máy chủ được quét: ${targets.length}`, `Hosts scanned: ${targets.length}`)), ...targets.slice(0, 20).map((x) => `• ${esc(short(x.name, 50))}`));
    const rows: TgButton[][] = [];
    if (ctx.can('monitor.manage')) {
      if (a.deep_enabled) {
        rows.push(await Promise.all(HOURS.map((h) => button(ctx, `${a.deep_hour === h ? '✅ ' : ''}${h}:00`, 'deep.set', { op: 'hour', h }, { singleUse: true }))));
        rows.push([await button(ctx, ctx.t('⏸ Tắt quét sâu', '⏸ Turn off'), 'deep.set', { op: 'off' }, { singleUse: true })]);
      } else {
        lines.push('', `📝 ${b(ctx.t('Điều khoản đồng ý', 'Consent'))}`, `<i>${esc(CONSENT_TEXT[ctx.lang])}</i>`);
        rows.push([await button(ctx, ctx.t('✅ Tôi đồng ý & bật', '✅ I consent & turn on'), 'deep.set', { op: 'on', consent: true }, { singleUse: true })]);
      }
    }
    rows.push(await navRow(ctx, { screen: 'auto' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

export const deepSet: TgAction = {
  name: 'deep.set', action: 'monitor.manage', write: true,
  async handle(ctx, args) {
    const op = String(args.op ?? '');
    const h = Number(args.h);
    try {
      if (op === 'on') await saveDeepScan(ctx.env, ctx.org!, ctx.user!, { enabled: true, consent: args.consent === true ? { accepted: true, text_version: CONSENT_TEXT_VERSION } : null });
      else if (op === 'off') await saveDeepScan(ctx.env, ctx.org!, ctx.user!, { enabled: false });
      else if (op === 'hour' && (HOURS as readonly number[]).includes(h)) await saveDeepScan(ctx.env, ctx.org!, ctx.user!, { enabled: true, hour: h });
      else return;
    } catch (e) { await ctx.edit(`⛔ ${esc(errText(ctx, codeOf(e)))}`, [await navRow(ctx, { screen: 'deep' })]); return; }
    await ctx.audit('telegram.automation', { op: `deep.${op}` });
    await menu(ctx, 'deep');
  },
};

export const proposalsScreen: TgScreen = {
  name: 'proposals', action: 'intel.read',
  async render(ctx) {
    const rows = (await ctx.db.prepare(`SELECT * FROM engine_proposals WHERE org_id = ? ORDER BY status = 'PROPOSED' DESC, created_at DESC LIMIT 8`).bind(ctx.org!.orgId).all<ProposalRow>()).results;
    const open = rows.filter((r) => r.status === 'PROPOSED');
    const lines = [`💡 ${b(ctx.t('Đề xuất kiểm tra mới', 'Proposed checks'))}`,
      esc(ctx.t('Khi có lỗ hổng mới liên quan tới công nghệ bạn dùng, NoosPire đề xuất tại đây. Chỉ chạy khi bạn duyệt.', 'When a new vulnerability concerns technology you use, NoosPire proposes a check here. It runs only if you approve.')), ''];
    if (!rows.length) lines.push(`✅ ${esc(ctx.t('Chưa có lỗ hổng mới nào khớp với hạ tầng của bạn.', 'No new vulnerability matches your infrastructure.'))}`);
    const btns: TgButton[][] = [];
    for (const r of rows) {
      const n = parseJson<string[]>(r.assets, []).length;
      lines.push(`${r.status === 'PROPOSED' ? '🆕' : r.status === 'APPROVED' ? '✅' : '✖️'} ${b(r.cve ?? r.advisory_id)} ${esc(short(r.product ?? r.title, 60))} · ${esc(ctx.t(`${n} tài sản`, `${n} assets`))}`);
    }
    if (ctx.can('scan.run')) for (const r of open.slice(0, 4)) {
      btns.push([await button(ctx, `✅ ${ctx.t('Duyệt & quét', 'Approve & scan')} ${short(r.cve ?? r.advisory_id, 20)}`, 'proposal.decide', { id: r.id, ok: true }, { singleUse: true }),
        await button(ctx, '✖️', 'proposal.decide', { id: r.id, ok: false }, { singleUse: true })]);
    }
    btns.push(await navRow(ctx, { screen: 'news' }));
    return { html: lines.join('\n'), buttons: btns };
  },
};

export const proposalDecide: TgAction = {
  name: 'proposal.decide', action: 'scan.run', write: true,
  async handle(ctx, args) {
    let note: string;
    try {
      const r = await decideProposal(ctx.env, ctx.org!, ctx.user!, String(args.id ?? ''), args.ok === true);
      note = r.batch_id ? ctx.t('✅ Đã duyệt. Đang quét các tài sản liên quan.', '✅ Approved. Scanning the affected assets.') : r.code ? `✅ ${ctx.t('Đã duyệt, nhưng chưa quét được', 'Approved, but the scan could not start')}: ${errText(ctx, r.code)}` : ctx.t('Đã bỏ qua đề xuất.', 'Proposal dismissed.');
    } catch (e) { note = `⛔ ${errText(ctx, codeOf(e))}`; }
    await ctx.edit(esc(note), [[await screenButton(ctx, ctx.t('💡 Đề xuất khác', '💡 Other proposals'), 'proposals')], await navRow(ctx, { screen: 'news' })]);
  },
};

export const deepCmd: TgCommand = {
  name: 'deep', aliases: ['quetsau'], action: 'scan.read',
  description: { vi: 'Quét sâu ban đêm', en: 'Nightly deep scan' },
  async handle(ctx) { await menu(ctx, 'deep'); },
};
export const proposalsCmd: TgCommand = {
  name: 'proposals', aliases: ['dexuat'], action: 'intel.read',
  description: { vi: 'Đề xuất kiểm tra lỗ hổng mới', en: 'Proposed checks for new vulnerabilities' },
  async handle(ctx) { await menu(ctx, 'proposals'); },
};
