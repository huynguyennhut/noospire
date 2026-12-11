// OWNER: identity. Outgoing mail. Every message is written to `mail_outbox` first.
// Provider `outbox` (default): nothing leaves the platform; the row stays QUEUED and platform
// admins can read it (tokens masked). Provider `resend`: POST https://api.resend.com/emails
// with RESEND_API_KEY; the row becomes SENT or FAILED (error redacted). Templates: VI + EN.
import { effectiveEnv } from './platform-settings';
import type { Env } from './types';
import { id, now } from './util';
import { redact } from './redact';

export type MailTemplate = 'verify_email' | 'password_reset' | 'password_changed' | 'platform_test' | 'ownership_request' | 'ownership_decision';
export type MailLocale = 'vi' | 'en';

interface Rendered { subject: string; text: string }
type Vars = Record<string, string>;

const T: Record<MailTemplate, Record<MailLocale, (v: Vars) => Rendered>> = {
  verify_email: {
    vi: (v) => ({
      subject: 'Xác nhận địa chỉ email của bạn — NoosPire',
      text: `Xin chào ${v.name},\n\nVui lòng xác nhận địa chỉ email để bắt đầu sử dụng NoosPire:\n${v.link}\n\nLiên kết có hiệu lực trong ${v.hours} giờ. Nếu bạn không tạo tài khoản, hãy bỏ qua email này.\n\n— NoosPire`,
    }),
    en: (v) => ({
      subject: 'Confirm your email address — NoosPire',
      text: `Hello ${v.name},\n\nPlease confirm your email address to start using NoosPire:\n${v.link}\n\nThe link is valid for ${v.hours} hours. If you did not create an account, ignore this email.\n\n— NoosPire`,
    }),
  },
  password_reset: {
    vi: (v) => ({
      subject: 'Đặt lại mật khẩu NoosPire',
      text: `Xin chào ${v.name},\n\nChúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản của bạn. Đặt mật khẩu mới tại:\n${v.link}\n\nLiên kết có hiệu lực trong ${v.minutes} phút và chỉ dùng được một lần. Sau khi đặt lại, mọi phiên đăng nhập sẽ bị đăng xuất.\nNếu bạn không yêu cầu, hãy bỏ qua email này — mật khẩu hiện tại vẫn giữ nguyên.\n\n— NoosPire`,
    }),
    en: (v) => ({
      subject: 'Reset your NoosPire password',
      text: `Hello ${v.name},\n\nWe received a request to reset the password for your account. Choose a new password here:\n${v.link}\n\nThe link is valid for ${v.minutes} minutes and works once. After the reset every session is signed out.\nIf you did not ask for this, ignore this email — your current password stays unchanged.\n\n— NoosPire`,
    }),
  },
  password_changed: {
    vi: (v) => ({
      subject: 'Mật khẩu NoosPire của bạn vừa được thay đổi',
      text: `Xin chào ${v.name},\n\nMật khẩu tài khoản NoosPire của bạn vừa được thay đổi lúc ${v.at} (UTC).\nNếu không phải bạn, hãy dùng chức năng "Quên mật khẩu" ngay và liên hệ quản trị viên.\n\n— NoosPire`,
    }),
    en: (v) => ({
      subject: 'Your NoosPire password was changed',
      text: `Hello ${v.name},\n\nThe password of your NoosPire account was changed at ${v.at} (UTC).\nIf this was not you, use "Forgot password" right away and contact your administrator.\n\n— NoosPire`,
    }),
  },
  // 0017
  platform_test: {
    vi: (v) => ({ subject: 'Thư kiểm tra cấu hình mail — NoosPire', text: `Đây là thư kiểm tra do quản trị viên nền tảng (${v.admin}) gửi lúc ${v.at} (UTC) qua nhà cung cấp ${v.provider}.\nNếu bạn nhận được thư này, cấu hình gửi mail đang hoạt động.\n\n— NoosPire` }),
    en: (v) => ({ subject: 'Mail configuration test — NoosPire', text: `This is a test sent by platform admin ${v.admin} at ${v.at} (UTC) via ${v.provider}.\nIf you received it, outgoing mail works.\n\n— NoosPire` }),
  },
  ownership_request: {
    vi: (v) => ({ subject: `[Cần duyệt] Yêu cầu xác minh thủ công: ${v.host}`, text: `Doanh nghiệp ${v.org} yêu cầu xác minh quyền sở hữu thủ công cho ${v.host}.\nNgười yêu cầu: ${v.by}\nTham chiếu: ${v.reference}\nGhi chú: ${v.note}\n\nDuyệt hoặc từ chối tại: ${v.link}\n\n— NoosPire` }),
    en: (v) => ({ subject: `[Review] Manual ownership verification: ${v.host}`, text: `Organization ${v.org} requests manual ownership verification for ${v.host}.\nRequested by: ${v.by}\nReference: ${v.reference}\nNote: ${v.note}\n\nApprove or reject at: ${v.link}\n\n— NoosPire` }),
  },
  ownership_decision: {
    vi: (v) => ({ subject: `Yêu cầu xác minh ${v.host}: ${v.decision}`, text: `Xin chào ${v.name},\n\nYêu cầu xác minh thủ công cho ${v.host} đã được ${v.decision}.\n${v.note}\n\n— NoosPire` }),
    en: (v) => ({ subject: `Verification request ${v.host}: ${v.decision}`, text: `Hello ${v.name},\n\nThe manual verification request for ${v.host} was ${v.decision}.\n${v.note}\n\n— NoosPire` }),
  },
};

