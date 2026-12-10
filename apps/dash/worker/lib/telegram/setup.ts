// Bot profile registration (admin: POST /api/admin/bot/telegram/setup): command menu (VI default + EN),
// description and short description. Idempotent; safe to call after every deploy that changes commands.
import type { Env } from '../types';
import { tgCall } from './render';
// Static on purpose: the admin Worker calls this, and importing the command registry would pull the whole bot
// (and the PDF fonts) into the admin bundle. test/unified.test.ts checks every entry is a registered command.
export const MENU: { command: string; vi: string; en: string }[] = [
  { command: 'menu', vi: '🏠 Menu chính', en: '🏠 Main menu' },
  { command: 'status', vi: '📊 Tổng quan bảo mật', en: '📊 Security overview' },
  { command: 'live', vi: '📌 Thẻ trạng thái hệ thống', en: '📌 Live status card' },
  { command: 'assets', vi: '🌐 Tài sản', en: '🌐 Assets' },
  { command: 'findings', vi: '🚨 Lỗ hổng đang mở', en: '🚨 Open findings' },
  { command: 'scan', vi: '📡 Quét một tài sản', en: '📡 Scan an asset' },
  { command: 'scanall', vi: '🚀 Quét tất cả tài sản', en: '🚀 Scan all assets' },
  { command: 'auto', vi: '⏱ Tự động quét & tin bảo mật', en: '⏱ Auto-scan & security news' },
  { command: 'deep', vi: '🌙 Quét sâu ban đêm', en: '🌙 Nightly deep scan' },
  { command: 'proposals', vi: '💡 Đề xuất kiểm tra lỗ hổng mới', en: '💡 Proposed checks' },
  { command: 'scans', vi: '📋 Lần quét gần đây', en: '📋 Recent scans' },
  { command: 'news', vi: '📰 Tin bảo mật mới', en: '📰 Security news' },
  { command: 'engines', vi: '🧰 Engine & hạ tầng', en: '🧰 Engines & infrastructure' },
  { command: 'ai', vi: '✨ Hỏi AI', en: '✨ Ask AI' },
  { command: 'report', vi: '📑 Báo cáo PDF', en: '📑 PDF report' },
  { command: 'monitor', vi: '⏱ Giám sát định kỳ', en: '⏱ Scheduled monitoring' },
  { command: 'scope', vi: '🎯 Duyệt phạm vi', en: '🎯 Scope review' },
  { command: 'org', vi: '🏢 Đổi doanh nghiệp', en: '🏢 Switch organization' },
  { command: 'key', vi: '🔑 Kích hoạt bằng secret key', en: '🔑 Activate with secret key' },
  { command: 'tasks', vi: '📋 Việc khắc phục', en: '📋 Remediation tasks' },
  { command: 'posture', vi: '🛡 Chỉ số an ninh', en: '🛡 Security posture' },
  { command: 'help', vi: '❔ Trợ giúp', en: '❔ Help' },
];

export function menuCommands(lang: 'vi' | 'en'): { command: string; description: string }[] {
  return MENU.map((m) => ({ command: m.command, description: m[lang] }));
}

export async function registerBotProfile(env: Env): Promise<{ commands_vi: number; commands_en: number }> {
  const vi = menuCommands('vi');
  const en = menuCommands('en');
  await tgCall(env, 'setMyCommands', { commands: vi });
  await tgCall(env, 'setMyCommands', { commands: en, language_code: 'en' });
  await tgCall(env, 'setMyShortDescription', { short_description: 'NoosPire — Hạ tầng triển khai bảo mật trên Empire Team × NoosForge Lab (Bản thử nghiệm).' });
  await tgCall(env, 'setMyShortDescription', { short_description: 'NoosPire — security deployment infrastructure by Empire Team × NoosForge Lab (Beta).', language_code: 'en' });
  await tgCall(env, 'setMyDescription', {
    description: '🛡 Chào mừng đến với NoosPire — Hạ tầng triển khai bảo mật trên Empire Team × NoosForge Lab (Bản thử nghiệm).\n\n'
      + 'Quét tài sản (từng cái hoặc tất cả, chọn engine), tự động quét theo chu kỳ, tin bảo mật mới, hỏi AI, báo cáo PDF và bug report chuẩn quốc tế. '
      + 'Bot do NoosPire cung cấp: doanh nghiệp cần secret key được cấp và liên kết tài khoản trong NoosPire Dash.',
  });
  await tgCall(env, 'setMyDescription', {
    description: '🛡 Welcome to NoosPire — security deployment infrastructure by Empire Team × NoosForge Lab (Beta).\n\n'
      + 'Scan assets (one or all, choose engines), scheduled auto-scans, security news, AI answers, PDF reports and international vulnerability reports. '
      + 'The bot is provided by NoosPire: your organization needs an issued secret key and a linked NoosPire Dash account.',
    language_code: 'en',
  });
  return { commands_vi: vi.length, commands_en: en.length };
}
