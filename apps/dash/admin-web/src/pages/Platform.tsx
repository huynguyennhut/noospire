// 0017 — Platform settings (SUPERADMIN): the platform AI key (Anthropic) and outgoing mail (provider, sender, Resend key).
// Secrets are write-only: the API only ever returns whether a value is set and its last 4 characters. Saving needs
// step-up (the StepUp host prompts automatically) and a reason; every change is platform-audited.
import { useState } from 'react';
import { api, useQuery } from '../lib/api';
import { useI18n } from '../i18n';
import { Button, F, Frame, Loadable, Notice, PageHead, Pill, useDocTitle, useToast } from '../components/ui';
import { Guard } from '../components/admin';

interface Secret { set: boolean; source: 'STORED' | 'WORKER_SECRET' | 'TENANT_WORKER_SECRET' | null; hint: string | null; readable: boolean | null; updated_at: string | null }
interface Settings {
  ai: { provider: string; base_url: string | null; model: string | null; api_key: Secret; use_gateway: boolean; gateway_configured: boolean; last_platform_ok_at: string | null };
  mail: { provider: string; provider_source: string; from: string | null; resend_api_key: Secret };
  telegram: { token: Secret };
  data_key: boolean;
}

const S = {
  vi: {
    lede: 'Khoá AI và hệ thống gửi mail dùng chung cho toàn nền tảng. Khoá được mã hoá, chỉ ghi — sau khi lưu chỉ hiển thị 4 ký tự cuối.',
    ai: 'Trợ lý AI (Claude)', aiSub: 'Khoá Anthropic của nền tảng — dùng cho mọi doanh nghiệp không có khoá riêng.',
    key: 'Khoá API', notSet: 'Chưa cấu hình', stored: 'Lưu trong NoosPire', workerSecret: 'Worker secret', unreadable: 'Không giải mã được (DATA_KEY đã đổi?)',
    newKey: 'Khoá mới', keyHelp: 'Dán khoá dạng sk-ant-… Để trống nếu không đổi.',
    aiProvider: 'Nhà cung cấp AI', prov: { anthropic: 'Anthropic (chính hãng)', nghimmo: 'nghimmo (api.nghimmo.com)', custom: 'Hạ tầng khác (tương thích Anthropic)' }, baseUrl: 'Địa chỉ API', model: 'Tên model', modelHelp: 'Để trống = mặc định của NoosPire. nghimmo dùng tên như nghi/claude-opus-5.5.', provKey: 'Đổi nhà cung cấp phải nhập khoá của nhà cung cấp đó.', thirdParty: 'Nội dung gửi cho AI (dữ liệu lỗ hổng đã che thông tin nhạy cảm) sẽ đi qua bên thứ ba này.', chat: 'Hỏi thử AI', chatOk: '{model} trả lời sau {ms} ms ({tokens} token): {text}', quota: 'Hạn mức còn lại', quotaLine: '{left} / {total} token · tối đa {rate} lượt/phút · hết hạn {exp}',
    test: 'Kiểm tra kết nối', testOk: 'Kết nối được ({ms} ms) · {models}', testFail: 'Không dùng được: {code}', clear: 'Xoá khoá đã lưu',
    mail: 'Gửi mail', mailSub: 'outbox = chỉ lưu trong hộp thư nền tảng (không gửi ra ngoài); resend = gửi thật qua Resend.',
    provider: 'Nhà cung cấp', from: 'Người gửi', fromHelp: 'Ví dụ: NoosPire <no-reply@ten-mien-cua-ban.vn> (tên miền đã xác minh trên Resend)',
    resendKey: 'Khoá Resend', sendTest: 'Gửi thư thử tới tôi', mailSent: 'Thư thử: {status}', save: 'Lưu thay đổi', reason: 'Lý do thay đổi',
    reasonHelp: 'Bắt buộc (≥ 5 ký tự), ghi vào nhật ký nền tảng.', saved: 'Đã lưu cài đặt', noDataKey: 'DATA_KEY chưa cấu hình — không lưu được khoá bí mật.',
    bot: 'Bot Telegram', botSub: 'Token từ @BotFather. Khi lưu, NoosPire kiểm tra token với Telegram rồi tự nối webhook về dash.', botToken: 'Token bot', botHelp: 'Dạng 123456789:AA… Để trống nếu không đổi.',
    source: 'Nguồn', default: 'Mặc định', workerVar: 'biến Worker', tenantSecret: 'Worker secret của noospire-dash',
    lastOk: 'Lần gọi AI thành công gần nhất: {at}', tenantNote: 'Khoá đang nằm trong Worker secret của ứng dụng tenant — trang admin không đọc hay kiểm tra trực tiếp được. Lưu khoá ở đây để quản lý và kiểm tra tập trung (khoá lưu ở đây được ưu tiên).',
  },
  en: {
    lede: 'Platform-wide AI key and outgoing mail. Keys are encrypted and write-only — after saving only the last 4 characters are shown.',
    ai: 'AI assistant (Claude)', aiSub: 'Platform Anthropic key — used by every organization without its own key.',
    key: 'API key', notSet: 'Not configured', stored: 'Stored in NoosPire', workerSecret: 'Worker secret', unreadable: 'Cannot be decrypted (DATA_KEY rotated?)',
    newKey: 'New key', keyHelp: 'Paste a key like sk-ant-… Leave empty to keep the current one.',
    aiProvider: 'AI provider', prov: { anthropic: 'Anthropic (official)', nghimmo: 'nghimmo (api.nghimmo.com)', custom: 'Other (Anthropic-compatible)' }, baseUrl: 'API address', model: 'Model name', modelHelp: 'Empty = NoosPire default. nghimmo uses names like nghi/claude-opus-5.5.', provKey: 'Changing the provider needs that provider’s key.', thirdParty: 'What is sent to the AI (finding data with secrets redacted) passes through this third party.', chat: 'Ask the AI', chatOk: '{model} answered in {ms} ms ({tokens} tokens): {text}', quota: 'Remaining quota', quotaLine: '{left} / {total} tokens · up to {rate} calls/min · expires {exp}',
    test: 'Test connection', testOk: 'Reachable ({ms} ms) · {models}', testFail: 'Not usable: {code}', clear: 'Clear stored key',
    mail: 'Outgoing mail', mailSub: 'outbox = kept in the platform outbox only (nothing leaves); resend = delivered via Resend.',
    provider: 'Provider', from: 'Sender', fromHelp: 'e.g. NoosPire <no-reply@your-domain.com> (a domain verified in Resend)',
    resendKey: 'Resend key', sendTest: 'Send me a test mail', mailSent: 'Test mail: {status}', save: 'Save changes', reason: 'Reason for the change',
    reasonHelp: 'Required (≥ 5 chars), written to the platform audit log.', saved: 'Settings saved', noDataKey: 'DATA_KEY is not configured — secrets cannot be stored.',
    bot: 'Telegram bot', botSub: 'Token from @BotFather. On save, NoosPire checks it with Telegram and reconnects the webhook to the dash.', botToken: 'Bot token', botHelp: 'Looks like 123456789:AA… Leave empty to keep the current one.',
    source: 'Source', default: 'Default', workerVar: 'Worker variable', tenantSecret: 'noospire-dash Worker secret',
    lastOk: 'Last successful AI call: {at}', tenantNote: 'The key lives in the tenant Worker secret — the admin plane cannot read or test it directly. Store a key here to manage and test it centrally (a stored key takes precedence).',
  },
};
const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ''));

