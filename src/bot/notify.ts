import { InlineKeyboard } from "grammy";
import type { Deal } from "@prisma/client";
import { prisma } from "../db/prisma";
import { feeBreakdown, getParties, type ChargeOutcome, type RefundOutcome } from "../services/escrow";
import { escapeHtml, formatNaira, userLabel } from "../utils/format";
import { logger } from "../utils/logger";
import { chunkMessage, dm, formatEvents, notifyAdmins, postToGroup, renderDealCard, updateGroupCard } from "./cards";
import { miniAppUrl } from "./context";

async function safe(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.error({ err }, `Notification failed: ${label}`);
  }
}

/** "Open in Admin Panel" button for admin DMs (web_app buttons work in private chats). */
function adminDealButton(deal: Deal): { reply_markup: InlineKeyboard } | Record<string, never> {
  const url = miniAppUrl(`deal_${deal.id}`);
  return url ? { reply_markup: new InlineKeyboard().webApp("🛠 Open in Admin Panel", url) } : {};
}

export async function onChargeOutcome(outcome: ChargeOutcome): Promise<void> {
  switch (outcome.kind) {
    case "DUPLICATE":
    case "FOREIGN":
      return;
    case "UNMATCHED":
      await notifyAdmins(
        `⚠️ <b>Unmatched escrow payment</b>\nAmount: ${formatNaira(outcome.amountKobo)}\nReference: <code>${escapeHtml(outcome.reference)}</code>\nNo deal matches it. Check the Paystack dashboard.`,
        "payouts",
      );
      return;
    case "UNDERPAID": {
      const { deal, paidKobo, outstandingKobo } = outcome;
      await safe("underpaid card", () => updateGroupCard(deal));
      await dm(
        deal.buyerTgId,
        `⚠️ <b>${deal.shortCode}: partial payment received</b>\nReceived ${formatNaira(paidKobo)} (total ${formatNaira(deal.amountPaidKobo)}).\nPlease pay the outstanding <b>${formatNaira(outstandingKobo)}</b>: tap “💳 Pay Now” on the group card for a new payment link.`,
      );
      await notifyAdmins(`⚠️ <b>UNDERPAID</b> ${deal.shortCode}\nPaid so far ${formatNaira(deal.amountPaidKobo)}, outstanding ${formatNaira(outstandingKobo)}.`, "deals");
      return;
    }
    case "LATE_PAYMENT": {
      const { deal, paidKobo } = outcome;
      await safe("late card", () => updateGroupCard(deal));
      await notifyAdmins(
        `⚠️ <b>Payment on a deal that wasn't expecting one</b>: ${deal.shortCode} (now ${deal.status})\nReceived ${formatNaira(paidKobo)}; total paid ${formatNaira(deal.amountPaidKobo)}.${deal.status === "DISPUTED" ? "\nThe deal was moved to DISPUTED so you can refund the buyer." : ""}`,
        "deals",
        adminDealButton(deal),
      );
      return;
    }
    case "FUNDED": {
      const { deal, overpaidKobo } = outcome;
      await safe("funded card", () => updateGroupCard(deal));
      await postToGroup(deal, `✅ <b>${deal.shortCode} is FUNDED.</b> The seller may now deliver.`);
      await dm(deal.sellerTgId, `✅ <b>${deal.shortCode} is funded.</b> ${formatNaira(deal.amountKobo)} is held in escrow. Deliver as agreed, then tap “📦 Mark Delivered” on the group card.`);
      await dm(deal.buyerTgId, `✅ Payment received for <b>${deal.shortCode}</b>. Only tap “💸 Release Funds” once you have received what you paid for.`);
      if (overpaidKobo > 0n) {
        await notifyAdmins(`ℹ️ <b>Overpayment</b> on ${deal.shortCode}: ${formatNaira(overpaidKobo)} above the expected total.`, "payouts");
      }
      return;
    }
  }
}

export async function onRefundOutcome(outcome: RefundOutcome): Promise<void> {
  switch (outcome.kind) {
    case "REFUNDED":
      await onSettled(outcome.deal);
      return;
    case "REFUND_FAILED":
      await safe("refund failed card", () => updateGroupCard(outcome.deal));
      await notifyAdmins(
        `🔴 <b>Paystack refund failed</b> for ${outcome.deal.shortCode} (${formatNaira(outcome.deal.payoutKobo ?? 0n)}).\nRefund the buyer manually, then mark it refunded in the Admin Panel.`,
        "payouts",
        adminDealButton(outcome.deal),
      );
      return;
    default:
      return;
  }
}

