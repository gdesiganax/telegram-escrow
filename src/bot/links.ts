import crypto from "node:crypto";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { bot, botUsername } from "./context";

/**
 * Group tokens tie a Mini App session to the group it was opened from: "g" + chat id + "_" + HMAC.
 * Anyone can craft a startapp value, so the HMAC (keyed with the bot token) proves the bot made it.
 * The server still checks that the user is a member of that group before using it.
 */
function sig(chatId: bigint): string {
  return crypto.createHmac("sha256", env.BOT_TOKEN).update(`group:${chatId}`).digest("hex").slice(0, 12);
}

export function groupToken(chatId: bigint | number): string {
  const id = BigInt(chatId);
  return `g${id < 0n ? "n" : ""}${id < 0n ? -id : id}_${sig(id)}`;
}

export function parseGroupToken(token: string | null | undefined): bigint | null {
  const m = token ? /^g(n?)(\d{1,20})_([0-9a-f]{12})$/.exec(token) : null;
  if (!m) return null;
  const id = m[1] ? -BigInt(m[2]!) : BigInt(m[2]!);
  const expected = sig(id);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(m[3]!)) ? id : null;
}

let warned = false;
/**
 * A t.me link that opens the Mini App directly — this is the only way to open a Mini App from a group.
 * Needs the bot's Main Mini App to be configured in @BotFather (Bot Settings → Configure Mini App).
 * Without it, the link falls back to the bot's private chat, where the menu button opens the app.
 */
export async function appLink(startapp?: string): Promise<string> {
  const username = await botUsername();
  const hasMainApp = bot.isInited() ? Boolean((bot.botInfo as { has_main_web_app?: boolean }).has_main_web_app) : true;
  if (!hasMainApp) {
    if (!warned) {
      warned = true;
      logger.warn("The bot has no Main Mini App. In @BotFather: /mybots → your bot → Bot Settings → Configure Mini App → set it to MINIAPP_URL, so group buttons open the app directly.");
    }
    return `https://t.me/${username}?start=app`;
  }
  return `https://t.me/${username}?startapp=${startapp ?? "home"}`;
}
