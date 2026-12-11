// OWNER: monitoring/notifications (S5). Telegram bot registry interface (commands, button actions, screens).
// Follow-up screens (Tài sản / Lỗ hổng / Quét / Hỏi AI) plug in by adding files under commands/ and listing them in
// commands/index.ts — the webhook, auth, RBAC, rate limit, audit, tokens and rendering are shared.
import type { Action } from '../rbac';
import type { Env, OrgContext, SessionUser } from '../types';
import type { TgButton } from './render';
import type { TgChatRow } from './link';

export type { TgButton } from './render';
export type Lang = 'vi' | 'en';

/** Per-update context. `user`/`org` are re-resolved from D1 on every update (never cached across updates). */
export interface TgCtx {
  env: Env;
  db: D1Database;
  chatId: string;
  chatRef: string;
  chatType: string;
  lang: Lang;
  /** User binding of this chat (null = unknown chat). */
  link: TgChatRow | null;
  user: SessionUser | null;
  /** Membership in the chat's active org (null = no usable org). */
  org: OrgContext | null;
  orgName: string | null;
  /** False while a self-registered user has not verified their email: writes are refused (same as the dash). */
  emailOk: boolean;
  /** Raw text and whitespace-split arguments (command name removed). */
  text: string;
  args: string[];
  /** Set for callback_query updates: the message to edit in place. */
  messageId: number | null;
  callbackId: string | null;
  /** 0015: id of the incoming text message (to delete a pasted secret), null for callbacks. */
  msgId?: number | null;
  t(vi: string, en: string): string;
  can(action: Action): boolean;
  /** New message (optionally with inline buttons; `keyboard: true` re-sends the persistent reply keyboard). */
  reply(html: string, o?: { buttons?: TgButton[][]; keyboard?: boolean }): Promise<void>;
  /** Edits the callback's message in place (editMessageText); falls back to reply() for typed commands. */
  edit(html: string, buttons?: TgButton[][]): Promise<void>;
  /** Org audit log entry, actor `telegram:<user id>` (no-op without an org). */
  audit(action: string, meta?: Record<string, unknown>): Promise<void>;
}

export interface TgCommand {
  /** Without slash, lowercase, e.g. 'status'. */
  name: string;
  aliases?: string[];
  description: { vi: string; en: string };
  /** RBAC action required in the active org; null = no org permission needed. */
  action: Action | null;
  /** false = usable by unlinked chats (start/link/help). Default true. */
  requiresLink?: boolean;
  /** Hidden from /help. */
  hidden?: boolean;
  handle(ctx: TgCtx): Promise<void>;
}

/** Target of an inline button (resolved from a tg_callbacks token). Re-checked like a typed command on every press. */
export interface TgAction {
  name: string;
  action: Action | null;
  requiresLink?: boolean;
  /** Changes state: needs an ACTIVE org (not SUSPENDED), a verified email, and is audited. */
  write?: boolean;
  handle(ctx: TgCtx, args: Record<string, unknown>): Promise<void>;
}

/** A menu screen: rendered into the same message (edit in place) by `menu(ctx, name, args)`. */
export interface TgScreen {
  name: string;
  action: Action | null;
  /** Label used for the persistent reply keyboard (exact text match), if this screen is on it. */
  keyboardLabel?: { vi: string; en: string };
  render(ctx: TgCtx, args: Record<string, unknown>): Promise<{ html: string; buttons: TgButton[][] }>;
}
