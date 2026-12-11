// OWNER: orchestrator. Admin pages: engine registry (manifest viewer + versions, enable/disable),
// runners (create with token shown once, disable/enable), scan jobs (filter, retry DEAD/FAILED, cancel).
// Privileged mutations hit step-up on the server; lib/api.ts prompts for it.
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Button, Empty, F, Frame, Loadable, Notice, PageHead, Pager, Pill, useToast, type Tone } from '../components/ui';
import { useI18n } from '../i18n';
import { api, qs, useQuery } from '../lib/api';

const vi = {
  'eng.title': 'Công cụ đánh giá', 'eng.lede': 'Sổ đăng ký engine: Worker (L0) và runner tự host. Tắt một engine sẽ dừng xếp việc mới cho nó.',
  'eng.id': 'Engine', 'eng.tier': 'Cấp', 'eng.exec': 'Nơi chạy', 'eng.health': 'Tình trạng', 'eng.version': 'Phiên bản', 'eng.jobs7d': 'Job 7 ngày',
  'eng.enabled': 'Đang bật', 'eng.disabled': 'Đang tắt', 'eng.enable': 'Bật', 'eng.disable': 'Tắt', 'eng.reason': 'Lý do (bắt buộc, ≥ 5 ký tự)',
  'eng.manifest': 'Manifest', 'eng.versions': 'Các phiên bản đã đăng ký', 'eng.registered': 'Đăng ký lúc', 'eng.back': 'Công cụ đánh giá', 'eng.done': 'Đã cập nhật engine',
  'run.title': 'Runner', 'run.lede': 'Máy chạy tự host kéo job qua HTTPS bằng token nrn_…. Token chỉ hiện một lần.',
  'run.name': 'Tên runner', 'run.create': 'Tạo runner', 'run.token': 'Token runner (chỉ hiện một lần)',
  'run.tokenWarn': 'Sao chép ngay và lưu vào biến môi trường NOOSPIRE_RUNNER_TOKEN của runner. Bạn sẽ không xem lại được.', 'run.tokenDone': 'Tôi đã lưu token',
  'run.engines': 'Engine quảng bá', 'run.heartbeat': 'Heartbeat', 'run.online': 'Trực tuyến', 'run.offline': 'Ngoại tuyến', 'run.disabledSt': 'Đã vô hiệu',
  'run.leased': 'Đang giữ', 'run.disable': 'Vô hiệu', 'run.enable': 'Kích hoạt', 'run.empty': 'Chưa có runner', 'run.copy': 'Sao chép',
  'job.title': 'Job quét', 'job.lede': 'Mọi job của mọi doanh nghiệp (chỉ siêu dữ liệu, không có phát hiện hay bằng chứng).',
  'job.created': 'Tạo lúc', 'job.org': 'Doanh nghiệp', 'job.engine': 'Engine', 'job.status': 'Trạng thái', 'job.attempts': 'Lượt', 'job.target': 'Mục tiêu',
  'job.by': 'Đang giữ bởi', 'job.error': 'Lỗi', 'job.retry': 'Chạy lại', 'job.cancel': 'Huỷ', 'job.empty': 'Không có job', 'job.all': 'Tất cả',
  'job.reasonPrompt': 'Lý do (≥ 5 ký tự):', 'job.done': 'Đã cập nhật job',
};
type K = keyof typeof vi;
const en: Record<K, string> = {
  'eng.title': 'Engines', 'eng.lede': 'Engine registry: Worker (L0) and self-hosted runner engines. Disabling an engine stops new jobs for it.',
  'eng.id': 'Engine', 'eng.tier': 'Tier', 'eng.exec': 'Runs on', 'eng.health': 'Health', 'eng.version': 'Version', 'eng.jobs7d': 'Jobs (7 days)',
  'eng.enabled': 'Enabled', 'eng.disabled': 'Disabled', 'eng.enable': 'Enable', 'eng.disable': 'Disable', 'eng.reason': 'Reason (required, ≥ 5 chars)',
  'eng.manifest': 'Manifest', 'eng.versions': 'Registered versions', 'eng.registered': 'Registered', 'eng.back': 'Engines', 'eng.done': 'Engine updated',
  'run.title': 'Runners', 'run.lede': 'Self-hosted runners pull jobs over HTTPS with an nrn_… token. The token is shown once.',
  'run.name': 'Runner name', 'run.create': 'Create runner', 'run.token': 'Runner token (shown once)',
  'run.tokenWarn': 'Copy it now into the runner\'s NOOSPIRE_RUNNER_TOKEN environment variable. You cannot view it again.', 'run.tokenDone': 'I have saved the token',
  'run.engines': 'Advertised engines', 'run.heartbeat': 'Heartbeat', 'run.online': 'Online', 'run.offline': 'Offline', 'run.disabledSt': 'Disabled',
  'run.leased': 'Leased', 'run.disable': 'Disable', 'run.enable': 'Enable', 'run.empty': 'No runners yet', 'run.copy': 'Copy',
  'job.title': 'Scan jobs', 'job.lede': 'Jobs across all organizations (metadata only — no findings or evidence).',
  'job.created': 'Created', 'job.org': 'Organization', 'job.engine': 'Engine', 'job.status': 'Status', 'job.attempts': 'Attempts', 'job.target': 'Target',
  'job.by': 'Leased by', 'job.error': 'Error', 'job.retry': 'Retry', 'job.cancel': 'Cancel', 'job.empty': 'No jobs', 'job.all': 'All',
  'job.reasonPrompt': 'Reason (≥ 5 characters):', 'job.done': 'Job updated',
};
function useT() {
  const i = useI18n();
  const d = i.lang === 'en' ? en : vi;
  return { ...i, et: (k: K) => d[k] ?? vi[k] };
}
const useTitle = (s: string) => useEffect(() => { document.title = `${s} · Noospire Admin`; }, [s]);
const TONE: Record<string, Tone> = { QUEUED: 'wait', LEASED: 'run', SUCCEEDED: 'ok', FAILED: 'bad', DEAD: 'bad', CANCELLED: 'neutral', HEALTHY: 'ok', DEGRADED: 'wait', DOWN: 'bad', UNKNOWN: 'neutral' };

