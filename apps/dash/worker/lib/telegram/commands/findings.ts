// Lỗ hổng (findings): severity filters → paged list → finding card with redacted, trimmed evidence and
// [✨ Giải thích] [🔁 Kiểm tra lại] [✅ Xác nhận] [🚫 Báo nhầm] [👤 Giao việc].
// Triage writes go through PATCH /findings/:id (routes/findings.ts: same transition rules, note length, assignee
// validation and audit as the dash). Every write is a single-use confirmation button.
import { redact, redactValue } from '../../redact';
import { parseJson } from '../../util';
import { b, esc, tgSend, type TgButton } from '../render';
import { button, menu, navRow, screenButton } from '../ui';
import type { TgAction, TgCommand, TgCtx, TgScreen } from '../types';
import { api, errText, findAsset, safeText, SEV_ICON, sevName, short } from './api';
import { pager } from './assets';
import { forceReply, setPending } from './input';

const PAGE = 6;
const SEV_FILTERS: { sev: string | null; vi: string; en: string }[] = [
  { sev: 'CRITICAL', vi: 'Nghiêm trọng', en: 'Critical' }, { sev: 'HIGH', vi: 'Cao', en: 'High' },
  { sev: 'MEDIUM', vi: 'Trung bình', en: 'Medium' }, { sev: null, vi: 'Tất cả', en: 'All' },
];
const SEV_WORDS: Record<string, string> = {
  critical: 'CRITICAL', nghiemtrong: 'CRITICAL', high: 'HIGH', cao: 'HIGH', medium: 'MEDIUM', trungbinh: 'MEDIUM', low: 'LOW', thap: 'LOW', info: 'INFO',
};
const STATUS_VI: Record<string, string> = {
  NEW: 'Mới', CONFIRMED: 'Đã xác nhận', IN_PROGRESS: 'Đang xử lý', PENDING_VERIFICATION: 'Chờ kiểm tra', RESOLVED: 'Đã xử lý',
  FALSE_POSITIVE: 'Báo nhầm', RISK_ACCEPTED: 'Chấp nhận rủi ro',
};
const statusName = (ctx: TgCtx, s: string) => (ctx.lang === 'en' ? s.replace(/_/g, ' ').toLowerCase() : STATUS_VI[s] ?? s);
export const EVIDENCE_MAX = 600;

interface FindingItem {
  id: string; title: string; severity: string; status: string; location: string | null; rule_id: string | null; cve: string | null; kev: boolean;
  asset: { id: string; name: string }; assignee: { id: string; name: string | null } | null; evidence?: string | null; recommendation?: string | null;
  first_seen_at: string; last_seen_at: string; engine_id?: string | null;
}

