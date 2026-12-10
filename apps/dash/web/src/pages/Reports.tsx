import { useMemo, useState } from 'react';
import { api, asList, useQuery } from '../lib/api';
import { useOrg } from '../lib/session';
import { useI18n } from '../i18n';
import { ENVIRONMENTS, SEVERITIES, type Report, type Severity } from '../lib/types';
import { fromDateInput } from '../lib/util';
import { Button, Empty, F, FormError, Frame, Loadable, Notice, PageHead, Segmented, Tag, useDocTitle, useToast } from '../components/ui';

export function ReportsPage() {
  useDocTitle('nav.reports');
  const { t, tx, lang, fmtDateTime, fmtBytes, fmtDate } = useI18n();
  const org = useOrg();
  const toast = useToast();
  const q = useQuery<Report[] | { items: Report[] }>(`/orgs/${org.orgId}/reports`);
  const [kind, setKind] = useState<'EXECUTIVE' | 'TECHNICAL'>('EXECUTIVE');
  const [format, setFormat] = useState<'PDF' | 'CSV'>('PDF');
  const [env, setEnv] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [severity, setSeverity] = useState('');
  const [data, setData] = useState<'MASKED' | 'REAL' | 'ALL'>('MASKED');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const canExport = org.can('report.export');
  const vi = lang === 'vi';
  const allowAll = (org.me.limits as { evidence_unmasked?: boolean } | undefined)?.evidence_unmasked === true;
  const offerReal = org.can('org.manage') && kind === 'TECHNICAL' && format === 'PDF';

  const filters = useMemo(() => {
    const f: Record<string, string | string[]> = {};
    if (org.projectId) f.project_id = org.projectId;
    if (env) f.environment = env;
    if (from) f.from = new Date(from + 'T00:00:00.000Z').toISOString();
    if (to) f.to = fromDateInput(to) ?? '';
    // "Minimum severity" → every severity at or above it (the API takes a list).
    if (severity) f.severity = SEVERITIES.slice(0, SEVERITIES.indexOf(severity as Severity) + 1);
    return f;
  }, [org.projectId, env, from, to, severity]);

  const describe = (fl: Report['filters']) => {
    let obj: Record<string, string | string[]> = {};
    if (typeof fl === 'string') { try { obj = JSON.parse(fl); } catch { obj = {}; } } else if (fl) obj = fl;
    const parts: string[] = [];
    const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
    if (obj.project_id) parts.push(org.projectName(str(obj.project_id)));
    if (obj.environment) parts.push(tx('env', str(obj.environment)));
    if (obj.severity) parts.push((Array.isArray(obj.severity) ? obj.severity : [obj.severity]).map((x) => tx('sev', x)).join(', '));
    if (obj.from || obj.to) parts.push(`${obj.from ? fmtDate(str(obj.from)) : '…'} – ${obj.to ? fmtDate(str(obj.to)) : '…'}`);
    return parts.length ? parts.join(' · ') : t('rp.filters.none');
  };

  const creator = (r: Report) => r.created_by_name ?? (typeof r.created_by === 'object' ? r.created_by?.name : null) ?? null;

  const create = async () => {
    setBusy(true); setErr(null);
    try {
      await api(`/orgs/${org.orgId}/reports`, { body: { kind, format, filters, ...(offerReal && data !== 'MASKED' ? { sensitive: true, ...(data === 'ALL' ? { secrets: true } : {}) } : {}) } });
      toast(t('rp.created'));
      q.reload();
    } catch (ex) { setErr(ex); } finally { setBusy(false); }
  };

  return (
    <>
      <PageHead title={t('rp.title')} lede={t('rp.lede')} />
      <div className="stack-lg">
        {canExport ? (
          <Frame title={t('rp.create')}>
            <div className="stack">
              <div className="form-grid">
                <div className="field"><span className="label">{t('rp.kind')}</span>
                  <Segmented label={t('rp.kind')} value={kind} onChange={setKind}
                    options={[{ value: 'EXECUTIVE', label: t('rp.kind.EXECUTIVE') }, { value: 'TECHNICAL', label: t('rp.kind.TECHNICAL') }]} />
                </div>
                <div className="field"><span className="label">{t('rp.format')}</span>
                  <Segmented label={t('rp.format')} value={format} onChange={setFormat} options={[{ value: 'PDF', label: 'PDF' }, { value: 'CSV', label: 'CSV' }]} />
                </div>
              </div>
              <div className="form-grid form-grid-4">
                <F label={t('ov.environment')} optional>{(id) => (
                  <select id={id} className="select" value={env} onChange={(e) => setEnv(e.target.value)}>
                    <option value="">{t('common.all')}</option>
                    {ENVIRONMENTS.map((x) => <option key={x} value={x}>{tx('env', x)}</option>)}
                  </select>
                )}</F>
                <F label={t('rp.severity')} optional>{(id) => (
                  <select id={id} className="select" value={severity} onChange={(e) => setSeverity(e.target.value)}>
                    <option value="">{t('common.all')}</option>
                    {SEVERITIES.map((x) => <option key={x} value={x}>{tx('sev', x)}</option>)}
                  </select>
                )}</F>
                <F label={t('common.from')} optional>{(id) => <input id={id} type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} />}</F>
                <F label={t('common.to')} optional>{(id) => <input id={id} type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} />}</F>
              </div>
              {org.can('org.manage') ? (
                <div className="field"><span className="label">{vi ? 'Dữ liệu trong bằng chứng' : 'Data in the evidence'}</span>
                      <Segmented label={vi ? 'Dữ liệu trong bằng chứng' : 'Data in the evidence'} value={offerReal ? data : 'MASKED'}
                        onChange={(v) => { setData(v); if (v !== 'MASKED') { setKind('TECHNICAL'); setFormat('PDF'); } }}
                        options={[{ value: 'MASKED' as const, label: vi ? 'Che dữ liệu nhạy cảm' : 'Mask sensitive data' }, { value: 'REAL' as const, label: vi ? 'Hiện dữ liệu thật' : 'Show real data' },
                          ...(allowAll ? [{ value: 'ALL' as const, label: vi ? 'Hiện tất cả, kể cả mật khẩu' : 'Show everything, passwords included' }] : [])]} />
                      {offerReal && data === 'ALL' ? <p className="small muted" style={{ margin: 0 }}>{vi
                        ? 'Báo cáo kỹ thuật PDF sẽ hiện nguyên văn mọi thứ máy quét lưu được, kể cả mật khẩu, token và cookie. Chỉ chủ sở hữu và quản trị viên tải được. Áp dụng cho dữ liệu quét sau khi quản trị NoosPire bật quyền này.'
                        : 'The technical PDF will show everything the scans kept, including passwords, tokens and cookies. Only owners and administrators can download it. Applies to data scanned after the NoosPire administrator allowed it.'}</p> : null}
                      {offerReal && data === 'REAL' ? <p className="small muted" style={{ margin: 0 }}>{vi
                        ? 'Báo cáo kỹ thuật PDF sẽ hiện email, số điện thoại và dãy số thật tìm thấy khi quét. Mật khẩu, token và cookie vẫn được che. Chỉ chủ sở hữu và quản trị viên tải được; bằng chứng của các lượt quét cũ có thể vẫn bị che.'
                        : 'The technical PDF will show the real e-mail addresses, phone numbers and long numbers found. Passwords, tokens and cookies stay masked. Only owners and administrators can download it; evidence from older scans may still be masked.'}</p> : null}
                </div>
              ) : null}
              <p className="small muted">{t('rp.filters')}: {describe(filters)}</p>
              <FormError error={err} />
              <div><Button variant="primary" icon="reports" busy={busy} onClick={create}>{t('rp.create')}</Button></div>
            </div>
          </Frame>
        ) : <Notice tone="neutral" icon="lock">{t('rp.noExport')}</Notice>}

        <Frame flush>
          <Loadable q={q} rows={5}>
            {(d) => {
              const items = asList(d);
              if (!items.length) return <Empty icon="reports" title={t('rp.empty.title')} body={t('rp.empty.body')} />;
              return (
                <div className="table-wrap">
                  <table className="table ledger stack-sm-table">
                    <thead><tr>
                      <th scope="col">{t('rp.col.report')}</th>
                      <th scope="col" className="hide-sm">{t('rp.filters')}</th>
                      <th scope="col">{t('rp.col.created')}</th>
                      <th scope="col" className="hide-sm r">{t('rp.col.size')}</th>
                      <th scope="col"><span className="sr-only">{t('common.actions')}</span></th>
                    </tr></thead>
                    <tbody>
                      {items.map((r) => (
                        <tr key={r.id}>
                          <td data-label={t('rp.col.report')}><span className="row-title">{tx('rp.kind', r.kind)}</span> <Tag>{r.format}</Tag>{r.sensitive ? <> <Tag>{r.secrets ? (vi ? 'Hiện tất cả' : 'Everything shown') : vi ? 'Dữ liệu thật' : 'Real data'}</Tag></> : null}</td>
                          <td data-label={t('rp.filters')} className="hide-sm">{describe(r.filters)}</td>
                          <td data-label={t('rp.col.created')}>{fmtDateTime(r.created_at)}{creator(r) ? <div className="row-sub">{creator(r)}</div> : null}</td>
                          <td data-label={t('rp.col.size')} className="hide-sm r num">{fmtBytes(r.bytes)}</td>
                          <td className="r">
                            {r.can_download === false ? null : <a className="btn btn-secondary btn-sm" href={`/api/orgs/${org.orgId}/reports/${r.id}/download`} download>
                              {t('rp.download')}
                            </a>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }}
          </Loadable>
        </Frame>
      </div>
    </>
  );
}
