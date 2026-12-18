import { GrammyError, InlineKeyboard } from "grammy";
import type { Deal, DealEvent, User } from "@prisma/client";
import { adminRecipients, type Permission } from "../services/admins";
import { prisma } from "../db/prisma";
import { feeBreakdown, getParties } from "../services/escrow";
import { escapeHtml, formatDate, formatNaira, userLabel } from "../utils/format";
import { logger } from "../utils/logger";
import { bot, tgId } from "./context";
import { appLink } from "./links";

const STATUS_HEADLINE: Record<Deal["status"], string> = {
  PENDING_ACCEPT: "🕒 PENDING — waiting for the seller to accept",
  AWAITING_PAYMENT: "💳 AWAITING PAYMENT — buyer, tap “Pay Now” to pay securely with Paystack",
  FUNDED: "✅ FUNDED — Seller may deliver",
  DELIVERED: "📦 DELIVERED — buyer, confirm receipt and release funds",
  RELEASING: "⏳ RELEASED BY BUYER — payout to the seller is being processed",
  RELEASED: "💸 RELEASED — seller has been paid",
  DISPUTED: "🚨 DISPUTED — funds frozen, an admin is reviewing",
  REFUNDING: "⏳ REFUND APPROVED — refund to the buyer is being processed",
  REFUNDED: "↩️ REFUNDED — buyer has been refunded",
  CANCELLED: "❌ CANCELLED",
};

export function statusLabel(s: Deal["status"]): string {
  return s.replace(/_/g, " ");
}

function partyLine(role: string, user: User | null, id: bigint): string {
  return `<b>${role}:</b> ${userLabel(user?.username, id, user?.firstName)}`;
}

export function feePayerLabel(p: Deal["feePayer"]): string {
  return p === "BUYER" ? "buyer" : p === "SELLER" ? "seller" : "split 50/50";
}

export async function renderDealCard(deal: Deal, opts: { confirmRelease?: boolean } = {}) {
  const { buyer, seller } = await getParties(deal);
  const f = feeBreakdown(deal);
  const lines = [
    `🛡 <b>ESCROW DEAL ${deal.shortCode}</b>`,
    `<b>Status:</b> ${STATUS_HEADLINE[deal.status]}`,
    "",
    partyLine("Buyer", buyer, deal.buyerTgId),
    partyLine("Seller", seller, deal.sellerTgId),
    "",
    `<b>Amount:</b> ${formatNaira(deal.amountKobo)}`,
    `<b>Escrow fee:</b> ${formatNaira(f.feeKobo)} (paid by ${feePayerLabel(deal.feePayer)})`,
    `<b>Buyer pays:</b> ${formatNaira(f.buyerPaysKobo)}`,
    `<b>Seller receives:</b> ${formatNaira(f.sellerReceivesKobo)}`,
    "",
    `<b>Terms:</b> ${escapeHtml(deal.terms)}`,
  ];

  if (deal.status === "AWAITING_PAYMENT" && deal.amountPaidKobo > 0n) {
    lines.push("", `⚠️ Partial payment received: ${formatNaira(deal.amountPaidKobo)} — outstanding ${formatNaira(f.buyerPaysKobo - deal.amountPaidKobo)}`);
  }
  if (deal.fundedAt) lines.push("", `<b>Funded:</b> ${formatDate(deal.fundedAt)}`);
  if (deal.status === "DISPUTED" && deal.disputeReason) {
    lines.push(`<b>Dispute:</b> ${escapeHtml(deal.disputeReason.slice(0, 500))}`);
  }
  if (deal.status === "REFUNDING" && deal.payoutStatus === "FAILED") {
    lines.push("", "⚠️ The refund was delayed. Admins have been notified.");
  }
  if (deal.status === "RELEASED" || deal.status === "REFUNDED") {
    lines.push(
      "",
      `🧾 <b>Receipt</b>`,
      `${deal.status === "RELEASED" ? "Paid to seller" : "Refunded to buyer"}: ${formatNaira(deal.payoutKobo ?? 0n)}`,
      ...(deal.settlementNote ? [`Ref: <code>${escapeHtml(deal.settlementNote)}</code>`] : []),
      `Completed: ${formatDate(deal.settledAt ?? deal.releasedAt)}`,
    );
  }

  const link = await appLink(`deal_${deal.id}`).catch(() => null);
  return { text: lines.join("\n"), keyboard: dealKeyboard(deal, opts.confirmRelease ?? false, link) };
}

export function dealKeyboard(deal: Deal, confirmRelease: boolean, appUrl: string | null = null): InlineKeyboard | undefined {
  const kb = actionKeyboard(deal, confirmRelease);
  if (!appUrl) return kb;
  // Every card also opens the deal in the Mini App (t.me link: URL buttons are allowed in groups).
  return (kb ? kb.row() : new InlineKeyboard()).url("📱 Open in Escrow App", appUrl);
}

