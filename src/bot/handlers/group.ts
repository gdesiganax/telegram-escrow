import { Composer, InlineKeyboard } from "grammy";
import type { MessageEntity, User as TgUser } from "grammy/types";
import type { FeePayer, User } from "@prisma/client";
import { prisma } from "../../db/prisma";
import * as escrow from "../../services/escrow";
import { EscrowError } from "../../services/escrow";
import { escapeHtml, formatNaira, nairaToKobo } from "../../utils/format";
import { logger } from "../../utils/logger";
import { dm, feePayerLabel, renderDealCard, statusLabel, updateGroupCard } from "../cards";
import { botUsername, miniAppUrl, type BotContext } from "../context";
import { alertDispute, alertPayoutDue } from "../notify";
import { upsertTelegramUser } from "../users";

export const groupHandlers = new Composer<BotContext>();

const ESCROW_USAGE =
  "Usage: <code>/escrow @seller &lt;amount_naira&gt; &lt;terms&gt;</code>\n" +
  "Example: <code>/escrow @jane 25000 iPhone 12 charger, delivered by Friday</code>\n" +
  "Optional: add <code>fee=seller</code> or <code>fee=split</code> (default: buyer pays the fee).\n" +
  "Tip: you can also reply to the seller's message with <code>/escrow &lt;amount&gt; &lt;terms&gt;</code>.";

async function registerLink(): Promise<string> {
  return `https://t.me/${await botUsername()}?start=setbank`;
}

/** Works out who the seller is from a reply, a text_mention, or an @username. */
async function resolveSeller(ctx: BotContext, tokens: string[]): Promise<{ seller: User | null; sellerHint: string; rest: string[] }> {
  const msg = ctx.message!;
  const replyFrom = msg.reply_to_message?.from;
  if (replyFrom && !replyFrom.is_bot && replyFrom.id !== ctx.from!.id) {
    const seller = await upsertTelegramUser(replyFrom);
    return { seller, sellerHint: replyFrom.username ? `@${replyFrom.username}` : replyFrom.first_name, rest: tokens };
  }

  const entities: MessageEntity[] = msg.entities ?? [];
  const textMention = entities.find((e): e is MessageEntity.TextMentionMessageEntity => e.type === "text_mention");
  if (textMention) {
    const u: TgUser = textMention.user;
    const seller = await upsertTelegramUser(u);
    const mentionText = msg.text!.slice(textMention.offset, textMention.offset + textMention.length);
    // Remove the mention words from the token list.
    const mentionTokens = mentionText.split(/\s+/);
    const rest = [...tokens];
    for (const t of mentionTokens) {
      const i = rest.indexOf(t);
      if (i >= 0) rest.splice(i, 1);
    }
    return { seller, sellerHint: u.first_name, rest };
  }

  const first = tokens[0];
  if (first?.startsWith("@") && first.length > 1) {
    const username = first.slice(1);
    const seller = await prisma.user.findFirst({ where: { username } });
    return { seller, sellerHint: first, rest: tokens.slice(1) };
  }
  return { seller: null, sellerHint: "", rest: tokens };
}

/** Buttons for the buyer's payment DM: the Paystack checkout link, plus the Mini App deal screen. */
function paymentMarkup(dealId: string, checkoutUrl: string | null, amount: string): { reply_markup: InlineKeyboard } | Record<string, never> {
  const kb = new InlineKeyboard();
  if (checkoutUrl) kb.url(`💳 Pay ${amount} with Paystack`, checkoutUrl).row();
  const app = miniAppUrl(`deal_${dealId}`);
  if (app) kb.webApp("📱 Open Deal Screen", app);
  return kb.inline_keyboard.flat().length ? { reply_markup: kb } : {};
}