interface EngineRow { id: string; name: string; category: string; tier: string; execution: string; enabled: boolean; health: string; current_version: string | null; risk: string | null; jobs_7d: Record<string, number> }
interface EngineDetail extends EngineRow { manifest: Record<string, unknown>; versions: { version: string; registered_at: string; manifest: Record<string, unknown> }[] }

export function EnginesPage() {
  const { et, fmtNumber } = useT();
  useTitle(et('eng.title'));
  const q = useQuery<EngineRow[]>('/admin/engines');
  return (
    <>
      <PageHead title={et('eng.title')} lede={et('eng.lede')} />
      <Loadable q={q} rows={6}>
        {(rows) => (
          <Frame flush title={et('eng.title')}>
            <div className="table-wrap">
              <table className="table stack-sm-table">
                <thead><tr><th scope="col">{et('eng.id')}</th><th scope="col">{et('eng.tier')}</th><th scope="col">{et('eng.exec')}</th>
                  <th scope="col">{et('eng.health')}</th><th scope="col">{et('eng.version')}</th><th scope="col" className="r">{et('eng.jobs7d')}</th><th scope="col" /></tr></thead>
                <tbody>
                  {rows.map((e) => (
                    <tr key={e.id}>
                      <td><Link to={`/engines/${e.id}`} className="mono">{e.id}</Link><div className="faint small">{e.name}</div></td>
                      <td data-label={et('eng.tier')}><span className="tag">{e.tier}</span></td>
                      <td data-label={et('eng.exec')} className="small">{e.execution}</td>
                      <td data-label={et('eng.health')}><Pill tone={TONE[e.health] ?? 'neutral'}>{e.health}</Pill></td>
                      <td data-label={et('eng.version')} className="mono small">{e.current_version ?? '—'}</td>
                      <td data-label={et('eng.jobs7d')} className="r num small">{fmtNumber(Object.values(e.jobs_7d).reduce((a, b) => a + b, 0))}</td>
                      <td>{e.enabled ? <Pill tone="ok">{et('eng.enabled')}</Pill> : <Pill tone="neutral">{et('eng.disabled')}</Pill>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Frame>
        )}
      </Loadable>
    </>
  );
}

export function EngineDetailPage() {
  const { engineId = '' } = useParams();
  const { et, fmtDateTime, errorText } = useT();
  const toast = useToast();
  const q = useQuery<EngineDetail>(`/admin/engines/${encodeURIComponent(engineId)}`);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  useTitle(engineId);
  const toggle = async (enable: boolean) => {
    setBusy(true);
    try { await api(`/admin/engines/${encodeURIComponent(engineId)}/${enable ? 'enable' : 'disable'}`, { method: 'POST', body: { reason: reason.trim() } }); toast(et('eng.done')); setReason(''); q.reload(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  return (
    <>
      <p className="crumb"><Link to="/engines">← {et('eng.back')}</Link></p>
      <Loadable q={q} rows={8}>
        {(e) => (
          <>
            <PageHead title={e.name} lede={`${e.id} · ${e.tier} · ${e.execution}`} />
            <div className="stack-lg">
              <Frame title={e.enabled ? et('eng.enabled') : et('eng.disabled')}>
                <div className="form-grid">
                  <F label={et('eng.reason')}>{(id) => <input id={id} className="input" value={reason} maxLength={500} onChange={(x) => setReason(x.target.value)} />}</F>
                  <div className="field field-end">
                    <Button variant={e.enabled ? 'danger' : 'primary'} busy={busy} disabled={reason.trim().length < 5} onClick={() => toggle(!e.enabled)}>
                      {e.enabled ? et('eng.disable') : et('eng.enable')}
                    </Button>
                  </div>
                </div>
              </Frame>
              <Frame title={et('eng.manifest')}><pre className="code">{JSON.stringify(e.manifest, null, 2)}</pre></Frame>
              <Frame title={et('eng.versions')} flush>
                <ul className="list">
                  {e.versions.map((v) => (
                    <li key={v.version} className="pad-sm">
                      <details><summary><span className="mono">{v.version}</span> <span className="faint small">· {et('eng.registered')} {fmtDateTime(v.registered_at)}</span></summary>
                        <pre className="code">{JSON.stringify(v.manifest, null, 2)}</pre></details>
                    </li>
                  ))}
                </ul>
              </Frame>
            </div>
          </>
        )}
      </Loadable>
    </>
  );
}

interface RunnerRow { id: string; name: string; token_prefix: string; engines: string[]; version: string | null; last_heartbeat_at: string | null; disabled_at: string | null; online: boolean; leased_jobs?: number }

export function RunnersPage() {
  const { et, fmtRelative, errorText } = useT();
  useTitle(et('run.title'));
  const toast = useToast();
  const q = useQuery<RunnerRow[]>('/admin/runners');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const create = async () => {
    setBusy('create');
    try { const r = await api<{ token: string }>('/admin/runners', { method: 'POST', body: { name: name.trim() } }); setToken(r.token); setName(''); q.reload(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  const toggle = async (r: RunnerRow) => {
    setBusy(r.id);
    try { await api(`/admin/runners/${r.id}/${r.disabled_at ? 'enable' : 'disable'}`, { method: 'POST' }); q.reload(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  return (
    <>
      <PageHead title={et('run.title')} lede={et('run.lede')} />
      <div className="stack-lg">
        {token ? (
          <div className="dialog-layer" role="dialog" aria-modal="true" aria-labelledby="tok-title">
            <div className="scrim" aria-hidden="true" />
            <div className="dialog">
              <div className="dialog-body stack">
                <h2 id="tok-title">{et('run.token')}</h2>
                <Notice tone="warn" icon="key">{et('run.tokenWarn')}</Notice>
                <div className="copy-row">
                  <input className="input mono" readOnly value={token} aria-label={et('run.token')} autoFocus onFocus={(e) => e.currentTarget.select()} />
                  <Button size="sm" icon="copy" onClick={() => void navigator.clipboard?.writeText(token)}>{et('run.copy')}</Button>
                </div>
              </div>
              <div className="drawer-foot"><Button variant="primary" onClick={() => setToken(null)}>{et('run.tokenDone')}</Button></div>
            </div>
          </div>
        ) : null}
        <Frame title={et('run.create')}>
          <div className="form-grid">
            <F label={et('run.name')}>{(id) => <input id={id} className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />}</F>
            <div className="field field-end"><Button variant="primary" icon="plus" busy={busy === 'create'} disabled={name.trim().length < 2} onClick={create}>{et('run.create')}</Button></div>
          </div>
        </Frame>
        <Loadable q={q} rows={4}>
          {(rows) => rows.length === 0 ? <Empty icon="server" title={et('run.empty')} /> : (
            <Frame flush title={et('run.title')}>
              <div className="table-wrap">
                <table className="table stack-sm-table">
                  <thead><tr><th scope="col">{et('run.name')}</th><th scope="col">{et('run.engines')}</th><th scope="col">{et('run.heartbeat')}</th>
                    <th scope="col" className="r">{et('run.leased')}</th><th scope="col" /></tr></thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id}>
                        <td>{r.name}<div className="faint small mono">nrn_{r.token_prefix}_… {r.version ? `· v${r.version}` : ''}</div></td>
                        <td data-label={et('run.engines')} className="small mono">{r.engines.join(', ') || '—'}</td>
                        <td data-label={et('run.heartbeat')}>
                          {r.disabled_at ? <Pill tone="neutral">{et('run.disabledSt')}</Pill> : r.online ? <Pill tone="ok">{et('run.online')}</Pill> : <Pill tone="wait">{et('run.offline')}</Pill>}
                          <div className="faint small">{fmtRelative(r.last_heartbeat_at)}</div>
                        </td>
                        <td data-label={et('run.leased')} className="r num">{r.leased_jobs ?? 0}</td>
                        <td><Button size="sm" variant={r.disabled_at ? 'secondary' : 'danger'} busy={busy === r.id} onClick={() => toggle(r)}>{r.disabled_at ? et('run.enable') : et('run.disable')}</Button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Frame>
          )}
        </Loadable>
      </div>
    </>
  );
}

interface JobRow { id: string; run_id: string; org: { id: string; name: string }; profile_id: string; engine_id: string; execution: string; status: string;
  attempts: number; max_attempts: number; target: string | null; leased_by: string | null; error: string | null; created_at: string }

export function JobsPage() {
  const { et, fmtRelative, fmtDateTime, errorText } = useT();
  useTitle(et('job.title'));
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const page = Number(sp.get('page') || 1);
  const q = useQuery<{ items: JobRow[]; page: number; size: number; total: number }>(
    `/admin/jobs${qs({ status: sp.get('status'), engine_id: sp.get('engine_id'), org_id: sp.get('org_id'), execution: sp.get('execution'), page })}`);
  const [busy, setBusy] = useState<string | null>(null);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); if (k !== 'page') n.delete('page'); setSp(n, { replace: true }); };
  const act = async (j: JobRow, op: 'retry' | 'cancel') => {
    const reason = window.prompt(et('job.reasonPrompt'))?.trim();
    if (!reason || reason.length < 5) return;
    setBusy(j.id + op);
    try { await api(`/admin/jobs/${j.id}/${op}`, { method: 'POST', body: { reason } }); toast(et('job.done')); q.reload(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  return (
    <>
      <PageHead title={et('job.title')} lede={et('job.lede')} />
      <div className="filters">
        <select className="select select-sm" aria-label={et('job.status')} value={sp.get('status') ?? ''} onChange={(e) => set('status', e.target.value)}>
          <option value="">{et('job.status')}: {et('job.all')}</option>
          {['QUEUED', 'LEASED', 'SUCCEEDED', 'FAILED', 'DEAD', 'CANCELLED'].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select className="select select-sm" aria-label="execution" value={sp.get('execution') ?? ''} onChange={(e) => set('execution', e.target.value)}>
          <option value="">WORKER + RUNNER</option><option value="WORKER">WORKER</option><option value="RUNNER">RUNNER</option>
        </select>
        <input className="input input-sm" placeholder={et('job.engine')} aria-label={et('job.engine')} defaultValue={sp.get('engine_id') ?? ''}
          onKeyDown={(e) => { if (e.key === 'Enter') set('engine_id', (e.target as HTMLInputElement).value.trim()); }} />
      </div>
      <Loadable q={q} rows={8}>
        {(d) => d.items.length === 0 ? <Empty icon="clock" title={et('job.empty')} /> : (
          <Frame flush title={et('job.title')}>
            <div className="table-wrap">
              <table className="table stack-sm-table">
                <thead><tr><th scope="col">{et('job.created')}</th><th scope="col">{et('job.org')}</th><th scope="col">{et('job.engine')}</th>
                  <th scope="col">{et('job.status')}</th><th scope="col">{et('job.target')}</th><th scope="col">{et('job.error')}</th><th scope="col" /></tr></thead>
                <tbody>
                  {d.items.map((j) => (
                    <tr key={j.id}>
                      <td className="nowrap small" title={fmtDateTime(j.created_at)}>{fmtRelative(j.created_at)}</td>
                      <td data-label={et('job.org')}><Link to={`/orgs/${j.org.id}`}>{j.org.name}</Link><div className="faint small">{j.profile_id}</div></td>
                      <td data-label={et('job.engine')} className="mono small">{j.engine_id}<div className="faint">{j.execution}{j.leased_by ? ` · ${j.leased_by}` : ''}</div></td>
                      <td data-label={et('job.status')}><Pill tone={TONE[j.status] ?? 'neutral'}>{j.status}</Pill><div className="faint small">{et('job.attempts')} {j.attempts}/{j.max_attempts}</div></td>
                      <td data-label={et('job.target')} className="mono small break">{j.target ?? '—'}</td>
                      <td data-label={et('job.error')} className="mono small break">{j.error ?? '—'}</td>
                      <td className="nowrap">
                        {j.status === 'DEAD' || j.status === 'FAILED' ? <Button size="sm" busy={busy === j.id + 'retry'} onClick={() => act(j, 'retry')}>{et('job.retry')}</Button> : null}
                        {j.status === 'QUEUED' || j.status === 'LEASED' ? <Button size="sm" variant="danger" busy={busy === j.id + 'cancel'} onClick={() => act(j, 'cancel')}>{et('job.cancel')}</Button> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={d.page} size={d.size} total={d.total} onPage={(p) => set('page', String(p))} />
          </Frame>
        )}
      </Loadable>
    </>
  );
}
