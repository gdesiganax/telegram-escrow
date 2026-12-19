import { conversations, createConversation } from "@grammyjs/conversations";
import { sequentialize } from "@grammyjs/runner";
import { BotError, GrammyError, HttpError, InlineKeyboard, Keyboard } from "grammy";
import { env } from "../config/env";
import { prisma } from "../db/prisma";
import { getAdminAccess } from "../services/admins";
import { EscrowError, hasPayoutBank } from "../services/escrow";
import { getSettings } from "../services/settings";
import { escapeHtml, formatNaira, maskAccount } from "../utils/format";
import { logger } from "../utils/logger";
import { bot, miniAppUrl, type BotContext, type ConvContext } from "./context";
import { setBankConversation } from "./conversations/onboarding";
import { adminHandlers } from "./handlers/admin";
import { groupHandlers } from "./handlers/group";
import { upsertTelegramUser } from "./users";
import { appLink, groupToken, readsAllGroupMessages } from "./links";
import { registerMemberWelcome } from "./memberWelcome";

const knownGroups = new Map<number, string | undefined>();

async function trackGroup(chatId: number, title: string | undefined, isActive: boolean) {
  if (isActive && knownGroups.get(chatId) === title) return;
  await prisma.chatGroup.upsert({
    where: { chatId: BigInt(chatId) },
    create: { chatId: BigInt(chatId), title: title ?? null, isActive },
    update: { title: title ?? null, isActive },
  });
  if (isActive) knownGroups.set(chatId, title);
  else knownGroups.delete(chatId);
}

const HELP_DM = [
  "🛡 <b>Group Escrow Bot</b>",
  "",
  "I hold money safely while you trade with strangers in Telegram groups.",
  "",
  "<b>Sellers:</b> set your payout bank in the app (or /setbank).",
  "<b>Buyers:</b> tap <b>Escrow</b> (menu button) → New deal. Or in a group: <code>/escrow @seller 25000 what you're buying</code>.",
  "🚗 Booking an OS? Pay the transport fee through escrow: no show = money back; they come = you release it.",
  "",
  "<b>How it works</b>",
  "1. Buyer creates the deal in the group.",
  "2. Seller taps ✅ Accept.",
  "3. Buyer taps 💳 Pay Now and pays securely with Paystack (card, transfer or USSD).",
  "4. Once FUNDED, the seller delivers and taps 📦 Mark Delivered.",
  "5. Buyer taps 💸 Release Funds — the seller is then paid to their registered bank account.",
  "Problems? Tap 🚨 Raise Dispute and an admin will step in.",
  "",
  "<b>Commands</b>",
  "/setbank — set or change your payout bank",
  "/profile — view your registered details",
  "/mydeals — your active and recent deals",
  "/dispute ESC-1234 &lt;details&gt; — add details to a dispute",
  "/cancel — stop the current setup",
].join("\n");

/** Text of the persistent reply-keyboard button shown under the message box in groups. */
export const OPEN_ESCROW_BUTTON = "🛡 Client (Carry OS)";
export const POST_SERVICE_BUTTON = "🏷 Post Service & Rate (Seller/OS)";

const GROUP_WELCOME = [
  "👋 <b>Escrow is active in this group!</b> I hold payments safely until the job is done.",
  "",
  "🚗 <b>Booking an OS?</b> Pay the OS transport fee here, not directly. If they don't come, you get your money back. If they come, you release it to them.",
  "",
  `Tap <b>${OPEN_ESCROW_BUTTON}</b> to hire/pay a seller, or post a service offer as a seller.`,
].join("\n");

const NEEDS_ADMIN_NOTE =
  `⚠️ <b>Group admins:</b> please make me an <b>admin</b> (no special rights needed). Until then I can't see the <b>${OPEN_ESCROW_BUTTON}</b> button or plain /escrow messages. The button above always works.`;

/**
 * Whether the bot receives ordinary messages in this group. With privacy mode on (the default) a bot
 * only gets "/cmd@ThisBot", replies to itself and service messages, unless it is an admin.
 */