groupHandlers.command("escrow", async (ctx) => {
  if (ctx.chat.type === "private") {
    await ctx.reply("Use /escrow inside the Telegram group where you are trading.");
    return;
  }
  const buyer = await upsertTelegramUser(ctx.from!);
  const rawTokens = ctx.match.trim().split(/\s+/).filter(Boolean);

  let feePayer: FeePayer = "BUYER";
  const tokens = rawTokens.filter((t) => {
    const m = /^fee=(buyer|seller|split)$/i.exec(t);
    if (m) feePayer = m[1]!.toUpperCase() as FeePayer;
    return !m;
  });

  const { seller, sellerHint, rest } = await resolveSeller(ctx, tokens);
  if (!sellerHint) {
    await ctx.reply(ESCROW_USAGE, { parse_mode: "HTML" });
    return;
  }
  const link = await registerLink();
  if (!seller) {
    await ctx.reply(
      `I don't know ${escapeHtml(sellerHint)} yet. ${escapeHtml(sellerHint)}, please open a DM with me and register your payout bank, then the buyer can retry.`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().url("🏦 Register payout bank", link) },
    );
    return;
  }

  const amountKobo = rest[0] ? nairaToKobo(rest[0]) : null;
  const terms = rest.slice(1).join(" ");
  if (!amountKobo || !terms) {
    await ctx.reply(ESCROW_USAGE, { parse_mode: "HTML" });
    return;
  }

  try {
    const deal = await escrow.createDeal({
      groupChatId: BigInt(ctx.chat.id),
      buyer,
      seller,
      amountKobo,
      terms,
      feePayer,
    });
    const { text, keyboard } = await renderDealCard(deal);
    const sellerMention = seller.username
      ? `@${escapeHtml(seller.username)}`
      : `<a href="tg://user?id=${seller.tgId}">${escapeHtml(seller.firstName)}</a>`;
    const card = await ctx.reply(`${text}\n\n👉 ${sellerMention}, please review and accept or decline.`, {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
    await escrow.setGroupMessageId(deal.id, card.message_id);
    logger.info({ dealId: deal.id, shortCode: deal.shortCode, fee: feePayerLabel(feePayer) }, "Deal created");
  } catch (err) {
    if (err instanceof EscrowError && err.message === "SELLER_NOT_REGISTERED") {
      await ctx.reply(
        `${escapeHtml(sellerHint)} has not registered a payout bank account yet. Please DM me to set it up, then the buyer can run /escrow again.`,
        { parse_mode: "HTML", reply_markup: new InlineKeyboard().url("🏦 Register payout bank", link) },
      );
      return;
    }
    throw err;
  }
});

groupHandlers.command("mydeals", async (ctx) => {
  const me = BigInt(ctx.from!.id);
  const deals = await escrow.listUserDeals(me);
  if (deals.length === 0) {
    await ctx.reply("You have no escrow deals yet.");
    return;
  }
  const lines = deals.map((d) => {
    const role = d.buyerTgId === me ? "[BUYER]" : "[SELLER]";
    const active = escrow.ACTIVE_STATUSES.includes(d.status) ? "🟢" : "⚪️";
    return `${active} <code>${d.shortCode}</code> ${role} ${formatNaira(d.amountKobo)} — <b>${statusLabel(d.status)}</b>\n    ${escapeHtml(d.terms.slice(0, 60))}`;
  });
  const text = `📋 <b>Your deals</b> (🟢 active, ⚪️ closed)\n\n${lines.join("\n")}`;
  // In groups, keep it private when possible.
  if (ctx.chat.type !== "private") {
    const sent = await dm(me, text);
    await ctx.reply(sent ? "📬 I've sent your deals to you in DM." : text, { parse_mode: "HTML" });
    return;
  }
  await ctx.reply(text, { parse_mode: "HTML" });
});

/** `/dispute <code> <details>` — add details to a dispute (DM or group). */
groupHandlers.command("dispute", async (ctx) => {
  const [code, ...reasonParts] = ctx.match.trim().split(/\s+/);
  const reason = reasonParts.join(" ").trim();
  if (!code || !reason) {
    await ctx.reply("Usage: /dispute ESC-1234 &lt;what went wrong&gt;", { parse_mode: "HTML" });
    return;
  }
  const deal = await escrow.addDisputeReason(code, BigInt(ctx.from!.id), reason);
  await updateGroupCard(deal);
  await alertDispute(deal);
  await ctx.reply("📝 Dispute details recorded and sent to the admins.");
});

// ---------------------------------------------------------------------------
// Inline button callbacks
// ---------------------------------------------------------------------------

groupHandlers.callbackQuery(/^(acc|dec|pay|can|dis|dlv|rel|relok|relno):(ESC-[A-Z0-9]+)$/, async (ctx) => {
  const [, action, code] = ctx.match as RegExpMatchArray as [string, string, string];
  const actor = BigInt(ctx.from.id);
  const actorUser = await upsertTelegramUser(ctx.from);
  if (actorUser.isBanned && action !== "rel" && action !== "relok" && action !== "pay") {
    await ctx.answerCallbackQuery({ text: "🚫 Your account is restricted from escrow actions.", show_alert: true });
    return;
  }

  try {
    switch (action) {
      case "acc": {
        await ctx.answerCallbackQuery({ text: "Accepting…" });
        const deal = await escrow.acceptDeal(code, actor);
        await updateGroupCard(deal);
        const total = formatNaira(escrow.feeBreakdown(deal).buyerPaysKobo);
        await dm(
          deal.buyerTgId,
          `✅ The seller accepted <b>${deal.shortCode}</b>.\nPay <b>${total}</b> securely with Paystack (card, bank transfer or USSD). The money is held in escrow until you release it.`,
          paymentMarkup(deal.id, deal.checkoutUrl, total),
        );
        return;
      }
      case "dec": {
        const deal = await escrow.declineDeal(code, actor);
        await updateGroupCard(deal);
        await ctx.answerCallbackQuery({ text: "Deal cancelled." });
        return;
      }
      case "pay": {
        const deal = await escrow.getDealByCode(code);
        if (deal.buyerTgId !== actor) {
          await ctx.answerCallbackQuery({ text: "Only the buyer on this deal can view payment details.", show_alert: true });
          return;
        }
        if (deal.status !== "AWAITING_PAYMENT") {
          await ctx.answerCallbackQuery({ text: `Deal is ${statusLabel(deal.status)}; no payment is expected now.`, show_alert: true });
          return;
        }
        const { url, outstandingKobo } = await escrow.ensureCheckout(code);
        const amount = formatNaira(outstandingKobo);
        const sent = await dm(
          actor,
          [
            `💳 <b>Pay for ${deal.shortCode}</b>`,
            "",
            `Amount: <b>${amount}</b>`,
            `For: ${escapeHtml(deal.terms.slice(0, 200))}`,
            "",
            "Tap the button below to pay on Paystack's secure page (card, bank transfer or USSD).",
            "The group card updates to FUNDED automatically once Paystack confirms your payment.",
          ].join("\n"),
          paymentMarkup(deal.id, url, amount),
        );
        await ctx.answerCallbackQuery(
          sent
            ? { text: "📬 Your payment link has been sent to you in DM." }
            : { text: `Please open a private chat with me first (tap my name → Start), then tap Pay Now again.`, show_alert: true },
        );
        return;
      }
      case "can": {
        const deal = await escrow.cancelDeal(code, actor);
        await updateGroupCard(deal);
        await ctx.answerCallbackQuery({ text: "Deal cancelled." });
        return;
      }
      case "dis": {
        const deal = await escrow.raiseDispute(code, actor);
        await updateGroupCard(deal);
        await ctx.answerCallbackQuery({ text: "🚨 Dispute raised. Funds are frozen and admins notified.", show_alert: true });
        await dm(
          actor,
          `🚨 Dispute opened on <b>${deal.shortCode}</b>.\nPlease describe what went wrong by sending:\n<code>/dispute ${deal.shortCode} your explanation here</code>`,
        );
        const other = deal.buyerTgId === actor ? deal.sellerTgId : deal.buyerTgId;
        await dm(other, `🚨 A dispute was opened on <b>${deal.shortCode}</b>. An admin will contact you. You can add your side with <code>/dispute ${deal.shortCode} ...</code>`);
        await alertDispute(deal);
        return;
      }
      case "dlv": {
        const deal = await escrow.markDelivered(code, actor);
        await updateGroupCard(deal);
        await ctx.answerCallbackQuery({ text: "Marked as delivered. The buyer has been notified." });
        await dm(
          deal.buyerTgId,
          `📦 The seller marked <b>${deal.shortCode}</b> as delivered. If you have received everything as agreed, tap “💸 Release Funds” on the group card. If not, tap “🚨 Raise Dispute”.`,
        );
        return;
      }
      case "rel": {
        const deal = await escrow.assertCanRelease(code, actor);
        await updateGroupCard(deal, { confirmRelease: true });
        await ctx.answerCallbackQuery({
          text: `Release ${formatNaira(escrow.feeBreakdown(deal).sellerReceivesKobo)} to the seller? This cannot be undone. Tap “Confirm Release” to proceed.`,
          show_alert: true,
        });
        return;
      }
      case "relno": {
        const deal = await escrow.getDealByCode(code);
        if (deal.buyerTgId !== actor) {
          await ctx.answerCallbackQuery({ text: "Only the buyer can do that." });
          return;
        }
        await updateGroupCard(deal);
        await ctx.answerCallbackQuery({ text: "Release cancelled." });
        return;
      }
      case "relok": {
        await ctx.answerCallbackQuery({ text: "Releasing funds…" });
        const deal = await escrow.releaseFunds(code, actor);
        await updateGroupCard(deal);
        await dm(deal.sellerTgId, `💸 The buyer released <b>${deal.shortCode}</b>. Your payout of <b>${formatNaira(deal.payoutKobo ?? 0n)}</b> is being processed to your registered bank account.`);
        await alertPayoutDue(deal);
        return;
      }
    }
  } catch (err) {
    if (err instanceof EscrowError) {
      await ctx.answerCallbackQuery({ text: err.message.slice(0, 200), show_alert: true }).catch(async () => {
        // Callback already answered (e.g. long-running accept/release) — reply in chat instead.
        await ctx.reply(`⚠️ ${escapeHtml(err.message)}`, { parse_mode: "HTML" }).catch(() => undefined);
      });
      // Restore the card if a confirmation keyboard was showing.
      if (action === "relok" || action === "rel") {
        const d = await prisma.deal.findUnique({ where: { shortCode: code } });
        if (d) await updateGroupCard(d);
      }
      return;
    }
    throw err;
  }
});
