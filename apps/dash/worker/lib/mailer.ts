// OWNER: identity. Outgoing mail. Every message is written to `mail_outbox` first.
// Provider `outbox` (default): nothing leaves the platform; the row stays QUEUED and platform
// admins can read it (tokens masked). Provider `resend`: POST https://api.resend.com/emails
// with RESEND_API_KEY; the row becomes SENT or FAILED (error redacted). Templates: VI + EN.
import type { Env } from './types';
import { id, now } from './util';
import { redact } from './redact';

export type MailTemplate = 'verify_email' | 'password_reset' | 'password_changed';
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

export async function sendMail(env: Env, m: SendMailInput): Promise<{ id: string; status: 'QUEUED' | 'SENT' | 'FAILED' }> {
  const { subject, text } = renderMail(m.template, m.locale, m.vars);
  const mailId = id('mail');
  await env.DB.prepare('INSERT INTO mail_outbox (id, to_email, template, subject, body_text, status, created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(mailId, m.to, m.template, subject, text, 'QUEUED', now()).run();
  const provider = (env.MAIL_PROVIDER || 'outbox').toLowerCase();
  if (provider !== 'resend') return { id: mailId, status: 'QUEUED' };
  if (!env.RESEND_API_KEY) {
    await env.DB.prepare(`UPDATE mail_outbox SET status = 'FAILED', error = ? WHERE id = ?`).bind('RESEND_API_KEY missing', mailId).run();
    return { id: mailId, status: 'FAILED' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'NoosPire <no-reply@noospire.invalid>', to: [m.to], subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`resend HTTP ${res.status}: ${body.slice(0, 300)}`);
    let msgId: string | null = null;
    try { msgId = (JSON.parse(body) as { id?: string }).id ?? null; } catch { /* ignore */ }
    await env.DB.prepare(`UPDATE mail_outbox SET status = 'SENT', provider_message_id = ?, sent_at = ? WHERE id = ?`).bind(msgId, now(), mailId).run();
    return { id: mailId, status: 'SENT' };
  } catch (e) {
    const err = redact(e instanceof Error ? e.message : String(e), 500);
    await env.DB.prepare(`UPDATE mail_outbox SET status = 'FAILED', error = ? WHERE id = ?`).bind(err, mailId).run();
    return { id: mailId, status: 'FAILED' };
  }
}