async function seesGroupMessages(chatId: number, knownStatus?: string): Promise<boolean> {
  if (readsAllGroupMessages()) return true;
  const status = knownStatus ?? (await bot.api.getChatMember(chatId, bot.botInfo.id).then((m) => m.status).catch(() => "unknown"));
  return status === "administrator" || status === "creator";
}

/** Sends the two persistent launcher buttons that stay under the message box. */
async function sendOpenEscrowKeyboard(chatId: number, text = `⬇️ Choose a button below:`): Promise<void> {
  await bot.api.sendMessage(chatId, text, {
    parse_mode: "HTML",
    reply_markup: new Keyboard()
      .text(OPEN_ESCROW_BUTTON)
      .text(POST_SERVICE_BUTTON)
      .resized()
      .persistent(),
  });
}

/** Existing groups retain Telegram's previously-sent reply keyboard until we send a new one. */
export async function refreshPersistentLaunchers(): Promise<void> {
  const groups = await prisma.chatGroup.findMany({ where: { isActive: true } });
  for (const group of groups) {
    await sendOpenEscrowKeyboard(Number(group.chatId), "⬇️ Choose your action below:").catch((err) =>
      logger.warn({ err, chatId: group.chatId.toString() }, "Could not refresh persistent launcher keyboard"),
    );
  }
}

/**
 * Welcome + app button. The persistent keyboard button is only useful if the bot can see its presses,
 * so without admin rights (and with privacy mode on) we ask the group admins to promote the bot instead.
 */
async function sendGroupWelcome(chatId: number, knownStatus?: string): Promise<void> {
  const token = groupToken(chatId);
  const buyerLink = await appLink(token);
  const sellerLink = await appLink(`post_service_${token}`);
  const visible = await seesGroupMessages(chatId, knownStatus);
  const sent = await bot.api.sendMessage(chatId, visible ? GROUP_WELCOME : `${GROUP_WELCOME}\n\n${NEEDS_ADMIN_NOTE}`, {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard()
      .url("🛡 Client (Carry OS)", buyerLink)
      .row()
      .url("🏷 Post Service & Rate (Seller/OS)", sellerLink),
  });
  await bot.api.pinChatMessage(chatId, sent.message_id, { disable_notification: true }).catch(() => undefined);
  if (visible) await sendOpenEscrowKeyboard(chatId);
}

/** Shared error reporting: used by bot.catch (long polling) and the top-level boundary (webhooks). */
async function handleBotError(err: BotError<BotContext>): Promise<void> {
  const ctx = err.ctx;
  const e = err.error;
  if (e instanceof EscrowError) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: e.message.slice(0, 200), show_alert: true }).catch(() => undefined);
    else if (ctx.chat) await ctx.reply(`⚠️ ${escapeHtml(e.message)}`, { parse_mode: "HTML" }).catch(() => undefined);
    return;
  }
  if (e instanceof GrammyError) logger.error({ description: e.description, update: ctx.update.update_id }, "Telegram API error");
  else if (e instanceof HttpError) logger.error({ err: e.error }, "Could not contact Telegram");
  else logger.error({ err: e, update: ctx.update.update_id }, "Unhandled bot error");
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Something went wrong. Please try again." }).catch(() => undefined);
  else if (ctx.message) await ctx.reply("⚠️ Something went wrong. Please try again shortly.").catch(() => undefined);
}

/** Offers the Mini App bank form (web_app button) with an in-chat fallback; goes straight to chat if no Mini App. */
async function promptBankSetup(ctx: BotContext): Promise<void> {
  const url = miniAppUrl("bank");
  if (!url) {
    await ctx.conversation.exit("setbank");
    await ctx.conversation.enter("setbank");
    return;
  }
  await ctx.reply("🏦 <b>Set up your payout bank</b>\nThis is where escrow payouts to you are sent. Tap below to choose your bank and verify your account.", {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().webApp("🏦 Open Bank Setup", url).row().text("⌨️ Set up in chat instead", "setbank:chat"),
  });
}

