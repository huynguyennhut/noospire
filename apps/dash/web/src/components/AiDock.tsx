// 0017 — Floating AI assistant (bottom-right on every org page). Same backend as "Hỏi AI" (POST /ai/ask, grounded
// in the org's stored findings/assets, citations validated server-side) plus "explain this finding" when the page
// shows one. Conversation lives in memory for this tab only; nothing is stored client-side.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Icon } from './icons';
import { SevChip } from './ui';
import { useOrgHref } from './Shell';
import { api } from '../lib/api';
import { useOrg } from '../lib/session';
import type { Severity } from '../lib/types';
import { AI_USE, useAiT } from '../pages/aiStrings';
import { useAiStatus } from '../pages/AiComponents';

interface AskResult {
  answer: { answer: string; cited: string[]; not_assessed: string[]; confidence: 'LOW' | 'MEDIUM' | 'HIGH' };
  model: string; created_at: string;
  refs: { findings: { id: string; title: string; severity: Severity; status: string }[]; assets: { id: string; name: string }[] };
}
interface ExplainResult { explanation: { answer: { risk_summary: string; technical_detail: string; remediation_steps: string[]; verification_steps: string[]; limitations: string } } }
type Msg = { role: 'user'; text: string } | { role: 'ai'; text: string; refs?: AskResult['refs']; notAssessed?: string[]; meta?: string } | { role: 'err'; text: string };

const T = {
  vi: {
    open: 'Trợ lý AI NoosPire', title: 'Trợ lý AI', sub: 'Trả lời dựa trên dữ liệu đã quét của doanh nghiệp',
    hello: 'Xin chào! Tôi có thể tóm tắt rủi ro, gợi ý việc cần ưu tiên hoặc giải thích một lỗ hổng. Câu trả lời chỉ dựa trên dữ liệu NoosPire đã lưu.',
    placeholder: 'Hỏi về tình trạng bảo mật…', send: 'Gửi', thinking: 'NoosPire đang chuẩn bị câu trả lời…',
    explainThis: 'Giải thích lỗ hổng đang xem', clear: 'Xoá hội thoại', notAssessed: 'Chưa đánh giá', full: 'Mở trang Hỏi AI',
    off: 'AI chưa sẵn sàng cho doanh nghiệp này (chưa cấu hình khoá hoặc đã tắt).', noPerm: 'Vai trò của bạn không dùng được AI.',
    fix: 'Cách khắc phục:', verify: 'Cách kiểm tra lại:',
    s1: 'Tóm tắt rủi ro hiện tại', s2: 'Việc cần ưu tiên tuần này?', s3: 'Tài sản nào rủi ro nhất?',
  },
  en: {
    open: 'NoosPire AI assistant', title: 'AI assistant', sub: "Answers from your organization's scan data",
    hello: 'Hi! I can summarize risk, suggest priorities or explain a finding. Answers use only data NoosPire has stored.',
    placeholder: 'Ask about your security posture…', send: 'Send', thinking: 'NoosPire is preparing an answer…',
    explainThis: 'Explain the finding on screen', clear: 'Clear conversation', notAssessed: 'Not assessed', full: 'Open Ask AI page',
    off: 'AI is not available for this organization (no key configured or turned off).', noPerm: 'Your role cannot use AI.',
    fix: 'How to fix:', verify: 'How to verify:',
    s1: 'Summarize our current risk', s2: 'What should we fix first this week?', s3: 'Which asset is most at risk?',
  },
} as const;

