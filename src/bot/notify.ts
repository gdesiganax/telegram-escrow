import type { Deal } from "@prisma/client";
import { prisma } from "../db/prisma";
import { feeBreakdown, getParties, type ChargeOutcome, type TransferOutcome } from "../services/escrow";
import { escapeHtml, formatNaira, userLabel } from "../utils/format";
import { logger } from "../utils/logger";
import { chunkMessage, dm, formatEvents, notifyAdmins, postToGroup, renderDealCard, updateGroupCard } from "./cards";

async function safe(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.error({ err }, `Notification failed: ${label}`);
  }
}

export async function onChargeOutcome(outcome: ChargeOutcome): Promise<void> {
  switch (outcome.kind) {
    case "DUPLICATE":
      return;
    case "UNMATCHED":
      await notifyAdmins(
        `⚠️ <b>Unmatched payment</b>\nAmount: ${formatNaira(outcome.amountKobo)}\nVirtual account: <code>${escapeHtml(outcome.accountNumber ?? "unknown")}</code>\nNo deal matches this account. Check the Paystack dashboard.`,
      );
      return;
    case "UNDERPAID": {
      const { deal, paidKobo, outstandingKobo } = outcome;
      await safe("underpaid card", () => updateGroupCard(deal));
      await dm(
        deal.buyerTgId,
        `⚠️ <b>${deal.shortCode}: partial payment received</b>\nReceived ${formatNaira(paidKobo)} (total ${formatNaira(deal.amountPaidKobo)}).\nPlease transfer the outstanding <b>${formatNaira(outstandingKobo)}</b> to the same account to fund the deal.`,
      );
      await notifyAdmins(
        `⚠️ <b>UNDERPAID</b> ${deal.shortCode}\nPaid so far ${formatNaira(deal.amountPaidKobo)}, outstanding ${formatNaira(outstandingKobo)}.`,
      );
      return;
    }
    case "LATE_PAYMENT": {
      const { deal, paidKobo } = outcome;
      await safe("late card", () => updateGroupCard(deal));
      await notifyAdmins(
        `⚠️ <b>Payment on non-pending deal</b> ${deal.shortCode} (now ${deal.status})\nReceived ${formatNaira(paidKobo)}; total paid ${formatNaira(deal.amountPaidKobo)}.\n${deal.status === "DISPUTED" ? "Deal moved to DISPUTED — use /resolve_refund or /resolve_release." : "Review with /deal " + deal.shortCode}`,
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
        await notifyAdmins(`ℹ️ <b>Overpayment</b> on ${deal.shortCode}: ${formatNaira(overpaidKobo)} above the expected total.`);
      }
      return;
    }
  }
}

export async function onTransferOutcome(outcome: TransferOutcome): Promise<void> {
  switch (outcome.kind) {
    case "DUPLICATE":
      return;
    case "UNMATCHED":
      logger.info({ reference: outcome.reference }, "Transfer event for unknown reference (not an escrow payout)");
      return;
    case "IGNORED":
      return;
    case "RELEASED": {
      const { deal } = outcome;
      await safe("released card", () => updateGroupCard(deal));
      await postToGroup(deal, `💸 <b>${deal.shortCode} completed.</b> ${formatNaira(deal.payoutKobo ?? 0n)} has been paid out to the seller.`);
      await dm(deal.sellerTgId, `💸 <b>Payout sent</b> for ${deal.shortCode}: ${formatNaira(deal.payoutKobo ?? 0n)}\nRef: <code>${escapeHtml(deal.payoutReference ?? "")}</code>`);
      return;
    }
    case "REFUNDED": {
      const { deal } = outcome;
      await safe("refunded card", () => updateGroupCard(deal));
      await postToGroup(deal, `↩️ <b>${deal.shortCode} refunded</b> to the buyer.`);
      await dm(deal.buyerTgId, `↩️ <b>Refund sent</b> for ${deal.shortCode}: ${formatNaira(deal.payoutKobo ?? 0n)}\nRef: <code>${escapeHtml(deal.payoutReference ?? "")}</code>`);
      return;
    }
    case "PAYOUT_FAILED": {
      const { deal, event } = outcome;
      await safe("payout failed card", () => updateGroupCard(deal));
      await notifyAdmins(
        `🔴 <b>Payout ${event}</b> for ${deal.shortCode} (${deal.status})\nAmount: ${formatNaira(deal.payoutKobo ?? 0n)}\nRef: <code>${escapeHtml(deal.payoutReference ?? "")}</code>\nFix the recipient/balance then run /retry_payout ${deal.shortCode}`,
      );
      return;
    }
  }
}

/** Alerts admins about a payout that could not be initiated (called right after release/refund). */
export async function alertIfPayoutStuck(deal: Deal): Promise<void> {
  const failed = await prisma.dealEvent.findFirst({
    where: { dealId: deal.id, action: "TRANSFER_INIT_FAILED" },
    orderBy: { createdAt: "desc" },
  });
  const initiated = await prisma.dealEvent.findFirst({
    where: { dealId: deal.id, action: "TRANSFER_INITIATED" },
    orderBy: { createdAt: "desc" },
  });
  if (failed && (!initiated || failed.createdAt >= initiated.createdAt)) {
    await notifyAdmins(
      `🔴 <b>Payout could not be initiated</b> for ${deal.shortCode} (${deal.status})\n<code>${escapeHtml(JSON.stringify(failed.metadata).slice(0, 400))}</code>\nCheck Paystack balance / transfer settings, then /retry_payout ${deal.shortCode}`,
    );
  }
}

export async function alertDispute(deal: Deal): Promise<void> {
  const { buyer, seller } = await getParties(deal);
  const events = await prisma.dealEvent.findMany({ where: { dealId: deal.id }, orderBy: { createdAt: "asc" } });
  const f = feeBreakdown(deal);
  const { text } = await renderDealCard(deal);
  const raisedBy = deal.disputedByTgId === deal.buyerTgId ? "BUYER" : deal.disputedByTgId === deal.sellerTgId ? "SELLER" : "SYSTEM";
  const message = [
      `🚨 <b>DISPUTE RAISED</b> on ${deal.shortCode} by ${raisedBy}`,
      `Group chat: <code>${deal.groupChatId}</code>`,
      `Buyer: ${userLabel(buyer?.username, deal.buyerTgId, buyer?.firstName)}`,
      `Seller: ${userLabel(seller?.username, deal.sellerTgId, seller?.firstName)}`,
      `Paid in: ${formatNaira(deal.amountPaidKobo)} / expected ${formatNaira(f.buyerPaysKobo)}`,
      "",
      text,
      "",
      "<b>History</b>",
      formatEvents(events, 15),
      "",
      `Resolve with /resolve_release ${deal.shortCode} or /resolve_refund ${deal.shortCode} &lt;buyer_account&gt; &lt;bank_code&gt;`,
    ].join("\n");
  for (const chunk of chunkMessage(message)) await notifyAdmins(chunk);
}
