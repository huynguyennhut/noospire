// Ownership, scope and API endpoint UI (assets agent, round 3): asset-detail panels, the shared
// verification challenge card (also used by the onboarding wizard) and the scope review page.
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, qs, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n, type TKey } from '../i18n';
import type { Action, Page } from '../lib/types';
import {
  Button, ConfirmButton, CopyButton, Drawer, Empty, F, FormError, Frame, Loadable, Notice, PageHead, Pager, Pill,
  useDocTitle, useToast, type Tone,
} from '../components/ui';
import { useOrgHref } from '../components/Shell';
import './ownership.css';

export const ALL_ASSET_TYPES = ['WEB', 'API', 'DOMAIN', 'SUBDOMAIN', 'IP_ADDRESS', 'CERTIFICATE', 'MOBILE_APP', 'REPOSITORY', 'CONTAINER', 'SERVER'] as const;
export const HOSTFUL = new Set(['DOMAIN', 'SUBDOMAIN', 'WEB', 'API']);
export type Method = 'DNS_TXT' | 'HTTP_FILE' | 'HTML_META';
export const METHODS: Method[] = ['DNS_TXT', 'HTTP_FILE', 'HTML_META'];

/** Platform actions not yet in the shared web Action union (round 3). */
export function useCan() {
  const org = useOrg();
  return (a: string) => org.can(a as Action);
}

export interface Verification {
  id: string; asset_id: string; hostname: string; method: Method; token: string; status: string; attempts: number;
  last_checked_at: string | null; last_error: string | null; verified_at: string | null; recheck_due_at: string | null; created_at: string;
  asset: { id: string; type: string; name: string; project_id: string };
  record?: { name: string; type: 'TXT'; value: string }; url?: string; meta?: string;
  instructions: { vi: string; en: string }; covers: 'DOMAIN_AND_SUBDOMAINS' | 'EXACT_HOST';
}
export interface CheckResponse { ok: boolean; reason: string | null; detail: string | null; verification: Verification }

const V_TONE: Record<string, Tone> = { VERIFIED: 'ok', INHERITED: 'ok', PENDING: 'wait', FAILED: 'bad', UNVERIFIED: 'neutral', REVOKED: 'neutral', EXPIRED: 'bad' };
const S_TONE: Record<string, Tone> = { IN_SCOPE: 'ok', PENDING_APPROVAL: 'wait', OUT_OF_SCOPE: 'neutral' };

export function VerificationPill({ status }: { status?: string | null }) {
  const { tx } = useI18n();
  const s = status || 'UNVERIFIED';
  return <Pill tone={V_TONE[s] ?? 'neutral'}>{tx('own.st', s)}</Pill>;
}
export function ScopePill({ status }: { status?: string | null }) {
  const { tx } = useI18n();
  const s = status || 'IN_SCOPE';
  return <Pill tone={S_TONE[s] ?? 'neutral'}>{tx('scope.st', s)}</Pill>;
}

export function useFailText() {
  const { t } = useI18n();
  return (reason: string | null, detail: string | null) => {
    const k = `own.fail.${reason}` as TKey;
    const txt = t(k, { detail: detail ?? '' });
    return txt === k ? t('own.fail.unknown', { detail: detail ?? reason ?? '' }) : txt;
  };
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <F label={label}>{(id) => (
      <div className="copy-row">
        <input id={id} className="input mono" readOnly value={value} onFocus={(e) => e.currentTarget.select()} />
        <CopyButton value={value} />
      </div>
    )}</F>
  );
}

