import { conversations, createConversation } from "@grammyjs/conversations";
import { sequentialize } from "@grammyjs/runner";
import { BotError, GrammyError, HttpError, InlineKeyboard } from "grammy";
import { env } from "../config/env";
import { prisma } from "../db/prisma";
import { getAdminAccess } from "../services/admins";
import { EscrowError, hasPayoutBank } from "../services/escrow";
import { getSettings } from "../services/settings";
import { escapeHtml, formatNaira, maskAccount } from "../utils/format";
import { logger } from "../utils/logger";
import { bot, botUsername, miniAppUrl, type BotContext, type ConvContext } from "./context";
import { setBankConversation } from "./conversations/onboarding";
import { adminHandlers } from "./handlers/admin";
import { groupHandlers } from "./handlers/group";
import { upsertTelegramUser } from "./users";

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
  "<b>Sellers:</b> register your payout bank here with /setbank.",
  "<b>Buyers:</b> in a group, run <code>/escrow @seller 25000 what you're buying</code>.",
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
    if (active && ctx.myChatMember.old_chat_member.status !== "administrator" && ctx.myChatMember.old_chat_member.status !== "member") {
      await ctx.reply(
        "👋 Thanks for adding me! Buyers can start a protected deal with:\n<code>/escrow @seller &lt;amount&gt; &lt;terms&gt;</code>\nSellers: DM me first and run /setbank to register a payout account.",
        { parse_mode: "HTML" },
      ).catch(() => undefined);
    }
  });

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
  bot.command("start", async (ctx) => {
    if (ctx.chat.type !== "private") {
      await ctx.reply(`DM me to register: https://t.me/${await botUsername()}?start=setbank`);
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
      `🛡 <b>Escrow in this group</b>\n<code>/escrow @seller &lt;amount&gt; &lt;terms&gt;</code> — start a protected deal\n/mydeals — your deals\n\nFee: ${escapeHtml(s.feePercent)}% · Limits: ${formatNaira(s.minKobo)} – ${formatNaira(s.maxKobo)}${s.paused ? "\n⏸ New deals are currently paused." : ""}`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().url("🏦 Register (DM)", `https://t.me/${await botUsername()}?start=setbank`) },
    );
  });

  bot.command("setbank", async (ctx) => {
    if (ctx.chat.type !== "private") {
      await ctx.reply("For your privacy, set your bank details in DM.", {
        reply_markup: new InlineKeyboard().url("🏦 Open DM", `https://t.me/${await botUsername()}?start=setbank`),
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

  bot.use(groupHandlers);
  bot.use(adminHandlers);

  // ---- errors ----
  bot.catch(async (err: BotError<BotContext>) => {
    const ctx = err.ctx;
    const e = err.error;
    if (e instanceof EscrowError) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: e.message.slice(0, 200), show_alert: true }).catch(() => undefined);
      else await ctx.reply(`⚠️ ${escapeHtml(e.message)}`, { parse_mode: "HTML" }).catch(() => undefined);
      return;
    }
    if (e instanceof GrammyError) logger.error({ description: e.description, update: ctx.update.update_id }, "Telegram API error");
    else if (e instanceof HttpError) logger.error({ err: e.error }, "Could not contact Telegram");
    else logger.error({ err: e, update: ctx.update.update_id }, "Unhandled bot error");
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Something went wrong. Please try again." }).catch(() => undefined);
    else if (ctx.message) await ctx.reply("⚠️ Something went wrong. Please try again shortly.").catch(() => undefined);
  });

  return bot;
}

export async function registerCommands(): Promise<void> {
  // Default menu button for private chats opens the Mini App.
  const menuUrl = miniAppUrl();
  await bot.api
    .setChatMenuButton({ menu_button: menuUrl ? { type: "web_app", text: "Escrow", web_app: { url: menuUrl } } : { type: "commands" } })
    .catch((err) => logger.warn({ err }, "setChatMenuButton failed"));
  await bot.api.setMyCommands(
    [
      { command: "start", description: "Register / how escrow works" },
      { command: "setbank", description: "Set your payout bank account" },
      { command: "profile", description: "View your registered details" },
      { command: "mydeals", description: "Your active and recent deals" },
      { command: "dispute", description: "Add details to a dispute" },
      { command: "help", description: "Help" },
    ],
    { scope: { type: "all_private_chats" } },
  );
  await bot.api.setMyCommands(
    [
      { command: "escrow", description: "Start a deal: @seller amount terms" },
      { command: "mydeals", description: "Your active and recent deals" },
      { command: "activedeals", description: "Open deals in this group (admins)" },
      { command: "help", description: "How escrow works here" },
    ],
    { scope: { type: "all_group_chats" } },
  );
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
