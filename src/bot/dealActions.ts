import { InlineKeyboard } from "grammy";
import type { Deal, User } from "@prisma/client";
import * as escrow from "../services/escrow";
import { escapeHtml, formatNaira } from "../utils/format";
import { logger } from "../utils/logger";
import { bot, miniAppUrl, tgId } from "./context";
import { dm, renderDealCard, updateGroupCard } from "./cards";
import { appLink } from "./links";
import { alertDispute, alertPayoutDue } from "./notify";

/**
 * Deal actions with their notifications. Used by both the group card buttons and the Mini App,
 * so both paths behave identically. Each function throws EscrowError for user-facing problems.
 */

async function quietly(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    logger.error({ err }, `Deal notification failed: ${label}`);
  }
}

/** DM buttons: Paystack checkout + open the deal in the Mini App (web_app buttons work in DMs). */
export function paymentMarkup(dealId: string, checkoutUrl: string | null, amount: string): { reply_markup: InlineKeyboard } | Record<string, never> {
  const kb = new InlineKeyboard();
  if (checkoutUrl) kb.url(`💳 Pay ${amount} with Paystack`, checkoutUrl).row();
  const app = miniAppUrl(`deal_${dealId}`);
  if (app) kb.webApp("📱 Open Deal", app);
  return kb.inline_keyboard.flat().length ? { reply_markup: kb } : {};
}

function openDealMarkup(dealId: string, label = "📱 Open Deal"): { reply_markup: InlineKeyboard } | Record<string, never> {
  const app = miniAppUrl(`deal_${dealId}`);
  return app ? { reply_markup: new InlineKeyboard().webApp(label, app) } : {};
}

/** Posts a new deal's card in its group and tells the seller. */
export async function announceNewDeal(deal: Deal, seller: User): Promise<void> {
  const { text, keyboard } = await renderDealCard(deal);
  const mention = seller.username ? `@${escapeHtml(seller.username)}` : `<a href="tg://user?id=${seller.tgId}">${escapeHtml(seller.firstName)}</a>`;
  try {
    const card = await bot.api.sendMessage(tgId(deal.groupChatId), `${text}\n\n👉 ${mention}, please review and accept or decline.`, {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
    await escrow.setGroupMessageId(deal.id, card.message_id);
  } catch (err) {
    logger.warn({ err, dealId: deal.id }, "Could not post the new deal card in its group");
  }
  await dm(
    seller.tgId,
    `🛡 <b>New escrow deal ${deal.shortCode}</b>\nAmount: <b>${formatNaira(deal.amountKobo)}</b>\nFor: ${escapeHtml(deal.terms.slice(0, 200))}\n\nOpen it to accept or decline.${escrow.hasPayoutBank(seller) ? "" : "\n⚠️ Set up your payout bank in the app before accepting."}`,
    openDealMarkup(deal.id),
  );
}

export async function accept(code: string, actor: bigint): Promise<Deal> {
  const deal = await escrow.acceptDeal(code, actor);
  await quietly("accept", async () => {
    await updateGroupCard(deal);
    const total = formatNaira(escrow.feeBreakdown(deal).buyerPaysKobo);
    await dm(
      deal.buyerTgId,
      `✅ The seller accepted <b>${deal.shortCode}</b>.\nPay <b>${total}</b> securely with Paystack (card, bank transfer or USSD). The money is held in escrow until you release it.`,
      paymentMarkup(deal.id, deal.checkoutUrl, total),
    );
  });
  return deal;
}

export async function decline(code: string, actor: bigint): Promise<Deal> {
  const deal = await escrow.declineDeal(code, actor);
  await quietly("decline", async () => {
    await updateGroupCard(deal);
    const other = deal.buyerTgId === actor ? deal.sellerTgId : deal.buyerTgId;
    await dm(other, `❌ <b>${deal.shortCode}</b> was ${deal.sellerTgId === actor ? "declined by the seller" : "withdrawn by the buyer"}.`);
  });
  return deal;
}

export async function cancel(code: string, actor: bigint): Promise<Deal> {
  const deal = await escrow.cancelDeal(code, actor);
  await quietly("cancel", async () => {
    await updateGroupCard(deal);
    const other = deal.buyerTgId === actor ? deal.sellerTgId : deal.buyerTgId;
    await dm(other, `🚫 <b>${deal.shortCode}</b> was cancelled.`);
  });
  return deal;
}

export async function deliver(code: string, actor: bigint): Promise<Deal> {
  const deal = await escrow.markDelivered(code, actor);
  await quietly("deliver", async () => {
    await updateGroupCard(deal);
    await dm(
      deal.buyerTgId,
      `📦 The seller marked <b>${deal.shortCode}</b> as delivered. If everything is as agreed, release the funds. If not, raise a dispute.`,
      openDealMarkup(deal.id),
    );
  });
  return deal;
}

export async function release(code: string, actor: bigint): Promise<Deal> {
  const deal = await escrow.releaseFunds(code, actor);
  await quietly("release", async () => {
    await updateGroupCard(deal);
    await dm(deal.sellerTgId, `💸 The buyer released <b>${deal.shortCode}</b>. Your payout of <b>${formatNaira(deal.payoutKobo ?? 0n)}</b> is being sent to your bank account.`);
    await alertPayoutDue(deal);
  });
  return deal;
}

export async function dispute(code: string, actor: bigint, reason?: string): Promise<Deal> {
  const deal = await escrow.raiseDispute(code, actor, reason?.trim() || undefined);
  await quietly("dispute", async () => {
    await updateGroupCard(deal);
    const other = deal.buyerTgId === actor ? deal.sellerTgId : deal.buyerTgId;
    await dm(other, `🚨 A dispute was opened on <b>${deal.shortCode}</b>. The money is frozen and an admin will contact you.`, openDealMarkup(deal.id));
    await alertDispute(deal);
  });
  return deal;
}

/** Group link that opens the deal in the Mini App (URL buttons are allowed in groups). */
export async function dealAppLink(dealId: string): Promise<string> {
  return appLink(`deal_${dealId}`);
}
