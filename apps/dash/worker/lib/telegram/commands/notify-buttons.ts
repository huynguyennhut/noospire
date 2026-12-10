// Action buttons on notifications pushed to a user-bound (personal) Telegram chat: [Xem] [✨ Giải thích]
// [🔁 Kiểm tra lại] for findings, [Xem] for scan runs, [Phạm vi] for discovered hosts, [Xem tài sản] otherwise.
// Buttons are ordinary registry tokens bound to (chat, user, org) and re-validated on press (RBAC, org, expiry);
// write targets open a confirmation card first. Org-level channels (groups) get no buttons: they accept no presses.
import type { Env } from '../../types';
import type { ChannelRow, OutMessage } from '../../channels';
import { parseJson } from '../../util';
import type { TgButton } from '../render';
import { button, screenButton } from '../ui';

export const NOTIFY_BUTTON_TTL_S = 7 * 24 * 3600;

export async function notificationButtons(env: Env, ch: Pick<ChannelRow, 'org_id' | 'config'>, m: OutMessage): Promise<TgButton[][] | undefined> {
  const cfg = parseJson<{ personal?: boolean; user_id?: string; chat_ref?: string; locale?: string }>(ch.config, {});
  if (!cfg.personal || !cfg.user_id || !cfg.chat_ref || m.items || m.test) return undefined;
  const en = cfg.locale === 'en';
  const t = (vi: string, e: string) => (en ? e : vi);
  const bctx = { env, chatRef: cfg.chat_ref, user: { id: cfg.user_id, email: '', name: '', locale: cfg.locale ?? 'vi' }, org: { orgId: ch.org_id } };
  const nav = (label: string, screen: string, args: Record<string, unknown>) => screenButton(bctx, label, screen, args);
  const id = m.object_id ?? null;
  if (m.object_type === 'finding' && id) {
    return [[
      await nav(t('👁 Xem', '👁 View'), 'finding', { id }),
      await button(bctx, t('✨ Giải thích', '✨ Explain'), 'ai.explain', { id }, { ttlS: NOTIFY_BUTTON_TTL_S }),
      await nav(t('🔁 Kiểm tra lại', '🔁 Re-check'), 'recheck', { id }),
    ]];
  }
  if (m.object_type === 'scan_run' && id) return [[await nav(t('👁 Xem', '👁 View'), 'run', { id })]];
  if (m.kind === 'asset.discovered') return [[await nav(t('🎯 Phạm vi', '🎯 Scope'), 'scope', {})]];
  if (m.asset_id) return [[await nav(t('👁 Xem tài sản', '👁 View asset'), 'asset', { id: m.asset_id })]];
  return undefined;
}
