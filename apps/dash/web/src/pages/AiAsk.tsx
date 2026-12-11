// OWNER: AI agent (S6). "Hỏi AI" — posture Q&A grounded in the org's stored findings and assets.
// Answers cite finding/asset ids (validated server-side) and list what was not assessed.
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button, F, Forbidden, Frame, Notice, PageHead, Pill, SevChip, Skeleton } from '../components/ui';
import { useOrgHref } from '../components/Shell';
import { api } from '../lib/api';
import { useOrg } from '../lib/session';
import type { Severity } from '../lib/types';
import { AI_USE, useAiT } from './aiStrings';
import { AiUnavailable, GatewayNotice, useAiStatus } from './AiComponents';

interface AskResult {
  answer: { answer: string; cited: string[]; not_assessed: string[]; confidence: 'LOW' | 'MEDIUM' | 'HIGH' };
  cited: string[]; model: string; created_at: string;
  refs: { findings: { id: string; title: string; severity: Severity; status: string; asset_id: string }[]; assets: { id: string; name: string; type: string }[] };
}
interface Turn { q: string; r: AskResult }

export function AiAskPage() {
  const { at, lang, aiError, fmtDateTime, tx } = useAiT();
  const org = useOrg();
  const href = useOrgHref();
  const status = useAiStatus();
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  if (!org.can('finding.read')) return <Forbidden />;
  const canAsk = org.can(AI_USE) && !org.readOnly && !!status.data?.enabled && !!status.data?.configured;
  const ask = async (e?: FormEvent, text = q) => {
    e?.preventDefault();
    const question = text.trim();
    if (question.length < 3) return;
    setBusy(true); setErr(null);
    try {
      const r = await api<AskResult>(`/orgs/${org.orgId}/ai/ask`, { method: 'POST', body: { question, locale: lang } });
      setTurns((t) => [{ q: question, r }, ...t].slice(0, 10));
      setQ('');
    } catch (ex) { setErr(aiError(ex)); } finally { setBusy(false); }
  };
  const tone = (c: string) => (c === 'HIGH' ? 'ok' : c === 'MEDIUM' ? 'wait' : 'neutral') as 'ok' | 'wait' | 'neutral';
  return (
    <>
      <PageHead title={at('ask.title')} lede={at('ask.lede')} />
      <div className="stack-lg">
        {!org.can(AI_USE) ? <Notice icon="lock">{at('ask.noPerm')}</Notice> : <AiUnavailable status={status.data} />}
        <GatewayNotice status={status.data} />
        <Notice icon="info">{at('ask.caveat')}</Notice>
        <Frame>
          <form className="stack" onSubmit={ask}>
            <F label={at('ask.label')}>{(id) => (
              <textarea id={id} className="textarea" rows={3} maxLength={1000} placeholder={at('ask.placeholder')} value={q}
                disabled={!canAsk} onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void ask(); }} />
            )}</F>
            <div className="btn-row">
              <Button type="submit" variant="primary" icon="search" busy={busy} disabled={!canAsk || q.trim().length < 3}>{at('ask.submit')}</Button>
            </div>
            {canAsk ? (
              <div className="stack-sm">
                <span className="faint small">{at('ask.examples')}</span>
                <div className="chips">
                  {(['ask.ex1', 'ask.ex2', 'ask.ex3'] as const).map((k) => (
                    <button key={k} type="button" className="tag" disabled={busy} onClick={() => { setQ(at(k)); void ask(undefined, at(k)); }}>{at(k)}</button>
                  ))}
                </div>
              </div>
            ) : null}
          </form>
        </Frame>
        {err ? <Notice tone="bad" icon="alert">{err}</Notice> : null}
        {busy ? <Skeleton rows={4} /> : null}
        {turns.length ? <h2 className="small faint">{at('ask.history')}</h2> : null}
        {turns.map((t, i) => (
          <Frame key={t.r.created_at + i} title={t.q}>
            <div className="stack">
              <p className="prose" style={{ whiteSpace: 'pre-wrap' }}>{t.r.answer.answer}</p>
              <div className="chips"><Pill tone={tone(t.r.answer.confidence)}>{at('conf', { level: at(`conf.${t.r.answer.confidence}`) })}</Pill></div>
              {t.r.answer.not_assessed.length ? (
                <div><h3 className="small">{at('ask.notAssessed')}</h3><ul className="prose list">{t.r.answer.not_assessed.map((x, j) => <li key={j}>{x}</li>)}</ul></div>
              ) : null}
              {t.r.refs.findings.length ? (
                <div>
                  <h3 className="small">{at('ask.refsFindings')}</h3>
                  <ul className="stack-sm">
                    {t.r.refs.findings.map((f) => (
                      <li key={f.id} className="small"><SevChip sev={f.severity} /> <Link to={href('findings', { finding: f.id })}>{f.title}</Link> <span className="faint">· {tx('status', f.status)}</span></li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {t.r.refs.assets.length ? (
                <div>
                  <h3 className="small">{at('ask.refsAssets')}</h3>
                  <div className="chips">{t.r.refs.assets.map((a) => <Link key={a.id} className="tag" to={href(`assets/${a.id}`)}>{a.name}</Link>)}</div>
                </div>
              ) : null}
              <p className="faint small">{t.r.model} · {fmtDateTime(t.r.created_at)} · {at('disclaimer')}</p>
            </div>
          </Frame>
        ))}
      </div>
    </>
  );
}
