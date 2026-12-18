import { Bot, type Context } from "grammy";
import type { ConversationFlavor } from "@grammyjs/conversations";
import { env } from "../config/env";

/** Context used by the outer middleware tree. */
export type BotContext = ConversationFlavor<Context>;
/** Context used inside conversations. */
export type ConvContext = Context;

export const bot = new Bot<BotContext>(env.BOT_TOKEN);

let cachedUsername: string | undefined;
export async function botUsername(): Promise<string> {
  const name = cachedUsername ?? (bot.isInited() ? bot.botInfo.username : (await bot.api.getMe()).username);
  if (!name) throw new Error("Bot has no username — set one with @BotFather");
  cachedUsername = name;
  return name;
}

export function tgId(n: bigint): number {
  return Number(n);
}

/** Mini App URL with an optional `startapp` parameter, or null when MINIAPP_URL is not configured. */
export function miniAppUrl(startapp?: string): string | null {
  if (!env.MINIAPP_URL) return null;
  const u = new URL(env.MINIAPP_URL);
  if (startapp) u.searchParams.set("startapp", startapp);
  return u.toString();
}