/** Instructions + "Kiểm tra" for one verification. Calls onVerified when the check succeeds. */
export function ChallengeCard({ v, onChange, onVerified }: { v: Verification; onChange: (v: Verification) => void; onVerified?: (v: Verification) => void }) {
  const { t, tx, lang, fmtRelative } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const failText = useFailText();
  const can = useCan();
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<{ reason: string | null; detail: string | null } | null>(
    v.status === 'FAILED' && v.last_error ? { reason: v.last_error, detail: null } : null);
  const [err, setErr] = useState<unknown>(null);

  const check = async () => {
    setBusy(true); setErr(null); setFail(null);
    try {
      const r = await api<CheckResponse>(`/orgs/${org.orgId}/ownership/${v.id}/check`, { method: 'POST', body: {} });
      onChange(r.verification);
      if (r.ok) { toast(t('own.verifiedToast')); onVerified?.(r.verification); }
      else setFail({ reason: r.reason, detail: r.detail });
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) setFail({ reason: 'rate', detail: null });
      else setErr(e);
    } finally { setBusy(false); }
  };

  return (
    <div className="stack own-card">
      <div className="row-between">
        <strong>{tx('own.m', v.method)}</strong>
        <span className="row-gap"><VerificationPill status={v.status} /><span className="faint small">{t(`own.covers.${v.covers}` as TKey)}</span></span>
      </div>
      <p className="muted">{lang === 'vi' ? v.instructions.vi : v.instructions.en}</p>
      {v.record ? (
        <div className="stack-sm">
          <CopyField label={t('own.recordName')} value={v.record.name} />
          <div className="faint small">{t('own.recordType')}: <span className="mono">TXT</span></div>
          <CopyField label={t('own.recordValue')} value={v.record.value} />
        </div>
      ) : null}
      {v.url ? (
        <div className="stack-sm">
          <CopyField label={t('own.fileUrl')} value={v.url} />
          <CopyField label={t('own.fileContent')} value={v.token} />
        </div>
      ) : null}
      {v.meta ? <CopyField label={t('own.metaTag')} value={v.meta} /> : null}
      {fail ? (
        <Notice tone="warn" icon="alert">
          <strong>{t('own.fail.title')}</strong>{' '}
          {fail.reason === 'rate' ? t('own.rate') : failText(fail.reason, fail.detail)}
        </Notice>
      ) : null}
      <FormError error={err} />
      {v.last_checked_at ? <p className="faint small">{t('own.lastCheck')}: {fmtRelative(v.last_checked_at)}</p> : null}
      {can('ownership.manage') && v.status !== 'REVOKED' ? (
        <div className="btn-row">
          <Button variant="primary" icon="refresh" busy={busy} onClick={check}>{busy ? t('own.checking') : v.status === 'VERIFIED' ? t('own.recheck') : t('own.check')}</Button>
        </div>
      ) : null}
    </div>
  );
}