export function buildBot() {
  // ---- global middleware ----
  // Error boundary. With webhooks, grammY does NOT call bot.catch: a thrown error becomes an HTTP 500,
  // the user gets no reply (e.g. "amount below minimum" was silently dropped) and Telegram keeps
  // re-sending the same update, holding up the ones behind it. Catch everything here instead.
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      await handleBotError(error instanceof BotError ? (error as BotError<BotContext>) : new BotError<BotContext>(error, ctx)).catch((e) =>
        logger.error({ err: e }, "Error handler failed"),
      );
    }
  });

  // Updates are processed concurrently; this keeps updates from the same chat/user in order.
  bot.use(sequentialize((ctx) => [ctx.chat?.id.toString(), ctx.from?.id.toString()].filter((x): x is string => !!x)));

  bot.use(async (ctx, next) => {
    // Keep users' usernames fresh (needed to resolve "/escrow @seller").
    if (ctx.from && !ctx.from.is_bot) await upsertTelegramUser(ctx.from).catch((err) => logger.warn({ err }, "user upsert failed"));
    if (ctx.chat && (ctx.chat.type === "group" || ctx.chat.type === "supergroup") && !ctx.myChatMember) {
      await trackGroup(ctx.chat.id, ctx.chat.title, true).catch((err) => logger.warn({ err }, "group track failed"));
    }
    await next();
  });

  bot.on("my_chat_member", async (ctx) => {
    const chat = ctx.myChatMember.chat;
    if (chat.type !== "group" && chat.type !== "supergroup") return;
    const status = ctx.myChatMember.new_chat_member.status;
    const active = status === "member" || status === "administrator";
    await trackGroup(chat.id, chat.title, active);
    const before = ctx.myChatMember.old_chat_member.status;
    if (active && before !== "administrator" && before !== "member") {
      await sendGroupWelcome(chat.id, status).catch((err) => logger.warn({ err }, "Could not send group welcome"));
    } else if (status === "administrator" && before === "member" && !readsAllGroupMessages()) {
      // Just promoted: the keyboard button works now.
      await sendOpenEscrowKeyboard(chat.id, `✅ Thanks! Tap <b>${OPEN_ESCROW_BUTTON}</b> under the message box any time.`).catch((err) =>
        logger.warn({ err }, "Could not send keyboard"),
      );
    }
  });

  // Short tips for people who join a group (payout bank, post your price, always use escrow).
  registerMemberWelcome();

  // conversations() installs ctx.conversation, so it must come before anything that uses it.
  bot.use(conversations<BotContext, ConvContext>());

  // Escape hatch: an active conversation would otherwise swallow every message, so a command like
  // /start or /setbank typed mid-setup would be treated as an answer ("Account numbers are exactly
  // 10 digits"). Any command ends the setup and is then handled normally.
  bot.use(async (ctx, next) => {
    const isCommand = ctx.message?.entities?.some((e) => e.type === "bot_command" && e.offset === 0) ?? false;
    if (isCommand && Object.keys(ctx.conversation.active()).length > 0) await ctx.conversation.exitAll();
    await next();
  });

  // Registered before createConversation() so it is never intercepted by an active conversation.
  bot.command("cancel", async (ctx) => {
    await ctx.reply("Cancelled. Send /setbank to start the bank setup again.");
  });

  bot.use(createConversation<BotContext, ConvContext>(setBankConversation, "setbank"));

  // ---- DM commands ----
  // The keyboard button under the message box: reply with a button that opens the Mini App.
  bot.hears(OPEN_ESCROW_BUTTON, async (ctx) => {
    if (ctx.chat.type === "private") {
      const url = miniAppUrl();
      await ctx.reply("Tap below to open Escrow.", url ? { reply_markup: new InlineKeyboard().webApp(OPEN_ESCROW_BUTTON, url) } : {});
      return;
    }
    const link = await appLink(groupToken(ctx.chat.id));
    await ctx.reply("Choose what you need:", {
      reply_markup: new InlineKeyboard()
        .url("🛡 Client (Carry OS)", link)
        .row()
        .url("🏷 Post Service & Rate (Seller/OS)", await appLink(`post_service_${groupToken(ctx.chat.id)}`)),
      reply_parameters: { message_id: ctx.message!.message_id, allow_sending_without_reply: true },
    });
  });

  bot.hears(POST_SERVICE_BUTTON, async (ctx) => {
    if (ctx.chat.type === "private") {
      const url = miniAppUrl("post_service");
      await ctx.reply("Tap below to post a service offer.", url ? { reply_markup: new InlineKeyboard().webApp("🏷 Post Service & Rate", url) } : {});
      return;
    }
    const link = await appLink(`post_service_${groupToken(ctx.chat.id)}`);
    await ctx.reply("Post your service, location, session type and rate:", {
      reply_markup: new InlineKeyboard().url("🏷 Post Service & Rate", link),
      reply_parameters: { message_id: ctx.message!.message_id, allow_sending_without_reply: true },
    });
  });

  // Compatibility for chats that still receive/click the old persistent button label.
  bot.hears(["🛡 Open Escrow", "🛡 Hire / Pay Seller (Client)"], async (ctx) => {
    if (ctx.chat.type === "private") {
      const url = miniAppUrl();
      await ctx.reply("Tap below to open Escrow.", url ? { reply_markup: new InlineKeyboard().webApp(OPEN_ESCROW_BUTTON, url) } : {});
      return;
    }
    const link = await appLink(groupToken(ctx.chat.id));
    await ctx.reply("Choose what you need:", {
      reply_markup: new InlineKeyboard()
        .url("🛡 Client (Carry OS)", link)
        .row()
        .url("🏷 Post Service & Rate (Seller/OS)", await appLink(`post_service_${groupToken(ctx.chat.id)}`)),
      reply_parameters: { message_id: ctx.message!.message_id, allow_sending_without_reply: true },
    });
  });

  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private") {
      await sendGroupWelcome(ctx.chat.id);
      return;
    }
    if (ctx.match === "app") {
      const url = miniAppUrl();
      await ctx.reply("Tap below to open Escrow.", url ? { reply_markup: new InlineKeyboard().webApp(OPEN_ESCROW_BUTTON, url) } : {});
      return;
    }
    await ctx.reply(HELP_DM, { parse_mode: "HTML" });
    const user = await prisma.user.findUnique({ where: { tgId: BigInt(ctx.from!.id) } });
    if (ctx.match === "setbank" || !hasPayoutBank(user)) {
      if (user?.isBanned) return;
      await promptBankSetup(ctx);
    }
  });

  bot.callbackQuery("setbank:chat", async (ctx) => {
    await ctx.answerCallbackQuery();
    if (ctx.chat?.type !== "private") return;
    await ctx.conversation.exit("setbank");
    await ctx.conversation.enter("setbank");
  });

  bot.command("help", async (ctx) => {
    if (ctx.chat.type === "private") {
      const extra = (await getAdminAccess(ctx.from?.id))
        ? "\n\n<b>Admin</b>\n/admin — dashboard + Admin Panel\n/activedeals /deal /resolve_release /resolve_refund /settle /banks /setfee /setlimits /pause /unpause /ban /unban /broadcast"
        : "";
      await ctx.reply(HELP_DM + extra, { parse_mode: "HTML" });
      return;
    }
    const s = await getSettings();
    await ctx.reply(
      `${GROUP_WELCOME}\n\nFee: ${escapeHtml(s.feePercent)}% · Limits: ${formatNaira(s.minKobo)} – ${formatNaira(s.maxKobo)}${s.paused ? "\n⏸ New deals are currently paused." : ""}`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard()
        .url("🛡 Client (Carry OS)", await appLink(groupToken(ctx.chat.id)))
        .row()
        .url("🏷 Post Service & Rate (Seller/OS)", await appLink(`post_service_${groupToken(ctx.chat.id)}`)) },
    );
  });

  bot.command("setbank", async (ctx) => {
    if (ctx.chat.type !== "private") {
      await ctx.reply("Set your payout bank privately in the Escrow app:", {
        reply_markup: new InlineKeyboard().url("🏦 Payout bank", await appLink("bank")),
      });
      return;
    }
    const user = await prisma.user.findUnique({ where: { tgId: BigInt(ctx.from!.id) } });
    if (user?.isBanned) {
      await ctx.reply("🚫 Your account is restricted.");
      return;
    }
    const open = await prisma.deal.count({
      where: { sellerTgId: BigInt(ctx.from!.id), status: { in: ["RELEASING"] } },
    });
    if (open > 0) {
      await ctx.reply("A payout to your current account is in progress. Please wait until it completes before changing banks.");
      return;
    }
    await promptBankSetup(ctx);
  });

  bot.command("profile", async (ctx) => {
    const user = await prisma.user.findUnique({ where: { tgId: BigInt(ctx.from!.id) } });
    const text = hasPayoutBank(user)
      ? `👤 <b>Your profile</b>\nTelegram ID: <code>${user!.tgId}</code>\nUsername: ${user!.username ? "@" + escapeHtml(user!.username) : "—"}\nPayout bank: ${escapeHtml(user!.bankName ?? "")}\nAccount: ${maskAccount(user!.accountNumber)}\nName: ${escapeHtml(user!.accountName ?? "")}${user!.isBanned ? "\n\n🚫 Restricted" : ""}\n\nChange it with /setbank.`
      : "You haven't registered a payout bank yet. Run /setbank in DM.";
    if (ctx.chat.type === "private") await ctx.reply(text, { parse_mode: "HTML" });
    else await ctx.reply("Your profile is private — DM me /profile.");
  });

  bot.inlineQuery(/.*/, async (ctx) => {
    const buyerLink = await appLink("new");
    const sellerLink = await appLink("post_service");
    await ctx.answerInlineQuery([
      {
        type: "article",
        id: "buyer-escrow",
        title: "🛡 Client (Carry OS)",
        description: "Open the buyer/client escrow flow",
        input_message_content: { message_text: "🛡 Client (Carry OS)\nOpen the Escrow Mini App to create a protected deal.", parse_mode: "HTML" },
        reply_markup: new InlineKeyboard().url("Open Escrow as Client", buyerLink),
      },
      {
        type: "article",
        id: "seller-offer",
        title: "🏷 Post Service & Rate (Seller/OS)",
        description: "Open the seller/service listing flow",
        input_message_content: { message_text: "🏷 Post Service & Rate (Seller/OS)\nOpen the Escrow Mini App to post a service offer.", parse_mode: "HTML" },
        reply_markup: new InlineKeyboard().url("Post Service & Rate", sellerLink),
      },
    ], { cache_time: 30 });
  });

  bot.use(groupHandlers);
  bot.use(adminHandlers);

  // ---- errors ----
  bot.catch(handleBotError);

  return bot;
}