function actionKeyboard(deal: Deal, confirmRelease: boolean): InlineKeyboard | undefined {
  const c = deal.shortCode;
  if (confirmRelease) {
    return new InlineKeyboard().text("✅ Confirm Release", `relok:${c}`).text("↩️ Back", `relno:${c}`);
  }
  switch (deal.status) {
    case "PENDING_ACCEPT":
      return new InlineKeyboard().text("✅ Accept Deal", `acc:${c}`).text("❌ Decline", `dec:${c}`);
    case "AWAITING_PAYMENT":
      return new InlineKeyboard()
        .text("💳 Pay Now (Buyer)", `pay:${c}`)
        .row()
        .text("🚫 Cancel Deal", `can:${c}`)
        .text("🚨 Raise Dispute", `dis:${c}`);
    case "FUNDED":
      return new InlineKeyboard()
        .text("📦 Mark Delivered (Seller)", `dlv:${c}`)
        .row()
        .text("💸 Release Funds (Buyer)", `rel:${c}`)
        .row()
        .text("🚨 Raise Dispute", `dis:${c}`);
    case "DELIVERED":
      return new InlineKeyboard().text("💸 Release Funds (Buyer)", `rel:${c}`).row().text("🚨 Raise Dispute", `dis:${c}`);
    default:
      return undefined;
  }
}

function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && err.description.includes("message is not modified");
}

/** Edits the deal card in its group (or re-posts it if the original message is gone). */
export async function updateGroupCard(deal: Deal, opts: { confirmRelease?: boolean } = {}): Promise<void> {
  const { text, keyboard } = await renderDealCard(deal, opts);
  const chatId = tgId(deal.groupChatId);
  if (deal.groupMessageId) {
    try {
      await bot.api.editMessageText(chatId, deal.groupMessageId, text, {
        parse_mode: "HTML",
        reply_markup: keyboard ?? { inline_keyboard: [] },
      });
      return;
    } catch (err) {
      if (isNotModified(err)) return;
      logger.warn({ err, dealId: deal.id }, "Could not edit deal card; re-posting");
    }
  }
  try {
    const msg = await bot.api.sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: keyboard });
    await prisma.deal.update({ where: { id: deal.id }, data: { groupMessageId: msg.message_id } });
  } catch (err) {
    logger.error({ err, dealId: deal.id }, "Could not post deal card to group");
  }
}

/** Sends a DM. Returns false if the user has not started the bot / blocked it. */
export async function dm(userId: bigint | number, text: string, extra: Parameters<typeof bot.api.sendMessage>[2] = {}): Promise<boolean> {
  try {
    await bot.api.sendMessage(Number(userId), text, { parse_mode: "HTML", ...extra });
    return true;
  } catch (err) {
    logger.debug({ err, userId: userId.toString() }, "DM failed");
    return false;
  }
}

/** DMs the owners plus every admin who holds `perm` (all admins when omitted). */
export async function notifyAdmins(text: string, perm?: Permission, extra: Parameters<typeof bot.api.sendMessage>[2] = {}): Promise<void> {
  const ids = await adminRecipients(perm);
  await Promise.all(ids.map((id) => dm(id, text, extra)));
}

export async function postToGroup(deal: Deal, text: string): Promise<void> {
  try {
    await bot.api.sendMessage(tgId(deal.groupChatId), text, {
      parse_mode: "HTML",
      ...(deal.groupMessageId ? { reply_parameters: { message_id: deal.groupMessageId, allow_sending_without_reply: true } } : {}),
    });
  } catch (err) {
    logger.warn({ err, dealId: deal.id }, "Could not post to group");
  }
}

export function formatEvents(events: DealEvent[], limit = 30): string {
  const shown = events.slice(-limit);
  const lines = shown.map((e) => {
    const meta = e.metadata && typeof e.metadata === "object" ? JSON.stringify(e.metadata) : "";
    const actor = e.actorTgId === 0n ? "system" : e.actorTgId.toString();
    return `• ${formatDate(e.createdAt)} — <b>${escapeHtml(e.action)}</b> by ${actor}${meta && meta !== "{}" ? `\n  <code>${escapeHtml(meta.slice(0, 300))}</code>` : ""}`;
  });
  if (events.length > shown.length) lines.unshift(`… ${events.length - shown.length} earlier events omitted`);
  return lines.join("\n") || "No events.";
}

/** Splits long HTML-free-of-unclosed-tags text on line boundaries to fit Telegram's 4096 limit. */
export function chunkMessage(text: string, max = 3900): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if ((current + "\n" + line).length > max && current) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
