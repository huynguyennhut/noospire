// OWNER: AI agent (S6). Admin org detail: AI usage per org (read-only metrics) + platform AI switch.
// Never shows the BYO key, its hint, prompts or answers (the API does not return them).
import { useState } from 'react';
import { Frame, Loadable, Notice, Pill, Switch, useToast } from '../components/ui';
import { UsageBar } from '../components/admin';
import { useI18n } from '../i18n';
import { api, useQuery } from '../lib/api';
import { useSession } from '../lib/session';

interface AiOrgUsage {
  model: string; configured: boolean; key_source: 'ORG' | 'PLATFORM' | null; provider: 'anthropic' | 'gateway' | null;
  platform_provider: 'anthropic' | 'gateway'; gateway_invalid: boolean;
  enabled: boolean; org_enabled: boolean; platform_disabled: boolean; limit: number;
  current: { month: string; used: number; limit: number; calls: number; by_feature: Record<string, { calls: number; tokens: number }> };
  months: { month: string; calls: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }[];
  outcomes: { outcome: string; key_source: string; provider: string; n: number }[];
}

const S = {
  vi: {
    title: 'AI (Claude)', sub: 'Chỉ số sử dụng, không có nội dung câu hỏi/câu trả lời hay khoá.',
    configured: 'Đã cấu hình', notConfigured: 'Chưa cấu hình', key: 'Khoá', ORG: 'Khoá riêng của doanh nghiệp', PLATFORM: 'Khoá nền tảng',
    provider: 'Nơi xử lý', anthropic: 'Anthropic (trực tiếp)', gateway: 'Cổng trung gian bên thứ ba',
    gatewayInvalid: 'ANTHROPIC_BASE_URL không hợp lệ (chỉ chấp nhận https) — khoá nền tảng đang bị coi là chưa cấu hình.',
    month: 'Token tháng {m}', calls: '{n} lượt gọi', history: 'Theo tháng', outcomes: 'Kết quả tháng này',
    in: 'vào', out: 'ra', cache: 'đệm',
    switch: 'Cho phép AI cho doanh nghiệp này (công tắc nền tảng)', orgOff: 'Doanh nghiệp đã tự tắt AI.', saved: 'Đã cập nhật công tắc AI',
    limitHint: 'Sửa hạn mức token ở mục Gói & hạn mức.',
    EXPLAIN: 'Giải thích', RUN_SUMMARY: 'Tóm tắt lần chạy', ASK: 'Hỏi AI',
  },
  en: {
    title: 'AI (Claude)', sub: 'Usage metrics only — no prompts, answers or keys.',
    configured: 'Configured', notConfigured: 'Not configured', key: 'Key', ORG: 'Organization BYO key', PLATFORM: 'Platform key',
    provider: 'Processed by', anthropic: 'Anthropic (direct)', gateway: 'Third-party gateway',
    gatewayInvalid: 'ANTHROPIC_BASE_URL is invalid (https only) — the platform key is treated as not configured.',
    month: 'Tokens in {m}', calls: '{n} calls', history: 'By month', outcomes: 'Outcomes this month',
    in: 'in', out: 'out', cache: 'cache',
    switch: 'Allow AI for this organization (platform switch)', orgOff: 'The organization turned AI off itself.', saved: 'AI switch updated',
    limitHint: 'Edit the token budget under Plan & limits.',
    EXPLAIN: 'Explain', RUN_SUMMARY: 'Run summary', ASK: 'Ask AI',
  },
};

export function AiUsagePanel({ orgId }: { orgId: string }) {
  const { lang, fmtNumber } = useI18n();
  const { canMutate } = useSession();
  const toast = useToast();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  const q = useQuery<AiOrgUsage>(`/admin/ai/orgs/${encodeURIComponent(orgId)}/usage`);
  const [busy, setBusy] = useState(false);
  const toggle = async (v: boolean) => {
    setBusy(true);
    try { await api(`/admin/ai/orgs/${encodeURIComponent(orgId)}`, { method: 'PATCH', body: { ai_enabled: v } }); toast(s.saved); q.reload(); }
    catch (e) { toast(e instanceof Error ? e.message : String(e), 'bad'); } finally { setBusy(false); }
  };
  return (
    <Frame title={s.title} sub={s.sub}>
      <Loadable q={q} rows={4}>
        {(d) => (
          <div className="stack">
            {d.gateway_invalid ? <Notice tone="warn" icon="alert">{s.gatewayInvalid}</Notice> : null}
            <div className="chips">
              <Pill tone={d.configured ? 'ok' : 'neutral'}>{d.configured ? s.configured : s.notConfigured}</Pill>
              {d.key_source ? <Pill>{s.key}: {s[d.key_source]}</Pill> : null}
              {d.provider ? <Pill tone={d.provider === 'gateway' ? 'wait' : 'neutral'}>{s.provider}: {s[d.provider]}</Pill> : null}
              <Pill>{d.model}</Pill>
            </div>
            <Switch checked={!d.platform_disabled} disabled={!canMutate || busy} label={s.switch} onChange={toggle} />
            {!d.org_enabled ? <p className="faint small">{s.orgOff}</p> : null}
            <div className="usage-grid">
              <UsageBar label={s.month.replace('{m}', d.current.month)} used={d.current.used} limit={d.limit} />
              {(['EXPLAIN', 'RUN_SUMMARY', 'ASK'] as const).map((k) => (
                <UsageBar key={k} label={`${s[k]} · ${s.calls.replace('{n}', fmtNumber(d.current.by_feature[k]?.calls ?? 0))}`} used={d.current.by_feature[k]?.tokens ?? 0} limit={d.limit} />
              ))}
            </div>
            <p className="faint small">{s.limitHint}</p>
            {d.months.length ? (
              <div className="table-wrap">
                <table className="table">
                  <caption className="faint small" style={{ textAlign: 'left' }}>{s.history}</caption>
                  <tbody>
                    {d.months.map((m) => (
                      <tr key={m.month}>
                        <td className="mono">{m.month}</td>
                        <td className="num">{s.calls.replace('{n}', fmtNumber(m.calls))}</td>
                        <td className="num">{fmtNumber(m.input_tokens)} {s.in} · {fmtNumber(m.output_tokens)} {s.out} · {fmtNumber(m.cache_read_tokens + m.cache_write_tokens)} {s.cache}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {d.outcomes.length ? (
              <p className="faint small">{s.outcomes}: {d.outcomes.map((o) => `${o.outcome} (${o.provider}/${o.key_source}) × ${fmtNumber(o.n)}`).join(' · ')}</p>
            ) : null}
          </div>
        )}
      </Loadable>
    </Frame>
  );
}