/* ---------------- list ---------------- */
export const findingsScreen: TgScreen = {
  name: 'findings', action: 'finding.read',
  keyboardLabel: { vi: '🚨 Lỗ hổng', en: '🚨 Findings' },
  async render(ctx, args) {
    const page = Math.max(1, Number(args.page) || 1);
    const sev = typeof args.severity === 'string' && /^[A-Z]{3,8}$/.test(args.severity) ? args.severity : null;
    const assetId = typeof args.asset_id === 'string' ? args.asset_id : null;
    const q = new URLSearchParams({ status: 'open', sort: 'priority', size: String(PAGE), page: String(page) });
    if (sev) q.set('severity', sev);
    if (assetId) q.set('asset_id', assetId);
    const r = await api<{ items: FindingItem[]; total: number }>(ctx, 'GET', `/findings?${q}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'main' })] };
    const head = `🚨 ${b(ctx.t('Lỗ hổng đang mở', 'Open findings'))}${sev ? ` · ${SEV_ICON[sev] ?? ''} ${esc(sevName(ctx, sev))}` : ''} (${r.body.total})`;
    const lines = [head];
    if (assetId && r.body.items[0]) lines.push(`🌐 ${esc(short(r.body.items[0].asset.name, 60))}`);
    if (!r.body.items.length) lines.push(esc(ctx.t('Không có lỗ hổng đang mở theo bộ lọc này (chỉ nghĩa là các kiểm tra đã chạy không phát hiện gì).',
      'No open findings for this filter (only means the checks that ran detected nothing).')));
    const rows: TgButton[][] = [];
    const filt: TgButton[] = [];
    for (const f of SEV_FILTERS) {
      filt.push(await screenButton(ctx, `${(f.sev ?? null) === sev ? '✅ ' : ''}${f[ctx.lang]}`, 'findings', { ...(f.sev ? { severity: f.sev } : {}), ...(assetId ? { asset_id: assetId } : {}) }));
    }
    rows.push(filt.slice(0, 2), filt.slice(2));
    for (const f of r.body.items) {
      rows.push([await screenButton(ctx, `${SEV_ICON[f.severity] ?? ''}${f.kev ? '🔥' : ''} ${short(redact(f.title, 200), 40)} · ${short(f.asset.name, 18)}`, 'finding', { id: f.id })]);
    }
    const pg = await pager(ctx, 'findings', { ...(sev ? { severity: sev } : {}), ...(assetId ? { asset_id: assetId } : {}) }, page, r.body.total, PAGE);
    if (pg.length) rows.push(pg);
    rows.push(await navRow(ctx, assetId ? { screen: 'asset', args: { id: assetId } } : { screen: 'main' }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

/* ---------------- card ---------------- */
/** Latest stored evidence, deep-redacted (secret-named keys dropped), JSON-trimmed, then redacted again as text. */
export async function evidenceSnippet(ctx: TgCtx, findingId: string, fallback: string | null | undefined): Promise<string | null> {
  let txt: string | null = null;
  if (ctx.can('finding.read')) {
    const ev = await api<{ kind: string; data: unknown }[]>(ctx, 'GET', `/finding-evidence/${encodeURIComponent(findingId)}`);
    const first = ev.ok ? ev.body[0] : undefined;
    if (first) txt = `${first.kind}: ${JSON.stringify(redactValue(first.data))}`;
  }
  if (!txt && fallback) txt = fallback;
  if (!txt) return null;
  return redact(txt, EVIDENCE_MAX);
}

export const findingScreen: TgScreen = {
  name: 'finding', action: 'finding.read',
  async render(ctx, args) {
    const id = String(args.id ?? '');
    const r = await api<FindingItem>(ctx, 'GET', `/findings/${encodeURIComponent(id)}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx, { screen: 'findings' })] };
    const f = r.body;
    const ev = await evidenceSnippet(ctx, f.id, f.evidence);
    const lines = [
      `${SEV_ICON[f.severity] ?? ''} ${b(redact(f.title, 200))}`,
      `${esc(sevName(ctx, f.severity))} · ${esc(statusName(ctx, f.status))}${f.kev ? ` · 🔥 ${esc(ctx.t('đang bị khai thác (KEV)', 'known exploited (KEV)'))}` : ''}${f.cve ? ` · ${esc(f.cve)}` : ''}`,
      `🌐 ${esc(short(f.asset.name, 80))}${f.location ? ` · <code>${safeText(f.location, 160)}</code>` : ''}`,
      `👤 ${f.assignee ? esc(f.assignee.name ?? f.assignee.id) : esc(ctx.t('Chưa giao', 'Unassigned'))} · ${esc(ctx.t('thấy lần đầu', 'first seen'))} ${esc(f.first_seen_at.slice(0, 10))}`,
    ];
    if (ev) lines.push('', b(ctx.t('Bằng chứng (đã che dữ liệu nhạy cảm)', 'Evidence (redacted)')), `<pre>${esc(ev)}</pre>`);
    if (f.recommendation) lines.push('', b(ctx.t('Khuyến nghị', 'Recommendation')), safeText(f.recommendation, 400));
    const rows: TgButton[][] = [];
    const r1: TgButton[] = [];
    if (ctx.can('ai.use')) r1.push(await button(ctx, ctx.t('✨ Giải thích', '✨ Explain'), 'ai.explain', { id: f.id }));
    r1.push(await button(ctx, ctx.t('📄 Bug report', '📄 Vuln report'), 'finding.bugreport', { id: f.id }));
    rows.push([await button(ctx, ctx.t('⚡ Bug report nhanh (Markdown)', '⚡ Quick bug report (Markdown)'), 'finding.bugreport', { id: f.id, format: 'MD' })]);
    if (ctx.can('scan.run')) r1.push(await screenButton(ctx, ctx.t('🔁 Kiểm tra lại', '🔁 Re-check'), 'recheck', { id: f.id }));
    if (r1.length) rows.push(r1);
    if (ctx.can('finding.write')) {
      const r2: TgButton[] = [];
      if (f.status === 'NEW') r2.push(await screenButton(ctx, ctx.t('✅ Xác nhận', '✅ Confirm'), 'finding.ack', { id: f.id }));
      if (!['FALSE_POSITIVE', 'RESOLVED'].includes(f.status)) r2.push(await button(ctx, ctx.t('🚫 Báo nhầm', '🚫 False positive'), 'finding.fp.ask', { id: f.id }));
      r2.push(await screenButton(ctx, ctx.t('👤 Giao việc', '👤 Assign'), 'finding.assign', { id: f.id }));
      rows.push(r2);
    }
    rows.push(await navRow(ctx, { screen: 'findings', args: { asset_id: f.asset.id } }));
    return { html: lines.join('\n'), buttons: rows };
  },
};

