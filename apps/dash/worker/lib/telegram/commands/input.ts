// Pending free-text inputs (ForceReply prompts such as the false-positive reason, or "ask AI" after opening the
// Hỏi AI screen). Stored migration-free in tg_callbacks as `input:<kind>` rows bound to (chat, user, org) with a
// 10-minute expiry; the token never leaves the server (it is not a button), and the next non-command text message
// claims it atomically. Opening a new prompt invalidates older ones.
import { now, parseJson, randomToken } from '../../util';
import type { TgCtx } from '../types';

export const INPUT_TTL_S = 600;

export async function setPending(ctx: TgCtx, kind: string, args: Record<string, unknown> = {}): Promise<void> {
  const t = now();
  await ctx.db.batch([
    ctx.db.prepare(`UPDATE tg_callbacks SET used_at = ? WHERE chat_ref = ? AND action LIKE 'input:%' AND used_at IS NULL`).bind(t, ctx.chatRef),
    ctx.db.prepare('INSERT INTO tg_callbacks (token, chat_ref, user_id, action, args, single_use, created_at, expires_at) VALUES (?,?,?,?,?,1,?,?)')
      .bind(randomToken(16), ctx.chatRef, ctx.user?.id ?? null, `input:${kind}`, JSON.stringify({ ...args, _org: ctx.org?.orgId ?? null }).slice(0, 2000), t,
        new Date(Date.now() + INPUT_TTL_S * 1000).toISOString()),
  ]);
}

/** Claims the newest pending input of this chat + user + org (single use), or null. */
export async function takePending(ctx: TgCtx): Promise<{ kind: string; args: Record<string, unknown> } | null> {
  if (!ctx.user) return null;
  const t = now();
  const row = await ctx.db.prepare(
    `UPDATE tg_callbacks SET used_at = ? WHERE token = (
       SELECT token FROM tg_callbacks WHERE chat_ref = ? AND user_id = ? AND action LIKE 'input:%' AND used_at IS NULL AND expires_at > ?
        ORDER BY created_at DESC LIMIT 1) AND used_at IS NULL RETURNING action, args`,
  ).bind(t, ctx.chatRef, ctx.user.id, t).first<{ action: string; args: string }>();
  if (!row) return null;
  const args = parseJson<Record<string, unknown>>(row.args, {});
  if ((args._org ?? null) !== (ctx.org?.orgId ?? null)) return null; // org switched since the prompt
  delete args._org;
  return { kind: row.action.slice('input:'.length), args };
}

export async function clearPending(ctx: TgCtx): Promise<void> {
  await ctx.db.prepare(`UPDATE tg_callbacks SET used_at = ? WHERE chat_ref = ? AND action LIKE 'input:%' AND used_at IS NULL`).bind(now(), ctx.chatRef).run();
}

/** ForceReply markup: Telegram shows a reply box pre-addressed to the prompt. */
export const forceReply = (placeholder: string) => ({ force_reply: true, input_field_placeholder: placeholder.slice(0, 64) });