/** Tells payout admins that money must now be sent (seller payout or buyer refund). */
export async function alertPayoutDue(deal: Deal): Promise<void> {
  const { buyer, seller } = await getParties(deal);
  const amount = formatNaira(deal.payoutKobo ?? 0n);
  const text =
    deal.status === "RELEASING"
      ? [
          `💰 <b>Payout due — ${deal.shortCode}</b>`,
          `Pay <b>${amount}</b> to the seller ${userLabel(seller?.username, deal.sellerTgId, seller?.firstName)}:`,
          `Bank: <b>${escapeHtml(seller?.bankName ?? "—")}</b>`,
          `Account: <code>${escapeHtml(seller?.accountNumber ?? "—")}</code>`,
          `Name: <b>${escapeHtml(seller?.accountName ?? "—")}</b>`,
          "",
          `After sending it, tap “Mark seller paid” in the Admin Panel (or send /settle ${deal.shortCode} &lt;transfer ref&gt;).`,
        ].join("\n")
      : [
          `↩️ <b>Refund due — ${deal.shortCode}</b>`,
          `Refund <b>${amount}</b> to the buyer ${userLabel(buyer?.username, deal.buyerTgId, buyer?.firstName)}.`,
          "In the Admin Panel you can refund through Paystack (back to the buyer's card or bank), or pay them manually and mark it refunded.",
        ].join("\n");
  await notifyAdmins(text, "payouts", adminDealButton(deal));
}

/** Announces a completed settlement to the group and the party who received the money. */
export async function onSettled(deal: Deal): Promise<void> {
  await safe("settled card", () => updateGroupCard(deal));
  const amount = formatNaira(deal.payoutKobo ?? 0n);
  const ref = deal.settlementNote ? `\nRef: <code>${escapeHtml(deal.settlementNote)}</code>` : "";
  if (deal.status === "RELEASED") {
    await postToGroup(deal, `💸 <b>${deal.shortCode} completed.</b> The seller has been paid.`);
    await dm(deal.sellerTgId, `💸 <b>Payout sent</b> for ${deal.shortCode}: ${amount}${ref}\nPlease check your bank account.`);
    await dm(deal.buyerTgId, `✅ <b>${deal.shortCode} is complete.</b> The seller has been paid. Thanks for using escrow!`);
  } else if (deal.status === "REFUNDED") {
    await postToGroup(deal, `↩️ <b>${deal.shortCode} refunded</b> to the buyer.`);
    await dm(deal.buyerTgId, `↩️ <b>Refund sent</b> for ${deal.shortCode}: ${amount}${ref}`);
  }
}

export async function alertDispute(deal: Deal): Promise<void> {
  const { buyer, seller } = await getParties(deal);
  const events = await prisma.dealEvent.findMany({ where: { dealId: deal.id }, orderBy: { createdAt: "asc" } });
  const f = feeBreakdown(deal);
  const { text } = await renderDealCard(deal);
  const raisedBy = deal.disputedByTgId === deal.buyerTgId ? "BUYER" : deal.disputedByTgId === deal.sellerTgId ? "SELLER" : "ADMIN/SYSTEM";
  const message = [
    `🚨 <b>DISPUTE</b> on ${deal.shortCode} (raised by ${raisedBy})`,
    `Buyer: ${userLabel(buyer?.username, deal.buyerTgId, buyer?.firstName)}`,
    `Seller: ${userLabel(seller?.username, deal.sellerTgId, seller?.firstName)}`,
    `Paid in: ${formatNaira(deal.amountPaidKobo)} / expected ${formatNaira(f.buyerPaysKobo)}`,
    "",
    text,
    "",
    "<b>History</b>",
    formatEvents(events, 15),
    "",
    `Resolve it in the Admin Panel, or with /resolve_release ${deal.shortCode} or /resolve_refund ${deal.shortCode}`,
  ].join("\n");
  const chunks = chunkMessage(message);
  for (let i = 0; i < chunks.length; i++) {
    await notifyAdmins(chunks[i]!, "deals", i === chunks.length - 1 ? adminDealButton(deal) : {});
  }
}
