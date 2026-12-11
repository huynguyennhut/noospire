// 0018 — Key management for one business: several bot keys (label per team/person), issue (shown once), rename,
// revoke one by one or all. The bot is on while at least one key is activated and not revoked.
import { useState } from 'react';
import { api } from '../lib/api';
import { useI18n } from '../i18n';
import { Button, ConfirmButton, F, Notice, Pill, useToast, type Tone } from '../components/ui';
import { Dialog, Guard } from '../components/admin';

export interface KeyView { id: string; label: string; key_prefix: string; state: 'ISSUED' | 'ACTIVE' | 'REVOKED'; issued_at: string; note: string | null; activated_at: string | null; last_used_at: string | null; revoked_at: string | null }
const TONE: Record<KeyView['state'], Tone> = { ISSUED: 'wait', ACTIVE: 'ok', REVOKED: 'bad' };
const S = {
  vi: {
    title: 'Key bot · {org}', lede: 'Mỗi doanh nghiệp có thể có nhiều key (ví dụ mỗi phòng ban một key). Bot hoạt động khi còn ít nhất một key đã kích hoạt. Key chỉ hiển thị một lần khi tạo.',
    label: 'Tên key (phòng ban / người dùng)', note: 'Ghi chú', create: 'Tạo key mới', once: 'Sao chép và gửi cho doanh nghiệp ngay — key sẽ không hiển thị lại.', copy: 'Sao chép', copied: 'Đã sao chép',
    ISSUED: 'Chờ kích hoạt', ACTIVE: 'Đang hoạt động', REVOKED: 'Đã thu hồi', issued: 'Cấp', activated: 'Kích hoạt', lastUsed: 'Dùng gần nhất', never: 'chưa dùng',
    revoke: 'Thu hồi', revokeAll: 'Thu hồi tất cả', rename: 'Đổi tên', save: 'Lưu', none: 'Chưa có key nào.', close: 'Đóng',
  },
  en: {
    title: 'Bot keys · {org}', lede: 'A business can hold several keys (e.g. one per department). The bot is on while at least one key is activated. A key is shown only once, when created.',
    label: 'Key name (team / person)', note: 'Note', create: 'Create key', once: 'Copy it and send it to the business now — it will not be shown again.', copy: 'Copy', copied: 'Copied',
    ISSUED: 'Waiting for activation', ACTIVE: 'Active', REVOKED: 'Revoked', issued: 'Issued', activated: 'Activated', lastUsed: 'Last used', never: 'never',
    revoke: 'Revoke', revokeAll: 'Revoke all', rename: 'Rename', save: 'Save', none: 'No keys yet.', close: 'Close',
  },
};

export function BotKeysDialog({ org, keys, onClose, onChanged }: { org: { id: string; name: string } | null; keys: KeyView[]; onClose: () => void; onChanged: () => void }) {
  const { lang, fmtDateTime, fmtRelative, errorText } = useI18n();
  const s = S[lang === 'en' ? 'en' : 'vi'];
  const toast = useToast();
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [fresh, setFresh] = useState<{ key: string; label: string } | null>(null);
  const [edit, setEdit] = useState<{ id: string; label: string } | null>(null);
  if (!org) return null;
  const base = `/admin/bot/orgs/${encodeURIComponent(org.id)}`;
  const run = async (id: string, f: () => Promise<void>) => { setBusy(id); try { await f(); onChanged(); } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); } };
  const create = () => run('create', async () => {
    const r = await api<{ key: string; label: string }>(`${base}/key`, { body: { label: label.trim() || undefined, note: note.trim() || undefined } });
    setFresh({ key: r.key, label: r.label }); setLabel(''); setNote('');
  });
  const live = keys.filter((k) => k.state !== 'REVOKED').length;
  return (
    <Dialog open onClose={() => { setFresh(null); onClose(); }} title={s.title.replace('{org}', org.name)}
      footer={<Button variant="ghost" onClick={() => { setFresh(null); onClose(); }}>{s.close}</Button>}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>{s.lede}</p>
        {fresh ? (
          <Notice tone="warn" icon="key">
            <div className="stack-sm">
              <strong>{fresh.label}</strong>
              <span>{s.once}</span>
              <code className="mono break" style={{ userSelect: 'all' }}>{fresh.key}</code>
              <div><Button size="sm" icon="copy" onClick={() => { void navigator.clipboard?.writeText(fresh.key); toast(s.copied); }}>{s.copy}</Button></div>
            </div>
          </Notice>
        ) : null}
        <Guard>{(dis) => (
          <form className="key-form" onSubmit={(e) => { e.preventDefault(); void create(); }}>
            <F label={s.label} optional>{(id) => <input id={id} className="input" maxLength={80} value={label} disabled={dis} onChange={(e) => setLabel(e.target.value)} placeholder="Phòng IT" />}</F>
            <F label={s.note} optional>{(id) => <input id={id} className="input" maxLength={200} value={note} disabled={dis} onChange={(e) => setNote(e.target.value)} />}</F>
            <div className="key-form-btn"><Button type="submit" variant="primary" icon="plus" busy={busy === 'create'} disabled={dis}>{s.create}</Button></div>
          </form>
        )}</Guard>
        {!keys.length ? <p className="muted">{s.none}</p> : (
          <ul className="key-list">
            {keys.map((k) => (
              <li key={k.id} className={'key-item' + (k.state === 'REVOKED' ? ' is-revoked' : '')}>
                <div className="key-main">
                  {edit?.id === k.id ? (
                    <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); void run(k.id, async () => { await api(`${base}/keys/${k.id}`, { method: 'PATCH', body: { label: edit.label.trim() } }); setEdit(null); }); }}>
                      <input className="input input-sm" maxLength={80} value={edit.label} onChange={(e) => setEdit({ id: k.id, label: e.target.value })} aria-label={s.label} autoFocus />
                      <Button size="sm" type="submit" busy={busy === k.id} disabled={!edit.label.trim()}>{s.save}</Button>
                    </form>
                  ) : <strong className="break">{k.label}</strong>}
                  <span className="mono faint small">nbk_{k.key_prefix}_…</span>
                  {k.note ? <span className="faint small break">{k.note}</span> : null}
                </div>
                <div className="key-meta small">
                  <Pill tone={TONE[k.state]}>{s[k.state]}</Pill>
                  <span className="faint">{s.issued} {fmtDateTime(k.issued_at)}</span>
                  {k.activated_at ? <span className="faint">{s.activated} {fmtDateTime(k.activated_at)}</span> : null}
                  <span className="faint">{s.lastUsed}: {k.last_used_at ? fmtRelative(k.last_used_at) : s.never}</span>
                </div>
                {k.state !== 'REVOKED' ? (
                  <Guard>{(dis) => (
                    <div className="key-actions">
                      <Button size="sm" variant="ghost" disabled={dis} onClick={() => setEdit({ id: k.id, label: k.label })}>{s.rename}</Button>
                      <ConfirmButton size="sm" icon="lock" disabled={dis} busy={busy === k.id} onConfirm={() => void run(k.id, async () => { await api(`${base}/keys/${k.id}/revoke`, { body: {} }); })}>{s.revoke}</ConfirmButton>
                    </div>
                  )}</Guard>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {live > 1 ? <Guard>{(dis) => <div><ConfirmButton size="sm" icon="lock" disabled={dis} onConfirm={() => void run('all', async () => { await api(`${base}/revoke`, { body: {} }); })}>{s.revokeAll}</ConfirmButton></div>}</Guard> : null}
      </div>
    </Dialog>
  );
}