export function PlatformPage() {
  useDocTitle('nav.platform');
  const { lang, fmtDateTime, errorText } = useI18n();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  const toast = useToast();
  const q = useQuery<Settings>('/admin/platform/settings');
  const [bot, setBot] = useState('');
  const [aiKey, setAiKey] = useState('');
  const [ap, setAp] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const quotaQ = useQuery<{ available: boolean; total?: number; remaining?: number; rate_per_min?: number; expires_at?: string | null }>('/admin/platform/settings/ai-quota');
  const [provider, setProvider] = useState<string | null>(null);
  const [from, setFrom] = useState<string | null>(null);
  const [resendKey, setResendKey] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<string | null>(null);

  const save = async (extra: Record<string, unknown> = {}) => {
    const body: Record<string, unknown> = { reason: reason.trim(), ...extra };
    if (bot.trim()) body.telegram_bot_token = bot.trim();
    if (aiKey.trim()) body.ai_api_key = aiKey.trim();
    if (ap !== null) { body.ai_provider = ap; if (ap !== 'custom') body.ai_base_url = null; }
    if (baseUrl !== null) body.ai_base_url = baseUrl.trim() || null;
    if (model !== null) body.ai_model = model.trim() || null;
    if (provider !== null) body.mail_provider = provider;
    if (from !== null) body.mail_from = from.trim() || null;
    if (resendKey.trim()) body.resend_api_key = resendKey.trim();
    setBusy('save');
    try {
      await api('/admin/platform/settings', { method: 'PUT', body });
      toast(s.saved); setBot(''); setAiKey(''); setResendKey(''); setAp(null); setBaseUrl(null); setModel(null); quotaQ.reload(); setProvider(null); setFrom(null); setReason(''); q.reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  const aiTest = async () => {
    setBusy('ai');
    try {
      const r = await api<{ ok: boolean; ms?: number; models?: string[]; code?: string }>('/admin/platform/settings/ai-test', { body: {} });
      setTest(r.ok ? fill(s.testOk, { ms: r.ms ?? 0, models: (r.models ?? []).slice(0, 3).join(', ') }) : fill(s.testFail, { code: r.code ?? '?' }));
    } catch (e) { setTest(errorText(e)); } finally { setBusy(null); }
  };
  const aiChat = async () => {
    setBusy('chat');
    try {
      const r = await api<{ ok: boolean; ms?: number; model?: string; text?: string; tokens?: number; code?: string }>('/admin/platform/settings/ai-chat', { body: {} });
      setTest(r.ok ? fill(s.chatOk, { model: r.model ?? '', ms: r.ms ?? 0, tokens: r.tokens ?? 0, text: r.text ?? '' }) : fill(s.testFail, { code: r.code ?? '?' })); quotaQ.reload();
    } catch (e) { setTest(errorText(e)); } finally { setBusy(null); }
  };
  const mailTest = async () => {
    setBusy('mail');
    try { const r = await api<{ status: string; error: string | null }>('/admin/platform/mail/test', { body: {} }); toast(fill(s.mailSent, { status: r.status + (r.error ? ` — ${r.error}` : '') }), r.status === 'FAILED' ? 'bad' : undefined); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  const secretLine = (x: Secret) => x.set
    ? <><Pill tone={x.readable === false ? 'bad' : 'ok'}>{x.source === 'STORED' ? s.stored : x.source === 'TENANT_WORKER_SECRET' ? s.tenantSecret : s.workerSecret}</Pill>{x.hint ? <span className="mono faint"> ••••{x.hint}</span> : null}
      {x.readable === false ? <span className="overdue"> {s.unreadable}</span> : null}{x.updated_at ? <span className="faint small"> · {fmtDateTime(x.updated_at)}</span> : null}</>
    : <Pill tone="wait">{s.notSet}</Pill>;
  const canSave = reason.trim().length >= 5 && (bot.trim() || aiKey.trim() || ap !== null || baseUrl !== null || model !== null || provider !== null || from !== null || resendKey.trim());

  return (
    <>
      <PageHead title={lang === 'en' ? 'Platform settings' : 'Cài đặt nền tảng'} lede={s.lede}
        actions={<Button size="sm" icon="refresh" onClick={q.reload}>{lang === 'en' ? 'Refresh' : 'Làm mới'}</Button>} />
      <Loadable q={q} rows={8}>
        {(d) => (
          <div className="stack-lg">
            {!d.data_key ? <Notice tone="bad" icon="alert">{s.noDataKey}</Notice> : null}
            <Frame title={s.bot} sub={s.botSub}>
              <div className="stack">
                <dl className="kv"><dt>{s.botToken}</dt><dd>{secretLine(d.telegram.token)}</dd></dl>
                <Guard>{(dis) => (
                  <F label={s.botToken} help={s.botHelp} optional>{(id) => <input id={id} className="input mono" type="password" autoComplete="off" value={bot} disabled={dis} onChange={(e) => setBot(e.target.value)} placeholder="123456789:AA…" />}</F>
                )}</Guard>
              </div>
            </Frame>
            <Frame title={s.ai} sub={s.aiSub}>
              <div className="stack">
                <dl className="kv"><dt>{s.key}</dt><dd>{secretLine(d.ai.api_key)}</dd></dl>
                {d.ai.last_platform_ok_at ? <span className="small faint">{fill(s.lastOk, { at: fmtDateTime(d.ai.last_platform_ok_at) })}</span> : null}
                {d.ai.api_key.source === 'TENANT_WORKER_SECRET' ? <Notice icon="info">{s.tenantNote}</Notice> : null}
                <Guard>{(dis) => (
                  <div className="stack">
                    <F label={s.newKey} help={s.keyHelp} optional>{(id) => <input id={id} className="input mono" type="password" autoComplete="off" value={aiKey} disabled={dis} onChange={(e) => setAiKey(e.target.value)} placeholder="sk-ant-…" />}</F>
                    <F label={s.aiProvider} help={s.provKey}>{(id) => (
                      <select id={id} className="select" value={ap ?? d.ai.provider} disabled={dis} onChange={(e) => setAp(e.target.value)}>
                        {(['anthropic', 'nghimmo', 'custom'] as const).map((x) => <option key={x} value={x}>{s.prov[x]}</option>)}
                      </select>
                    )}</F>
                    {(ap ?? d.ai.provider) === 'custom' ? <F label={s.baseUrl}>{(id) => <input id={id} className="input mono" value={baseUrl ?? d.ai.base_url ?? ''} disabled={dis} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://…" />}</F> : null}
                    <F label={s.model} help={s.modelHelp} optional>{(id) => <input id={id} className="input mono" value={model ?? d.ai.model ?? ''} disabled={dis} onChange={(e) => setModel(e.target.value)} placeholder="claude-opus-5-5" />}</F>
                    {(ap ?? d.ai.provider) !== 'anthropic' ? <Notice tone="warn" icon="alert">{s.thirdParty}</Notice> : null}
                    {quotaQ.data?.available ? (
                      <div className="stack-sm">
                        <span className="small">{s.quota}: {fill(s.quotaLine, { left: (quotaQ.data.remaining ?? 0).toLocaleString(), total: (quotaQ.data.total ?? 0).toLocaleString(), rate: quotaQ.data.rate_per_min ?? '?', exp: quotaQ.data.expires_at ? fmtDateTime(quotaQ.data.expires_at) : '—' })}</span>
                        <progress style={{ width: '100%' }} max={quotaQ.data.total ?? 1} value={quotaQ.data.remaining ?? 0} aria-label={s.quota} />
                      </div>
                    ) : null}
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <Button size="sm" icon="refresh" busy={busy === 'ai'} disabled={dis} onClick={() => void aiTest()}>{s.test}</Button>
                      <Button size="sm" icon="search" busy={busy === 'chat'} disabled={dis} onClick={() => void aiChat()}>{s.chat}</Button>
                      {d.ai.api_key.source === 'STORED' ? <Button size="sm" variant="ghost" icon="x" disabled={dis || reason.trim().length < 5} onClick={() => void save({ ai_api_key: null })}>{s.clear}</Button> : null}
                    </div>
                    {test ? <Notice tone={test.startsWith(s.testFail.slice(0, 6)) ? 'warn' : 'ok'} icon="info">{test}</Notice> : null}
                  </div>
                )}</Guard>
              </div>
            </Frame>
            <Frame title={s.mail} sub={s.mailSub}>
              <div className="stack">
                <dl className="kv">
                  <dt>{s.provider}</dt>
                  <dd><Pill tone={d.mail.provider === 'resend' ? 'ok' : 'neutral'}>{d.mail.provider}</Pill> <span className="faint small">{s.source}: {d.mail.provider_source === 'DEFAULT' ? s.default : d.mail.provider_source === 'STORED' ? s.stored : s.workerVar}</span></dd>
                  <dt>{s.from}</dt><dd className="mono break">{d.mail.from ?? '—'}</dd>
                  <dt>{s.resendKey}</dt><dd>{secretLine(d.mail.resend_api_key)}</dd>
                </dl>
                <Guard>{(dis) => (
                  <div className="stack">
                    <F label={s.provider}>{(id) => (
                      <select id={id} className="select" value={provider ?? d.mail.provider} disabled={dis} onChange={(e) => setProvider(e.target.value)}>
                        <option value="outbox">outbox</option><option value="resend">resend</option>
                      </select>
                    )}</F>
                    <F label={s.from} help={s.fromHelp} optional>{(id) => <input id={id} className="input" value={from ?? d.mail.from ?? ''} disabled={dis} onChange={(e) => setFrom(e.target.value)} />}</F>
                    <F label={s.resendKey} optional>{(id) => <input id={id} className="input mono" type="password" autoComplete="off" value={resendKey} disabled={dis} onChange={(e) => setResendKey(e.target.value)} placeholder="re_…" />}</F>
                    <div><Button size="sm" icon="inbox" busy={busy === 'mail'} disabled={dis} onClick={() => void mailTest()}>{s.sendTest}</Button></div>
                  </div>
                )}</Guard>
              </div>
            </Frame>
            <Frame title={s.save}>
              <Guard>{(dis) => (
                <div className="stack">
                  <F label={s.reason} help={s.reasonHelp}>{(id) => <textarea id={id} className="textarea" rows={2} maxLength={500} value={reason} disabled={dis} onChange={(e) => setReason(e.target.value)} />}</F>
                  <div><Button variant="primary" icon="check" busy={busy === 'save'} disabled={dis || !canSave} onClick={() => void save()}>{s.save}</Button></div>
                </div>
              )}</Guard>
            </Frame>
          </div>
        )}
      </Loadable>
    </>
  );
}