export async function registerCommands(): Promise<void> {
  // Default menu button for private chats opens the Mini App.
  const menuUrl = miniAppUrl();
  await bot.api
    .setChatMenuButton({ menu_button: menuUrl ? { type: "web_app", text: "Open Escrow", web_app: { url: menuUrl } } : { type: "commands" } })
    .catch((err) => logger.warn({ err }, "setChatMenuButton failed"));
  // Mini App first: no "/" command list next to the message box, in groups or private chats.
  // In private chats the menu button (above) opens the app; in groups the persistent two-button keyboard
  // button does. Typed commands like /escrow, /setbank and /help still work for anyone who uses them.
  // (An empty scope falls back to the default scope, so the default list is cleared too.)
  for (const scope of [{ type: "all_group_chats" }, { type: "all_chat_administrators" }, { type: "all_private_chats" }, { type: "default" }] as const) {
    await bot.api.deleteMyCommands({ scope }).catch((err) => logger.warn({ err, scope: scope.type }, "deleteMyCommands failed"));
  }
  // Owners also see the admin commands in their private chat with the bot.
  for (const ownerId of env.ADMIN_TG_IDS) {
    await bot.api
      .setMyCommands(
        [
          { command: "admin", description: "Admin dashboard + Admin Panel" },
          { command: "settle", description: "Mark a payout/refund as sent: ESC-1234 ref" },
          { command: "deal", description: "Inspect a deal: ESC-1234" },
          { command: "resolve_release", description: "Resolve dispute for seller" },
          { command: "resolve_refund", description: "Resolve dispute for buyer" },
          { command: "mydeals", description: "Your own deals" },
          { command: "setbank", description: "Set your payout bank account" },
          { command: "help", description: "Help" },
        ],
        { scope: { type: "chat", chat_id: Number(ownerId) } },
      )
      .catch(() => undefined); // fails until the owner has started a chat with the bot
  }
}