/* ---------------- confirm (ack) ---------------- */
export const ackScreen: TgScreen = {
  name: 'finding.ack', action: 'finding.write',
  async render(ctx, args) {
    const id = String(args.id ?? '');
    const r = await api<FindingItem>(ctx, 'GET', `/findings/${encodeURIComponent(id)}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx)] };
    return {
      html: `✅ ${b(ctx.t('Xác nhận lỗ hổng là thật?', 'Confirm this finding is real?'))}\n${esc(redact(r.body.title, 200))}`,
      buttons: [
        [await button(ctx, ctx.t('✅ Xác nhận', '✅ Confirm'), 'finding.ack', { id }, { singleUse: true }),
          await screenButton(ctx, ctx.t('Huỷ', 'Cancel'), 'finding', { id })],
        await navRow(ctx, { screen: 'finding', args: { id } }),
      ],
    };
  },
};

async function patchFinding(ctx: TgCtx, id: string, body: Record<string, unknown>, done: string): Promise<void> {
  const r = await api(ctx, 'PATCH', `/findings/${encodeURIComponent(id)}`, body);
  if (!r.ok) { await ctx.edit(esc(errText(ctx, r.code)), [await navRow(ctx, { screen: 'finding', args: { id } })]); return; }
  await ctx.audit('telegram.finding', { finding_id: id, ...('status' in body ? { status: body.status } : {}), ...('assignee_user_id' in body ? { assignee: body.assignee_user_id } : {}) });
  await ctx.reply(esc(done));
  await menu(ctx, 'finding', { id });
}

export const ackAction: TgAction = {
  name: 'finding.ack', action: 'finding.write', write: true,
  async handle(ctx, args) { await patchFinding(ctx, String(args.id ?? ''), { status: 'CONFIRMED' }, ctx.t('Đã xác nhận lỗ hổng.', 'Finding confirmed.')); },
};

/* ---------------- false positive (reason via ForceReply) ---------------- */
async function askReason(ctx: TgCtx, id: string): Promise<void> {
  await setPending(ctx, 'fp', { id });
  await tgSend(ctx.env, ctx.chatId, esc(ctx.t('🚫 Vì sao đây là báo nhầm? Trả lời tin nhắn này với lý do (ít nhất 8 ký tự).',
    '🚫 Why is this a false positive? Reply to this message with the reason (at least 8 characters).')),
  { replyMarkup: forceReply(ctx.t('Lý do báo nhầm…', 'Reason…')) });
}

export const fpAskAction: TgAction = {
  name: 'finding.fp.ask', action: 'finding.write', write: true,
  async handle(ctx, args) { await askReason(ctx, String(args.id ?? '')); },
};

/** Confirmation card for a false-positive decision (single-use button carrying the redacted reason server-side). */
async function fpConfirm(ctx: TgCtx, id: string, reasonRaw: string): Promise<void> {
  const reason = redact(reasonRaw.trim(), 500) ?? '';
  if (reason.length < 8) { await askReason(ctx, id); return; }
  const r = await api<FindingItem>(ctx, 'GET', `/findings/${encodeURIComponent(id)}`);
  if (!r.ok) { await ctx.reply(esc(errText(ctx, r.code))); return; }
  await ctx.reply(`🚫 ${b(ctx.t('Đánh dấu báo nhầm?', 'Mark as false positive?'))}\n${esc(redact(r.body.title, 200))}\n${esc(ctx.t('Lý do', 'Reason'))}: <i>${esc(reason)}</i>`, {
    buttons: [[await button(ctx, ctx.t('✅ Xác nhận báo nhầm', '✅ Confirm false positive'), 'finding.fp', { id, reason }, { singleUse: true }),
      await screenButton(ctx, ctx.t('Huỷ', 'Cancel'), 'finding', { id })]],
  });
}

/** Pending-input handler (input:fp). RBAC re-checked: the reply may arrive after a role change. */
export async function onFpReason(ctx: TgCtx, args: Record<string, unknown>, text: string): Promise<void> {
  if (!ctx.can('finding.write')) { await ctx.reply(esc(errText(ctx, 'forbidden'))); return; }
  await fpConfirm(ctx, String(args.id ?? ''), text);
}

export const fpAction: TgAction = {
  name: 'finding.fp', action: 'finding.write', write: true,
  async handle(ctx, args) {
    await patchFinding(ctx, String(args.id ?? ''), { status: 'FALSE_POSITIVE', note: String(args.reason ?? '') }, ctx.t('Đã đánh dấu báo nhầm.', 'Marked as false positive.'));
  },
};

/* ---------------- assign ---------------- */
async function assignees(ctx: TgCtx, findingId: string) {
  const f = await ctx.db.prepare('SELECT project_id FROM findings WHERE id = ? AND org_id = ?').bind(findingId, ctx.org!.orgId).first<{ project_id: string }>();
  if (!f) return [];
  const rs = (await ctx.db.prepare(`SELECT u.id, u.name, m.role, m.project_ids FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = ? AND u.disabled_at IS NULL AND m.role IN ('OWNER','ADMIN','ANALYST','ENGINEER') ORDER BY u.name LIMIT 40`)
    .bind(ctx.org!.orgId).all<{ id: string; name: string; role: string; project_ids: string | null }>()).results;
  return rs.filter((m) => m.project_ids === null || parseJson<string[]>(m.project_ids, []).includes(f.project_id)).slice(0, 12);
}

export const assignScreen: TgScreen = {
  name: 'finding.assign', action: 'finding.write',
  async render(ctx, args) {
    const id = String(args.id ?? '');
    const r = await api<FindingItem>(ctx, 'GET', `/findings/${encodeURIComponent(id)}`);
    if (!r.ok) return { html: esc(errText(ctx, r.code)), buttons: [await navRow(ctx)] };
    const rows: TgButton[][] = [];
    for (const m of await assignees(ctx, id)) {
      rows.push([await button(ctx, `${r.body.assignee?.id === m.id ? '✅ ' : ''}${short(m.name, 40)} · ${m.role}`, 'finding.assign', { id, user_id: m.id }, { singleUse: true })]);
    }
    rows.push(await navRow(ctx, { screen: 'finding', args: { id } }));
    return { html: `👤 ${b(ctx.t('Giao lỗ hổng cho', 'Assign finding to'))}\n${esc(redact(r.body.title, 200))}`, buttons: rows };
  },
};

export const assignAction: TgAction = {
  name: 'finding.assign', action: 'finding.write', write: true,
  async handle(ctx, args) {
    await patchFinding(ctx, String(args.id ?? ''), { assignee_user_id: String(args.user_id ?? '') }, ctx.t('Đã giao việc.', 'Assigned.'));
  },
};

/* ---------------- commands ---------------- */
export const findingsCmd: TgCommand = {
  name: 'findings', aliases: ['lohong'], action: 'finding.read',
  description: { vi: 'Lỗ hổng: /findings [critical|high|medium] [tài sản]', en: 'Findings: /findings [critical|high|medium] [asset]' },
  async handle(ctx) {
    const a = [...ctx.args];
    const sev = a[0] ? SEV_WORDS[a[0].toLowerCase()] : undefined;
    if (sev) a.shift();
    const args: Record<string, unknown> = sev ? { severity: sev } : {};
    if (a.length) {
      const asset = await findAsset(ctx, a.join(' '));
      if (!asset) { await ctx.reply(esc(ctx.t('Không tìm thấy tài sản phù hợp.', 'No matching asset.'))); return; }
      args.asset_id = asset.id;
    }
    await menu(ctx, 'findings', args);
  },
};

export const findingCmd: TgCommand = {
  name: 'finding', action: 'finding.read',
  description: { vi: 'Chi tiết lỗ hổng: /finding <id>', en: 'Finding detail: /finding <id>' },
  async handle(ctx) {
    if (!ctx.args[0]) { await menu(ctx, 'findings'); return; }
    await menu(ctx, 'finding', { id: ctx.args[0] });
  },
};

export const fpCmd: TgCommand = {
  name: 'fp', action: 'finding.write',
  description: { vi: 'Báo nhầm: /fp <id> <lý do>', en: 'False positive: /fp <id> <reason>' },
  async handle(ctx) {
    const [id, ...rest] = ctx.args;
    if (!id) { await ctx.reply(esc(ctx.t('Cú pháp: /fp <id> <lý do>', 'Usage: /fp <id> <reason>'))); return; }
    const reason = ctx.text.replace(/^\/\S+\s+\S+\s*/, '');
    if (!rest.length) { await askReason(ctx, id); return; }
    await fpConfirm(ctx, id, reason);
  },
};

export const ackCmd: TgCommand = {
  name: 'ack', action: 'finding.write',
  description: { vi: 'Xác nhận lỗ hổng: /ack <id>', en: 'Confirm a finding: /ack <id>' },
  async handle(ctx) {
    if (!ctx.args[0]) { await ctx.reply(esc(ctx.t('Cú pháp: /ack <id>', 'Usage: /ack <id>'))); return; }
    await menu(ctx, 'finding.ack', { id: ctx.args[0] });
  },
};

export const assignCmd: TgCommand = {
  name: 'assign', action: 'finding.write',
  description: { vi: 'Giao việc: /assign <id> [tên thành viên]', en: 'Assign: /assign <id> [member name]' },
  async handle(ctx) {
    const [id, ...who] = ctx.args;
    if (!id) { await ctx.reply(esc(ctx.t('Cú pháp: /assign <id> [tên]', 'Usage: /assign <id> [name]'))); return; }
    const q = who.join(' ').toLowerCase();
    if (q) {
      const hit = (await assignees(ctx, id)).filter((m) => m.name.toLowerCase().includes(q));
      if (hit.length === 1) {
        await ctx.reply(`👤 ${b(ctx.t('Giao cho', 'Assign to'))} ${esc(hit[0].name)}?`, {
          buttons: [[await button(ctx, ctx.t('✅ Xác nhận', '✅ Confirm'), 'finding.assign', { id, user_id: hit[0].id }, { singleUse: true })]],
        });
        return;
      }
    }
    await menu(ctx, 'finding.assign', { id });
  },
};
