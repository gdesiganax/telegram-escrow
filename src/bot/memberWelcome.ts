import { InlineKeyboard } from "grammy";
import type { User as TgUser } from "grammy/types";
import { getSettings } from "../services/settings";
import { escapeHtml } from "../utils/format";
import { logger } from "../utils/logger";
import { bot, type BotContext } from "./context";
import { appLink, groupToken } from "./links";
import { upsertTelegramUser } from "./users";

/**
 * Short tips for people who join a group: set up a payout bank, post services with a price,
 * and always use escrow.
 *
 * Joins arriving close together are combined into one message, and the previous tips message in
 * that group is deleted, so a busy group isn't flooded.
 */

/** How long to wait for more joins before posting one combined message. */
export const BATCH_MS = 8_000;
/** Don't greet the same person in the same group twice within this window (both join updates can arrive). */
const DEDUPE_MS = 10 * 60_000;
const MAX_NAMES = 5;

const greeted = new Map<string, number>();
const pending = new Map<number, { users: TgUser[]; timer: NodeJS.Timeout }>();
const lastTipsMessage = new Map<number, number>();

export function memberTipsText(users: Pick<TgUser, "id" | "first_name" | "username">[]): string {
  const name = (u: Pick<TgUser, "id" | "first_name" | "username">) => u.username ? `@${escapeHtml(u.username)}` : escapeHtml(u.first_name || "there");
  const shown = users.slice(0, MAX_NAMES).map(name).join(", ");
  const more = users.length > MAX_NAMES ? ` and ${users.length - MAX_NAMES} others` : "";
  return [
    `👋 Welcome ${shown}${more}!`,
    "",
    "🏦 Offering Services? Set your payout bank so you can receive money.",
    "🏷 Post your service with a price, e.g. “OS available – ₦15,000”.",
    "🛡 Clients tap Open Escrow to lock in payment. Never deal off-escrow—it protects your money and time.",
  ].join("\n");
}

function queueGreeting(chatId: number, user: TgUser): void {
  if (user.is_bot || user.id === bot.botInfo?.id) return;
  const key = `${chatId}:${user.id}`;
  const now = Date.now();
  if ((greeted.get(key) ?? 0) > now - DEDUPE_MS) return;
  greeted.set(key, now);
  if (greeted.size > 5_000) for (const [k, t] of greeted) if (t < now - DEDUPE_MS) greeted.delete(k);

  // Remember their @username now, so buyers can pick them as a seller in the app straight away.
  void upsertTelegramUser(user).catch((err) => logger.warn({ err }, "new member upsert failed"));

  const entry = pending.get(chatId);
  if (entry) {
    entry.users.push(user);
    return;
  }
  const timer = setTimeout(() => void flushChat(chatId), BATCH_MS);
  timer.unref?.();
  pending.set(chatId, { users: [user], timer });
}

async function flushChat(chatId: number): Promise<void> {
  const entry = pending.get(chatId);
  if (!entry) return;
  pending.delete(chatId);
  clearTimeout(entry.timer);
  try {
    if (!(await getSettings()).memberWelcome) return;
    const keyboard = new InlineKeyboard()
      .url("🏦 Set payout bank", await appLink("bank"))
      .row()
      .url("🛡 Client (Carry OS)", await appLink(groupToken(chatId)))
      .row()
      .url("🏷 Post Service & Rate (Seller/OS)", await appLink(`post_service_${groupToken(chatId)}`));
    const sent = await bot.api.sendMessage(chatId, memberTipsText(entry.users), {
      parse_mode: "HTML",
      reply_markup: keyboard,
      link_preview_options: { is_disabled: true },
    });
    const previous = lastTipsMessage.get(chatId);
    lastTipsMessage.set(chatId, sent.message_id);
    if (previous) await bot.api.deleteMessage(chatId, previous).catch(() => undefined);
  } catch (err) {
    logger.warn({ err, chatId }, "Could not send new member tips");
  }
}

/** Posts any greetings still waiting (used by tests and on shutdown). */
export async function flushMemberWelcomes(): Promise<void> {
  await Promise.all([...pending.keys()].map((id) => flushChat(id)));
}

function isGroup(type: string): boolean {
  return type === "group" || type === "supergroup";
}

export function registerMemberWelcome(): void {
  // Service message "X joined the group". Delivered even in privacy mode, unless the group hides join messages.
  bot.on("message:new_chat_members", async (ctx: BotContext, next) => {
    if (ctx.chat && isGroup(ctx.chat.type)) for (const u of ctx.message!.new_chat_members!) queueGreeting(ctx.chat.id, u);
    await next();
  });

  // chat_member updates (bot must be admin). Covers groups that hide join messages.
  bot.on("chat_member", async (ctx) => {
    const { chat, old_chat_member: before, new_chat_member: after } = ctx.chatMember;
    if (!isGroup(chat.type)) return;
    const wasIn = before.status === "member" || before.status === "administrator" || before.status === "creator" || (before.status === "restricted" && before.is_member);
    const isIn = after.status === "member" || (after.status === "restricted" && after.is_member);
    if (!wasIn && isIn) queueGreeting(chat.id, after.user);
  });
}