export function renderMail(template: MailTemplate, locale: string | null | undefined, vars: Vars): Rendered {
  const l: MailLocale = locale === 'en' ? 'en' : 'vi';
  return T[template][l](vars);
}

/** Masks one-time tokens in links (`token=…`, `#token=…`) for admin views and logs. */
export function maskTokens(s: string): string {
  return s.replace(/([?#&]token=)[A-Za-z0-9_-]+/g, '$1••••••').replace(/\b(nst|nrn)_[a-z0-9]+_[a-z0-9]+\b/gi, '[REDACTED:token]');
}

/** Base URL for links in mail: DASH_URL, else the origin of the current request. */
export function dashBase(env: Env, requestUrl?: string): string {
  const raw = env.DASH_URL?.trim() || (requestUrl ? new URL(requestUrl).origin : '');
  return raw.replace(/\/+$/, '');
}

export interface SendMailInput { to: string; template: MailTemplate; vars: Vars; locale?: string | null }

export async function sendMail(env0: Env, m: SendMailInput): Promise<{ id: string; status: 'QUEUED' | 'SENT' | 'FAILED' }> {
  const { subject, text } = renderMail(m.template, m.locale, m.vars);
  const mailId = id('mail');
  await env0.DB.prepare('INSERT INTO mail_outbox (id, to_email, template, subject, body_text, status, created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(mailId, m.to, m.template, subject, text, 'QUEUED', now()).run();
  return { id: mailId, status: await deliver(env0, mailId, m.to, subject, text) };
}

/** 0017: re-attempt a QUEUED/FAILED outbox row with the current provider (admin "send again"). */
export async function redeliverMail(env0: Env, mailId: string): Promise<'QUEUED' | 'SENT' | 'FAILED' | null> {
  const r = await env0.DB.prepare(`SELECT to_email, subject, body_text, status FROM mail_outbox WHERE id = ?`).bind(mailId)
    .first<{ to_email: string; subject: string; body_text: string; status: string }>();
  if (!r) return null;
  if (r.status === 'SENT' || r.status === 'SUPPRESSED') return r.status === 'SENT' ? 'SENT' : null;
  await env0.DB.prepare(`UPDATE mail_outbox SET status = 'QUEUED', error = NULL WHERE id = ?`).bind(mailId).run();
  return deliver(env0, mailId, r.to_email, r.subject, r.body_text);
}

async function deliver(env0: Env, mailId: string, to: string, subject: string, text: string): Promise<'QUEUED' | 'SENT' | 'FAILED'> {
  const env = await effectiveEnv(env0); // 0017: SUPERADMIN-managed provider/sender/key
  const provider = (env.MAIL_PROVIDER || 'outbox').toLowerCase();
  if (provider !== 'resend') return 'QUEUED';
  if (!env.RESEND_API_KEY) {
    await env.DB.prepare(`UPDATE mail_outbox SET status = 'FAILED', error = ? WHERE id = ?`).bind('RESEND_API_KEY missing', mailId).run();
    return 'FAILED';
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'NoosPire <no-reply@noospire.invalid>', to: [to], subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`resend HTTP ${res.status}: ${body.slice(0, 300)}`);
    let msgId: string | null = null;
    try { msgId = (JSON.parse(body) as { id?: string }).id ?? null; } catch { /* ignore */ }
    await env.DB.prepare(`UPDATE mail_outbox SET status = 'SENT', provider_message_id = ?, sent_at = ? WHERE id = ?`).bind(msgId, now(), mailId).run();
    return 'SENT';
  } catch (e) {
    const err = redact(e instanceof Error ? e.message : String(e), 500);
    await env.DB.prepare(`UPDATE mail_outbox SET status = 'FAILED', error = ? WHERE id = ?`).bind(err, mailId).run();
    return 'FAILED';
  }
}
