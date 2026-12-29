import { InlineKeyboard } from "grammy";
import { prisma } from "../db/prisma";
import { escapeHtml, formatNaira } from "../utils/format";
import { logger } from "../utils/logger";
import { bot } from "./context";

export const SERVICE_OFFER_REPOST_INTERVAL_MS = 60 * 60 * 1000;

type OfferMetadata = {
  description: string;
  location: string;
  sessionType: string;
};

function offerMetadata(value: unknown): OfferMetadata | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const metadata = value as Record<string, unknown>;
  if (
    typeof metadata.description !== "string"
    || typeof metadata.location !== "string"
    || typeof metadata.sessionType !== "string"
  ) return null;
  return {
    description: metadata.description,
    location: metadata.location,
    sessionType: metadata.sessionType,
  };
}

async function repostOffer(dealId: string): Promise<void> {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: {
      events: {
        where: { action: "SERVICE_OFFER_CREATED" },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });

  if (!deal || deal.status !== "PENDING_ACCEPT" || deal.buyerTgId !== 0n) return;
  const metadata = offerMetadata(deal.events[0]?.metadata);
  if (!metadata) {
    logger.warn({ dealId }, "Could not repost service offer because its metadata is missing");
    return;
  }

  const seller = await prisma.user.findUnique({ where: { tgId: deal.sellerTgId } });
  if (!seller) {
    logger.warn({ dealId }, "Could not repost service offer because the seller is missing");
    return;
  }

  const sellerName = seller.username ? `@${escapeHtml(seller.username)}` : escapeHtml(seller.firstName);
  const keyboard = new InlineKeyboard()
    .text("🛡 Book & Pay Escrow (Client)", `offer:book:${deal.id}`)
    .row()
    .text("❌ Cancel Offer", `offer:cancel:${deal.id}`);
  const card = await bot.api.sendMessage(Number(deal.groupChatId), [
    "🏷 <b>Service Offer</b>",
    `Seller: ${sellerName}`,
    `Service: ${escapeHtml(metadata.description)}`,
    `Location: ${escapeHtml(metadata.location)}`,
    `Session Type: <b>${escapeHtml(metadata.sessionType)}</b>`,
    `Price: <b>${formatNaira(deal.amountKobo)}</b>`,
    `Code: <code>${deal.shortCode}</code>`,
    "",
    "Available — first client to book it wins.",
  ].join("\n"), { parse_mode: "HTML", reply_markup: keyboard });

  if (deal.groupMessageId) {
    await bot.api.deleteMessage(Number(deal.groupChatId), deal.groupMessageId).catch((err) =>
      logger.warn({ err, dealId, oldMessageId: deal.groupMessageId }, "Could not delete previous service offer card"),
    );
  }
  await prisma.deal.update({ where: { id: deal.id }, data: { groupMessageId: card.message_id } });
}

export async function repostUnpickedServiceOffers(): Promise<void> {
  const offers = await prisma.deal.findMany({
    where: {
      status: "PENDING_ACCEPT",
      buyerTgId: 0n,
      events: { some: { action: "SERVICE_OFFER_CREATED" } },
    },
    select: { id: true },
  });

  for (const offer of offers) {
    try {
      await repostOffer(offer.id);
    } catch (err) {
      logger.error({ err, dealId: offer.id }, "Could not repost service offer");
    }
  }
}

export function startServiceOfferRepostScheduler(): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void repostUnpickedServiceOffers()
      .catch((err) => logger.error({ err }, "Service offer repost run failed"))
      .finally(() => {
        running = false;
      });
  }, SERVICE_OFFER_REPOST_INTERVAL_MS);
  timer.unref();

  return () => clearInterval(timer);
}