export function MethodChoice({ methods, value, onChange }: { methods: Method[]; value: Method; onChange: (m: Method) => void }) {
  const { t, tx } = useI18n();
  return (
    <div className="method-grid" role="radiogroup" aria-label={t('own.method')}>
      {methods.map((m) => (
        <label key={m} className={'method-card' + (value === m ? ' selected' : '')}>
          <input type="radio" name="own-method" value={m} checked={value === m} onChange={() => onChange(m)} />
          <span className="stack-sm">
            <strong>{tx('own.m', m)} {m === 'DNS_TXT' ? <span className="tag">{t('onb.recommended')}</span> : null}</strong>
            <span className="muted small">{t(`own.m.${m}.help` as TKey)}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

// ---------- Asset detail: ownership panel ----------
export interface OwnershipAssetInfo {
  id: string; type: string; identifier: string; verification_status?: string; scope_status?: string; hostname?: string | null;
  ownership_via?: { id: string; asset_id: string; hostname: string; method: string; status: string; verified_at: string | null; last_checked_at: string | null; recheck_due_at: string | null; asset_name?: string } | null;
  archived_at?: string | null;
}

export function OwnershipPanel({ asset, onChanged }: { asset: OwnershipAssetInfo; onChanged: () => void }) {
  const { t, tx, fmtRelative, fmtDate, errorText } = useI18n();
  const org = useOrg();
  const href = useOrgHref();
  const toast = useToast();
  const can = useCan();
  const hostful = HOSTFUL.has(asset.type);
  const q = useQuery<{ items: Verification[] }>(hostful ? `/orgs/${org.orgId}/ownership${qs({ asset_id: asset.id })}` : null);
  const methods: Method[] = asset.type === 'DOMAIN' ? ['DNS_TXT'] : METHODS;
  const [method, setMethod] = useState<Method>('DNS_TXT');
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  if (!hostful) {
    return <Frame title={t('own.title')}><Notice icon="info">{t('own.notApplicable')}</Notice></Frame>;
  }
  const active = (q.data?.items ?? []).filter((v) => v.status !== 'REVOKED');
  const via = asset.ownership_via;

  const start = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/ownership`, { body: { asset_id: asset.id, method } });
      setStarting(false); q.reload(); onChanged();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  const revoke = async (id: string) => {
    try {
      await api(`/orgs/${org.orgId}/ownership/${id}`, { method: 'DELETE' });
      toast(t('own.revoked')); q.reload(); onChanged();
    } catch (ex) { toast(errorText(ex), 'bad'); }
  };

  return (
    <Frame title={t('own.title')} sub={t('own.sub')}
      actions={can('ownership.manage') && !asset.archived_at && !starting ? <Button size="sm" icon="shield" onClick={() => setStarting(true)}>{t('own.start')}</Button> : null}>
      <div className="stack">
        <dl className="facts">
          <dt>{t('own.status')}</dt><dd><VerificationPill status={asset.verification_status} /></dd>
          {via ? (<>
            <dt>{t('own.via')}</dt>
            <dd>
              {via.asset_id === asset.id ? tx('own.m', via.method) : <Link to={href(`assets/${via.asset_id}`)}>{via.hostname}</Link>}
              {via.asset_id !== asset.id ? <span className="faint"> · {tx('own.m', via.method)}</span> : null}
            </dd>
            <dt>{t('own.lastCheck')}</dt><dd>{fmtRelative(via.last_checked_at ?? via.verified_at)}</dd>
            {via.recheck_due_at ? (<><dt>{t('own.nextCheck')}</dt><dd>{fmtDate(via.recheck_due_at)}</dd></>) : null}
          </>) : null}
        </dl>
        {asset.verification_status === 'INHERITED' && via ? <Notice tone="ok" icon="check">{t('own.inheritedNote', { host: via.hostname })}</Notice> : null}
        {!via && !active.length && !starting ? <Notice icon="info">{t('own.none')}</Notice> : null}
        {starting ? (
          <form className="stack" onSubmit={start}>
            <MethodChoice methods={methods} value={methods.includes(method) ? method : methods[0]} onChange={setMethod} />
            <FormError error={err} />
            <div className="btn-row">
              <Button variant="ghost" onClick={() => setStarting(false)}>{t('common.cancel')}</Button>
              <Button variant="primary" type="submit" busy={busy}>{t('onb.next')}</Button>
            </div>
          </form>
        ) : null}
        <Loadable q={q} rows={3}>
          {() => (
            <div className="stack">
              {active.map((v) => (
                <div key={v.id} className="stack-sm">
                  <ChallengeCard v={v} onChange={() => { q.reload(); onChanged(); }} onVerified={() => onChanged()} />
                  {can('ownership.manage') ? (
                    <div><ConfirmButton icon="x" onConfirm={() => revoke(v.id)}>{t('own.revoke')}</ConfirmButton></div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </Loadable>
        {!asset.archived_at ? <ManualRequest assetId={asset.id} verified={asset.verification_status === 'VERIFIED'} canManage={can('ownership.manage')} /> : null}
      </div>
    </Frame>
  );
}

// ---------- 0017: manual verification request (reviewed by a NoosPire SUPERADMIN) ----------
interface ManualReq { id: string; asset_id: string; hostname: string; reference: string; note: string | null; status: string; decision_note: string | null; decided_at: string | null; created_at: string; requested_by_name: string | null }
const MR = {
  vi: {
    title: 'Xác minh thủ công', lede: 'Không đặt được bản ghi DNS hoặc tệp HTTP? Gửi yêu cầu để quản trị viên NoosPire xác minh bằng giấy tờ (hợp đồng, thư nhà đăng ký tên miền, biên bản làm việc). Yêu cầu được gửi ngay cho quản trị viên qua Telegram và email.',
    open: 'Yêu cầu xác minh thủ công', ref: 'Tài liệu tham chiếu', refHelp: 'Ví dụ: Hợp đồng số …, thư xác nhận của nhà đăng ký tên miền ngày …',
    note: 'Ghi chú cho quản trị viên', contact: 'Liên hệ (SĐT/Telegram)', send: 'Gửi yêu cầu', cancel: 'Huỷ yêu cầu', sent: 'Đã gửi yêu cầu, chờ quản trị viên duyệt',
    PENDING: 'Chờ duyệt', APPROVED: 'Đã duyệt', REJECTED: 'Bị từ chối', CANCELLED: 'Đã huỷ', decision: 'Phản hồi',
  },
  en: {
    title: 'Manual verification', lede: 'Cannot add a DNS record or HTTP file? Ask a NoosPire admin to verify with documents (contract, registrar letter, meeting record). Admins are notified right away by Telegram and email.',
    open: 'Request manual verification', ref: 'Reference document', refHelp: 'e.g. Contract no. …, registrar confirmation dated …',
    note: 'Note for the admin', contact: 'Contact (phone/Telegram)', send: 'Send request', cancel: 'Cancel request', sent: 'Request sent, waiting for admin review',
    PENDING: 'Pending', APPROVED: 'Approved', REJECTED: 'Rejected', CANCELLED: 'Cancelled', decision: 'Response',
  },
};
/** One click: ask NoosPire to verify this asset. A NoosPire admin reviews it; nothing is scanned before that. */
export const canAskVerify = (type: string, status?: string) => ['DOMAIN', 'SUBDOMAIN', 'WEB', 'API'].includes(type) && status !== 'VERIFIED' && status !== 'INHERITED';
export function AskVerifyButton({ assetId, pending, onSent }: { assetId: string; pending: boolean; onSent: () => void }) {
  const { lang, errorText } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const en = lang === 'en';
  if (pending) return <Pill tone="wait">{en ? 'Waiting for NoosPire' : 'Chờ NoosPire duyệt'}</Pill>;
  const send = async () => {
    setBusy(true);
    try { await api(`/orgs/${org.orgId}/ownership/manual-requests`, { body: { asset_id: assetId } }); toast(en ? 'Sent to the NoosPire admin' : 'Đã gửi tới admin NoosPire'); onSent(); }
    catch (ex) { toast(errorText(ex), 'bad'); } finally { setBusy(false); }
  };
  return <Button size="sm" icon="shield" busy={busy} onClick={(e) => { e.stopPropagation(); void send(); }}>{en ? 'Verify via NoosPire' : 'Nhờ NoosPire xác minh'}</Button>;
}

const MR_TONE: Record<string, Tone> = { PENDING: 'wait', APPROVED: 'ok', REJECTED: 'bad', CANCELLED: 'neutral' };

function ManualRequest({ assetId, verified, canManage }: { assetId: string; verified: boolean; canManage: boolean }) {
  const { lang, fmtDateTime, errorText } = useI18n();
  const s = MR[lang === 'en' ? 'en' : 'vi'];
  const org = useOrg();
  const toast = useToast();
  const q = useQuery<{ items: ManualReq[] }>(`/orgs/${org.orgId}/ownership/manual-requests`);
  const [open, setOpen] = useState(false);
  const [ref, setRef] = useState('');
  const [note, setNote] = useState('');
  const [contact, setContact] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const mine = (q.data?.items ?? []).filter((r) => r.asset_id === assetId).slice(0, 3);
  const pending = mine.some((r) => r.status === 'PENDING');
  if (verified && !mine.length) return null;
  const send = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/ownership/manual-requests`, { body: { asset_id: assetId, reference: ref.trim(), note: note.trim() || undefined, contact: contact.trim() || undefined } });
      toast(s.sent); setOpen(false); setRef(''); setNote(''); setContact(''); q.reload();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  const cancel = async (id: string) => {
    try { await api(`/orgs/${org.orgId}/ownership/manual-requests/${id}/cancel`, { body: {} }); q.reload(); } catch (ex) { toast(errorText(ex), 'bad'); }
  };
  return (
    <div className="stack-sm" style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
      <strong className="small">{s.title}</strong>
      {!verified ? <p className="small faint" style={{ margin: 0 }}>{s.lede}</p> : null}
      {mine.map((r) => (
        <div key={r.id} className="small">
          <Pill tone={MR_TONE[r.status] ?? 'neutral'}>{s[r.status as keyof typeof s] ?? r.status}</Pill> <span className="faint">{fmtDateTime(r.created_at)} · {r.reference}</span>
          {r.decision_note ? <div className="faint">{s.decision}: {r.decision_note}</div> : null}
          {r.status === 'PENDING' && canManage ? <div style={{ marginTop: 4 }}><ConfirmButton icon="x" onConfirm={() => cancel(r.id)}>{s.cancel}</ConfirmButton></div> : null}
        </div>
      ))}
      {canManage && !verified && !pending && !open ? <div><Button size="sm" icon="inbox" onClick={() => setOpen(true)}>{s.open}</Button></div> : null}
      {open ? (
        <form className="stack" onSubmit={send}>
          <F label={s.ref} help={s.refHelp}>{(id) => <input id={id} className="input" required minLength={3} maxLength={300} value={ref} onChange={(e) => setRef(e.target.value)} />}</F>
          <F label={s.note} optional>{(id) => <textarea id={id} className="textarea" rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />}</F>
          <F label={s.contact} optional>{(id) => <input id={id} className="input" maxLength={200} value={contact} onChange={(e) => setContact(e.target.value)} />}</F>
          <FormError error={err} />
          <div className="btn-row">
            <Button variant="ghost" onClick={() => setOpen(false)}>{lang === 'en' ? 'Cancel' : 'Huỷ'}</Button>
            <Button variant="primary" type="submit" busy={busy} disabled={ref.trim().length < 3}>{s.send}</Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

// ---------- Asset detail: API endpoints ----------
interface Endpoint { id: string; method: string; path: string; operation_id: string | null; summary: string | null; auth_schemes: string[]; deprecated: boolean }

export function EndpointsPanel({ assetId }: { assetId: string }) {
  const { t } = useI18n();
  const org = useOrg();
  const [page, setPage] = useState(1);
  const q = useQuery<Page<Endpoint>>(`/orgs/${org.orgId}/assets/${assetId}/endpoints${qs({ page, size: 50 })}`);
  const [open, setOpen] = useState(false);
  return (
    <Frame title={t('ep.title')} sub={t('ep.sub')} flush
      actions={org.can('asset.write') ? <Button size="sm" icon="upload" onClick={() => setOpen(true)}>{t('ep.import')}</Button> : null}>
      <Loadable q={q} rows={4}>
        {(d) => d.items.length === 0 ? <Empty icon="inbox" title={t('ep.empty')} /> : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead><tr>
                  <th scope="col">{t('ep.col.method')}</th><th scope="col">{t('ep.col.path')}</th>
                  <th scope="col" className="hide-sm">{t('ep.col.summary')}</th><th scope="col">{t('ep.col.auth')}</th>
                </tr></thead>
                <tbody>
                  {d.items.map((e) => (
                    <tr key={e.id}>
                      <td><span className="tag mono">{e.method}</span></td>
                      <td className="mono">{e.path}{e.deprecated ? <span className="faint small"> ({t('ep.deprecated')})</span> : null}</td>
                      <td className="hide-sm ellipsis">{e.summary ?? e.operation_id ?? '—'}</td>
                      <td className="small">{e.auth_schemes.length ? e.auth_schemes.join(', ') : <span className="faint">{t('ep.noAuth')}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={d.page} size={d.size} total={d.total} onPage={setPage} />
          </>
        )}
      </Loadable>
      <OpenApiDrawer open={open} assetId={assetId} onClose={() => setOpen(false)} onDone={q.reload} />
    </Frame>
  );
}

function OpenApiDrawer({ open, assetId, onClose, onDone }: { open: boolean; assetId: string; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const org = useOrg();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [res, setRes] = useState<{ created: number; updated: number; unchanged: number } | null>(null);
  useEffect(() => { if (open) { setRes(null); setErr(null); } }, [open]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null); setRes(null);
    const json = text.trimStart().startsWith('{');
    try {
      const r = await api<{ created: number; updated: number; unchanged: number }>(`/orgs/${org.orgId}/assets/${assetId}/openapi`,
        { raw: text, contentType: json ? 'application/json' : 'application/yaml' });
      setRes(r); onDone();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };
  return (
    <Drawer open={open} onClose={onClose} title={t('ep.import')} wide
      footer={<><Button variant="ghost" onClick={onClose}>{t('common.close')}</Button><Button variant="primary" type="submit" form="oa-form" busy={busy} disabled={!text.trim()} icon="upload">{t('ep.submit')}</Button></>}>
      <form id="oa-form" className="stack" onSubmit={submit}>
        <p className="muted">{t('ep.sub')}</p>
        <F label={t('ep.file')}>{(id) => (
          <input id={id} type="file" accept=".json,.yaml,.yml,application/json,application/yaml" className="input-file" onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            if (file.size > 2 * 1024 * 1024) { setErr(new ApiError(413, 'too_large', 'too large')); return; }
            setText(await file.text());
          }} />
        )}</F>
        <F label={t('ep.paste')}>{(id) => <textarea id={id} className="textarea mono" rows={10} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />}</F>
        <FormError error={err} />
        {err instanceof ApiError && err.message && err.status !== 413 ? <p className="faint small">{err.message}</p> : null}
        {res ? <Notice tone="ok" icon="check">{t('ep.result', { created: res.created, updated: res.updated, unchanged: res.unchanged })}</Notice> : null}
      </form>
    </Drawer>
  );
}

// ---------- Scope review ----------
export interface PendingAsset {
  id: string; name: string; type: string; identifier: string; exposure: string; verification_status: string; scope_status: string;
  parent_asset_id: string | null; parent_identifier: string | null; discovered_by: string | null; discovered_at: string | null;
}

/** Checkbox list of PENDING_APPROVAL assets with approve/reject. `parentId` narrows to one domain. */
export function ScopeList({ parentId, onDecided }: { parentId?: string; onDecided?: (n: number) => void }) {
  const { t, tx, fmtRelative } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const can = useCan();
  const href = useOrgHref();
  const [page, setPage] = useState(1);
  const q = useQuery<Page<PendingAsset>>(`/orgs/${org.orgId}/scope/pending${qs({ parent_asset_id: parentId, project_id: org.projectId, page, size: 100 })}`);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<'' | 'IN_SCOPE' | 'OUT_OF_SCOPE'>('');
  const [err, setErr] = useState<unknown>(null);
  const items = q.data?.items ?? [];
  const allOn = items.length > 0 && items.every((x) => sel.has(x.id));
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const decide = async (decision: 'IN_SCOPE' | 'OUT_OF_SCOPE') => {
    setBusy(decision); setErr(null);
    try {
      const r = await api<{ updated: number }>(`/orgs/${org.orgId}/scope/decide`, { body: { asset_ids: [...sel], decision } });
      toast(t('scope.done', { n: r.updated }));
      setSel(new Set()); q.reload(); onDecided?.(r.updated);
    } catch (ex) { setErr(ex); } finally { setBusy(''); }
  };

  return (
    <div className="stack">
      <Notice icon="info">{t('scope.explain')}</Notice>
      <Loadable q={q} rows={5}>
        {(d) => d.items.length === 0 ? <Empty icon="check" title={t('scope.empty')} /> : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead><tr>
                  <th scope="col" className="cb-col">
                    <label className="check"><input type="checkbox" checked={allOn} disabled={!can('scope.approve')}
                      onChange={() => setSel(allOn ? new Set() : new Set(items.map((x) => x.id)))} /><span className="sr-only">{t('scope.selectAll')}</span></label>
                  </th>
                  <th scope="col">{t('scope.col.name')}</th>
                  {parentId ? null : <th scope="col" className="hide-sm">{t('scope.col.parent')}</th>}
                  <th scope="col">{t('scope.col.exposure')}</th>
                  <th scope="col" className="hide-sm">{t('scope.col.found')}</th>
                </tr></thead>
                <tbody>
                  {d.items.map((x) => (
                    <tr key={x.id} className="clickable" onClick={() => can('scope.approve') && toggle(x.id)}>
                      <td className="cb-col">
                        <label className="check" onClick={(e) => e.stopPropagation()}>
                          <input type="checkbox" checked={sel.has(x.id)} disabled={!can('scope.approve')} onChange={() => toggle(x.id)} aria-label={x.identifier} />
                        </label>
                      </td>
                      <td className="mono scope-name"><Link to={href(`assets/${x.id}`)} onClick={(e) => e.stopPropagation()}>{x.identifier}</Link></td>
                      {parentId ? null : <td className="hide-sm mono faint">{x.parent_identifier ?? '—'}</td>}
                      <td>{tx('exp', x.exposure)}</td>
                      <td className="hide-sm faint small">{fmtRelative(x.discovered_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={d.page} size={d.size} total={d.total} onPage={setPage} />
          </>
        )}
      </Loadable>
      <FormError error={err} />
      {can('scope.approve') && items.length ? (
        <div className="btn-row scope-bar">
          <Button variant="primary" icon="check" disabled={!sel.size} busy={busy === 'IN_SCOPE'} onClick={() => decide('IN_SCOPE')}>{t('scope.approve', { n: sel.size })}</Button>
          <Button icon="x" disabled={!sel.size} busy={busy === 'OUT_OF_SCOPE'} onClick={() => decide('OUT_OF_SCOPE')}>{t('scope.reject', { n: sel.size })}</Button>
        </div>
      ) : null}
    </div>
  );
}

/** Approve or exclude one asset from its own page; a decision already made can be changed. */
export function ScopeDecision({ asset, deadDns, onDecided }: { asset: OwnershipAssetInfo; deadDns?: boolean; onDecided: () => void }) {
  const { t, lang, errorText } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const can = useCan();
  const [busy, setBusy] = useState('');
  const vi = lang !== 'en';
  const s = asset.scope_status || 'IN_SCOPE';
  if (asset.archived_at || !can('scope.approve')) return null;
  const decide = async (decision: 'IN_SCOPE' | 'OUT_OF_SCOPE') => {
    setBusy(decision);
    try {
      await api(`/orgs/${org.orgId}/scope/decide`, { body: { asset_ids: [asset.id], decision } });
      toast(t('scope.done', { n: 1 })); onDecided();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(''); }
  };
  const approve = vi ? 'Duyệt vào phạm vi' : 'Approve into scope';
  const reject = vi ? 'Loại khỏi phạm vi' : 'Exclude from scope';
  return (
    <Frame title={t('scope.title')} actions={<ScopePill status={s} />}>
      <div className="stack">
        {s === 'IN_SCOPE' ? <p className="small muted" style={{ margin: 0 }}>{vi ? 'NoosPire được phép kiểm tra tài sản này.' : 'NoosPire may test this asset.'}</p>
          : <p className="small muted" style={{ margin: 0 }}>{t('scope.explain')}</p>}
        {deadDns && s !== 'IN_SCOPE' ? <Notice icon="info">{vi
          ? 'Lúc tìm thấy, tên miền này chưa trỏ tới máy chủ nào. Vẫn duyệt được, nhưng chưa có gì để quét cho tới khi nó hoạt động.'
          : 'When found, this name did not point to any server. You can approve it, but there is nothing to scan until it does.'}</Notice> : null}
        <div className="btn-row">
          {s === 'PENDING_APPROVAL' ? (
            <>
              <Button variant="primary" icon="check" disabled={!!busy} busy={busy === 'IN_SCOPE'} onClick={() => decide('IN_SCOPE')}>{approve}</Button>
              <Button icon="x" disabled={!!busy} busy={busy === 'OUT_OF_SCOPE'} onClick={() => decide('OUT_OF_SCOPE')}>{reject}</Button>
            </>
          ) : s === 'OUT_OF_SCOPE' ? <ConfirmButton icon="check" busy={!!busy} onConfirm={() => decide('IN_SCOPE')}>{approve}</ConfirmButton>
            : <ConfirmButton icon="x" busy={!!busy} onConfirm={() => decide('OUT_OF_SCOPE')}>{reject}</ConfirmButton>}
        </div>
      </div>
    </Frame>
  );
}

export function ScopeReviewPage() {
  useDocTitle('scope.title');
  const { t } = useI18n();
  const href = useOrgHref();
  return (
    <>
      <p className="crumb"><Link to={href('assets')}>← {t('as.title')}</Link></p>
      <PageHead title={t('scope.title')} lede={t('scope.lede')} />
      <Frame><ScopeList /></Frame>
    </>
  );
}
