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
let lastRefresh = 0;
/** How often to re-check @BotFather settings while the Main Mini App looks unconfigured. */
const REFRESH_MS = 60_000;

/**
 * botInfo is read once at startup, so a Main Mini App configured in @BotFather afterwards would be
 * missed until a restart. While it looks unconfigured, re-read getMe at most once a minute.
 */
async function hasMainMiniApp(): Promise<boolean> {
  if (!bot.isInited()) return true;
  if ((bot.botInfo as { has_main_web_app?: boolean }).has_main_web_app) return true;
  if (Date.now() - lastRefresh > REFRESH_MS) {
    lastRefresh = Date.now();
    try {
      const me = await bot.api.getMe();
      bot.botInfo = me;
      if ((me as { has_main_web_app?: boolean }).has_main_web_app) {
        logger.info("Main Mini App detected — group buttons now open the app directly");
        return true;
      }
    } catch (err) {
      logger.warn({ err }, "getMe refresh failed");
    }
  }
  return false;
}

/** Whether the bot sees ordinary group messages (privacy mode off). Without it, it must be an admin. */
export function readsAllGroupMessages(): boolean {
  return bot.isInited() ? Boolean(bot.botInfo.can_read_all_group_messages) : true;
}

/**
 * A t.me link that opens the Mini App directly — this is the only way to open a Mini App from a group.
 * Needs the bot's Main Mini App to be configured in @BotFather (Bot Settings → Configure Mini App).
 * Without it, the link falls back to the bot's private chat, where the menu button opens the app.
 */
export async function appLink(startapp?: string): Promise<string> {
  const username = await botUsername();
  if (!(await hasMainMiniApp())) {
    if (!warned) {
      warned = true;
      logger.warn("The bot has no Main Mini App. In @BotFather: /mybots → your bot → Bot Settings → Configure Mini App → set it to MINIAPP_URL, so group buttons open the app directly.");
    }
    return `https://t.me/${username}?start=app`;
  }
  return `https://t.me/${username}?startapp=${startapp ?? "home"}`;
}