export function AiDock() {
  const org = useOrg();
  const href = useOrgHref();
  const { lang, aiError } = useAiT();
  const t = T[lang === 'en' ? 'en' : 'vi'];
  const status = useAiStatus();
  const loc = useLocation();
  const [sp] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs, busy, open]);
  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, []);
  if (!org.can('finding.read')) return null;
  const allowed = org.can(AI_USE) && !org.readOnly;
  const ready = allowed && !!status.data?.enabled && !!status.data?.configured;
  const findingId = sp.get('finding') ?? (/\/findings\/(fnd_[a-z0-9]+)/.exec(loc.pathname)?.[1] ?? null);

  const ask = async (text: string) => {
    const question = text.trim();
    if (question.length < 3 || busy) return;
    setMsgs((m) => [...m, { role: 'user', text: question }]); setQ(''); setBusy(true);
    try {
      const r = await api<AskResult>(`/orgs/${org.orgId}/ai/ask`, { method: 'POST', body: { question, locale: lang } });
      setMsgs((m) => [...m, { role: 'ai', text: r.answer.answer, refs: r.refs, notAssessed: r.answer.not_assessed, meta: r.model }]);
    } catch (ex) { setMsgs((m) => [...m, { role: 'err', text: aiError(ex) }]); } finally { setBusy(false); }
  };
  const explain = async () => {
    if (!findingId || busy) return;
    setMsgs((m) => [...m, { role: 'user', text: t.explainThis }]); setBusy(true);
    try {
      const r = await api<ExplainResult>(`/orgs/${org.orgId}/ai/findings/${findingId}/explain`, { method: 'POST', body: { locale: lang } });
      const a = r.explanation.answer;
      const steps = (xs: string[]) => xs.map((x, i) => `${i + 1}. ${x}`).join('\n');
      const text = [a.risk_summary, a.technical_detail, a.remediation_steps.length ? `${t.fix}\n${steps(a.remediation_steps)}` : '',
        a.verification_steps.length ? `${t.verify}\n${steps(a.verification_steps)}` : '', a.limitations].filter((x) => x && x.trim()).join('\n\n');
      setMsgs((m) => [...m, { role: 'ai', text }]);
    } catch (ex) { setMsgs((m) => [...m, { role: 'err', text: aiError(ex) }]); } finally { setBusy(false); }
  };
  const submit = (e: FormEvent) => { e.preventDefault(); void ask(q); };

  return (
    <div className="ai-dock">
      {open ? (
        <section className="ai-dock-panel" role="dialog" aria-label={t.title}>
          <header className="ai-dock-head">
            <span className="ai-dock-badge"><Icon name="sparkle" size={16} /></span>
            <div className="ai-dock-titles"><strong>{t.title}</strong><span className="faint small">{t.sub}</span></div>
            {msgs.length ? <button type="button" className="ai-dock-icon" title={t.clear} aria-label={t.clear} onClick={() => setMsgs([])}><Icon name="refresh" /></button> : null}
            <button type="button" className="ai-dock-icon" aria-label="Close" onClick={() => setOpen(false)}><Icon name="x" /></button>
          </header>
          <div className="ai-dock-body" aria-live="polite">
            <div className="ai-msg ai-msg-ai">{t.hello}</div>
            {!allowed ? <div className="ai-msg ai-msg-err">{t.noPerm}</div> : status.data && !ready ? <div className="ai-msg ai-msg-err">{t.off}</div> : null}
            {msgs.map((m, i) => (
              <div key={i} className={`ai-msg ai-msg-${m.role}`}>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
                {m.role === 'ai' && m.notAssessed?.length ? <div className="small faint" style={{ marginTop: 6 }}>{t.notAssessed}: {m.notAssessed.join('; ')}</div> : null}
                {m.role === 'ai' && m.refs?.findings.length ? (
                  <ul className="ai-refs">{m.refs.findings.slice(0, 6).map((f) => (
                    <li key={f.id}><SevChip sev={f.severity} /> <Link to={href('findings', { finding: f.id })} onClick={() => setOpen(false)}>{f.title}</Link></li>
                  ))}</ul>
                ) : null}
                {m.role === 'ai' && m.refs?.assets.length ? (
                  <div className="chips" style={{ marginTop: 6 }}>{m.refs.assets.slice(0, 6).map((a) => <Link key={a.id} className="tag" to={href(`assets/${a.id}`)} onClick={() => setOpen(false)}>{a.name}</Link>)}</div>
                ) : null}
              </div>
            ))}
            {busy ? <div className="ai-msg ai-msg-ai ai-typing"><span /><span /><span /> <span className="small faint">{t.thinking}</span></div> : null}
            <div ref={end} />
          </div>
          {ready ? (
            <div className="ai-dock-chips">
              {findingId ? <button type="button" className="tag" disabled={busy} onClick={() => void explain()}>✨ {t.explainThis}</button> : null}
              {!msgs.length ? [t.s1, t.s2, t.s3].map((s) => <button key={s} type="button" className="tag" disabled={busy} onClick={() => void ask(s)}>{s}</button>) : null}
            </div>
          ) : null}
          <form className="ai-dock-form" onSubmit={submit}>
            <textarea ref={input} rows={2} maxLength={1000} className="textarea" placeholder={t.placeholder} value={q} disabled={!ready}
              onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void ask(q); } }} />
            <button type="submit" className="btn btn-primary ai-dock-send" disabled={!ready || busy || q.trim().length < 3} aria-label={t.send}><Icon name="send" /></button>
          </form>
          <div className="ai-dock-foot"><Link to={href('ai')} onClick={() => setOpen(false)} className="small">{t.full} →</Link></div>
        </section>
      ) : null}
      <button type="button" className={`ai-dock-fab${open ? ' is-open' : ''}`} aria-label={t.open} title={t.open} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name={open ? 'x' : 'sparkle'} size={22} />
      </button>
    </div>
  );
}
