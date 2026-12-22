import crypto from "node:crypto";
import { Prisma, type Deal, type DealStatus, type FeePayer, type User } from "@prisma/client";
import { checkoutEmail, env } from "../config/env";
import { prisma, type Tx } from "../db/prisma";
import { formatNaira, toJsonSafe } from "../utils/format";
import { logger } from "../utils/logger";
import * as paystack from "./paystack";
import { getSettings } from "./settings";

/** Actor ID used for events triggered by Paystack webhooks / the system. */
export const SYSTEM_ACTOR = 0n;

/** Statuses in which a deal is still "open". */
export const ACTIVE_STATUSES: DealStatus[] = [
  "PENDING_ACCEPT",
  "AWAITING_PAYMENT",
  "FUNDED",
  "DELIVERED",
  "RELEASING",
  "DISPUTED",
  "REFUNDING",
];

/** An error whose message is safe to show to Telegram users. */
export class EscrowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EscrowError";
  }
}

/** A seller can receive payouts once a Paystack-verified bank account is on file. */
export function hasPayoutBank(user: Pick<User, "accountNumber" | "bankCode" | "accountName"> | null | undefined): boolean {
  return Boolean(user?.accountNumber && user.bankCode && user.accountName);
}

export type DealWithEvents = Prisma.DealGetPayload<{ include: { events: true } }>;

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

export interface FeeBreakdown {
  feeKobo: bigint;
  /** Amount the buyer pays through Paystack checkout. */
  buyerPaysKobo: bigint;
  /** Amount the admin pays the seller on release. */
  sellerReceivesKobo: bigint;
}

export function calculateFee(amountKobo: bigint, feeBps: number): bigint {
  // Round half up to the nearest kobo.
  return (amountKobo * BigInt(feeBps) + 5_000n) / 10_000n;
}

export function feeBreakdown(deal: Pick<Deal, "amountKobo" | "feeKobo" | "feePayer">): FeeBreakdown {
  const { amountKobo, feeKobo, feePayer } = deal;
  switch (feePayer) {
    case "BUYER":
      return { feeKobo, buyerPaysKobo: amountKobo + feeKobo, sellerReceivesKobo: amountKobo };
    case "SELLER":
      return { feeKobo, buyerPaysKobo: amountKobo, sellerReceivesKobo: amountKobo - feeKobo };
    case "SPLIT": {
      const buyerHalf = (feeKobo + 1n) / 2n; // buyer covers the odd kobo
      const sellerHalf = feeKobo - buyerHalf;
      return { feeKobo, buyerPaysKobo: amountKobo + buyerHalf, sellerReceivesKobo: amountKobo - sellerHalf };
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Serialises concurrent operations on the same deal within this process (e.g. double clicks). */
const dealMutex = new Map<string, Promise<unknown>>();
async function withDealMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = dealMutex.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  dealMutex.set(key, run);
  try {
    return await run;
  } finally {
    if (dealMutex.get(key) === run) dealMutex.delete(key);
  }
}

async function lockDeal(tx: Tx, dealId: string): Promise<Deal> {
  await tx.$queryRaw`SELECT id FROM deals WHERE id = ${dealId} FOR UPDATE`;
  const deal = await tx.deal.findUnique({ where: { id: dealId } });
  if (!deal) throw new EscrowError("Deal not found.");
  return deal;
}

function logEvent(tx: Tx, dealId: string, actorTgId: bigint, action: string, metadata: Record<string, unknown> = {}) {
  return tx.dealEvent.create({
    data: { dealId, actorTgId, action, metadata: toJsonSafe(metadata) as Prisma.InputJsonValue },
  });
}

export async function recordEvent(dealId: string, actorTgId: bigint, action: string, metadata: Record<string, unknown> = {}) {
  await prisma.dealEvent.create({
    data: { dealId, actorTgId, action, metadata: toJsonSafe(metadata) as Prisma.InputJsonValue },
  });
}

const TX_OPTS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 } as const;

/**
 * Row-locked state transition. Locks the deal row (SELECT ... FOR UPDATE), checks the
 * current status, runs an optional guard, applies the update and writes an audit event —
 * all in one MySQL transaction.
 */
async function transition(opts: {
  dealId: string;
  from: DealStatus[];
  to: DealStatus;
  actorTgId: bigint;
  action: string;
  data?: Prisma.DealUpdateInput;
  metadata?: Record<string, unknown>;
  guard?: (deal: Deal) => void;
}): Promise<{ before: Deal; after: Deal }> {
  return prisma.$transaction(async (tx) => {
    const before = await lockDeal(tx, opts.dealId);
    if (!opts.from.includes(before.status)) {
      throw new EscrowError(`Deal ${before.shortCode} is ${before.status.replace(/_/g, " ")}; this action is not available.`);
    }
    opts.guard?.(before);
    const after = await tx.deal.update({ where: { id: before.id }, data: { ...opts.data, status: opts.to } });
    await logEvent(tx, before.id, opts.actorTgId, opts.action, { from: before.status, to: opts.to, ...opts.metadata });
    return { before, after };
  }, TX_OPTS);
}

export async function getDealByCode(shortCode: string): Promise<Deal> {
  const deal = await prisma.deal.findUnique({ where: { shortCode: shortCode.trim().toUpperCase() } });
  if (!deal) throw new EscrowError(`No deal found with code ${shortCode}.`);
  return deal;
}

export async function getDealWithEvents(shortCode: string): Promise<DealWithEvents> {
  const deal = await prisma.deal.findUnique({
    where: { shortCode: shortCode.trim().toUpperCase() },
    include: { events: { orderBy: { createdAt: "asc" } } },
  });
  if (!deal) throw new EscrowError(`No deal found with code ${shortCode}.`);
  return deal;
}

export async function getParties(deal: Deal): Promise<{ buyer: User | null; seller: User | null }> {
  const [buyer, seller] = await Promise.all([
    prisma.user.findUnique({ where: { tgId: deal.buyerTgId } }),
    prisma.user.findUnique({ where: { tgId: deal.sellerTgId } }),
  ]);
  return { buyer, seller };
}

async function generateShortCode(): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const digits = attempt < 5 ? 4 : 6;
    const n = crypto.randomInt(10 ** (digits - 1), 10 ** digits);
    const code = `ESC-${n}`;
    const exists = await prisma.deal.findUnique({ where: { shortCode: code }, select: { id: true } });
    if (!exists) return code;
  }
  return `ESC-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

// ---------------------------------------------------------------------------
// Deal lifecycle
// ---------------------------------------------------------------------------

export async function createDeal(input: {
  groupChatId: bigint;
  buyer: User;
  seller: User;
  amountKobo: bigint;
  terms: string;
  feePayer: FeePayer;
}): Promise<Deal> {
  const settings = await getSettings();
  if (settings.paused) throw new EscrowError("⏸ Escrow is temporarily paused by the administrators. Please try again later.");
  if (input.buyer.isBanned) throw new EscrowError("🚫 You are not allowed to create escrow deals.");
  if (input.seller.isBanned) throw new EscrowError("🚫 This seller is not allowed to take part in escrow deals.");
  if (input.buyer.tgId === input.seller.tgId) throw new EscrowError("Buyer and seller must be different people.");
  if (input.amountKobo < settings.minKobo || input.amountKobo > settings.maxKobo) {
    throw new EscrowError(`Amount must be between ${formatNaira(settings.minKobo)} and ${formatNaira(settings.maxKobo)}.`);
  }
  const terms = input.terms.trim();
  if (terms.length < 3) throw new EscrowError("Please describe the deal terms (what is being sold / delivered).");
  if (terms.length > 1500) throw new EscrowError("Terms are too long (max 1500 characters).");

  const feeKobo = calculateFee(input.amountKobo, settings.feeBps);
  if (input.feePayer === "SELLER" && feeKobo >= input.amountKobo) throw new EscrowError("Amount too small to cover the fee.");

  for (let attempt = 0; attempt < 3; attempt++) {
    const shortCode = await generateShortCode();
    try {
      return await prisma.$transaction(async (tx) => {
        const deal = await tx.deal.create({
          data: {
            shortCode,
            groupChatId: input.groupChatId,
            buyerTgId: input.buyer.tgId,
            sellerTgId: input.seller.tgId,
            amountKobo: input.amountKobo,
            feeKobo,
            feePayer: input.feePayer,
            terms,
            status: "PENDING_ACCEPT",
          },
        });
        await logEvent(tx, deal.id, input.buyer.tgId, "CREATED", {
          amountKobo: input.amountKobo,
          feeKobo,
          feePayer: input.feePayer,
          feePercent: settings.feePercent,
        });
        return deal;
      });
    } catch (err) {
      if (isUniqueViolation(err)) continue; // short code collision: retry
      throw err;
    }
  }
  throw new EscrowError("Could not allocate a deal code, please retry.");
}

export async function setGroupMessageId(dealId: string, messageId: number): Promise<void> {
  await prisma.deal.update({ where: { id: dealId }, data: { groupMessageId: messageId } });
}

// ---------------------------------------------------------------------------
// Acceptance & payment (Paystack checkout)
// ---------------------------------------------------------------------------

/** Seller accepts → AWAITING_PAYMENT. The buyer's checkout link is prepared right away (or on first Pay Now). */
export async function acceptDeal(shortCode: string, actorTgId: bigint): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.sellerTgId !== actorTgId) throw new EscrowError("Only the seller on this deal can accept it.");
  const settings = await getSettings();
  if (settings.paused) throw new EscrowError("⏸ Escrow is temporarily paused. Please try again later.");
  const { buyer, seller } = await getParties(deal);
  if (!seller || seller.isBanned) throw new EscrowError("🚫 You are not allowed to accept escrow deals.");
  if (buyer?.isBanned) throw new EscrowError("🚫 The buyer on this deal is not allowed to use escrow.");
  if (!hasPayoutBank(seller)) throw new EscrowError("Set up your payout bank first: open the Escrow app → Payout bank. Then accept the deal.");

  const { after } = await transition({ dealId: deal.id, from: ["PENDING_ACCEPT"], to: "AWAITING_PAYMENT", actorTgId, action: "ACCEPTED" });
  try {
    return (await ensureCheckout(after.shortCode)).deal;
  } catch (err) {
    // Not fatal: the link is created again when the buyer taps Pay Now.
    logger.warn({ err, dealId: after.id }, "Could not prepare checkout at acceptance");
    return after;
  }
}

/**
 * Returns a Paystack checkout link for the amount the buyer still owes, creating one if needed.
 * A new link (new reference) is made whenever the outstanding amount changes.
 */
export async function ensureCheckout(shortCode: string): Promise<{ deal: Deal; url: string; outstandingKobo: bigint }> {
  const deal = await getDealByCode(shortCode);
  return withDealMutex(deal.id, async () => {
    const fresh = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    if (fresh.status !== "AWAITING_PAYMENT") {
      throw new EscrowError(`Deal ${fresh.shortCode} is ${fresh.status.replace(/_/g, " ")}; no payment is expected now.`);
    }
    const outstanding = feeBreakdown(fresh).buyerPaysKobo - fresh.amountPaidKobo;
    if (outstanding <= 0n) throw new EscrowError("This deal is already fully paid.");
    if (fresh.checkoutUrl && fresh.checkoutAmountKobo === outstanding) {
      return { deal: fresh, url: fresh.checkoutUrl, outstandingKobo: outstanding };
    }

    const reference = paystack.newCheckoutReference(fresh.shortCode);
    let init: paystack.InitializedTransaction;
    try {
      init = await paystack.initializeTransaction({
        email: checkoutEmail(fresh.buyerTgId),
        amountKobo: outstanding,
        reference,
        callbackUrl: env.PUBLIC_BASE_URL ? `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/pay/done` : undefined,
        metadata: {
          escrow: true,
          deal_id: fresh.id,
          short_code: fresh.shortCode,
          buyer_tg_id: fresh.buyerTgId.toString(),
          custom_fields: [{ display_name: "Escrow deal", variable_name: "escrow_deal", value: fresh.shortCode }],
        },
      });
    } catch (err) {
      logger.error({ err, dealId: fresh.id }, "Paystack checkout initialisation failed");
      await recordEvent(fresh.id, SYSTEM_ACTOR, "CHECKOUT_FAILED", { error: (err as Error).message });
      throw new EscrowError("Could not create the payment link right now. Please try again in a moment.");
    }
    const updated = await prisma.deal.update({
      where: { id: fresh.id },
      data: { checkoutReference: init.reference, checkoutUrl: init.authorization_url, checkoutAmountKobo: outstanding },
    });
    await recordEvent(fresh.id, SYSTEM_ACTOR, "CHECKOUT_CREATED", { reference: init.reference, amountKobo: outstanding });
    return { deal: updated, url: init.authorization_url, outstandingKobo: outstanding };
  });
}

// ---------------------------------------------------------------------------
// Party actions
// ---------------------------------------------------------------------------

/** Seller declines, or buyer withdraws, before acceptance. */
export async function declineDeal(shortCode: string, actorTgId: bigint): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  const isSeller = deal.sellerTgId === actorTgId;
  const isBuyer = deal.buyerTgId === actorTgId;
  if (!isSeller && !isBuyer) throw new EscrowError("Only the buyer or seller on this deal can do that.");
  const { after } = await transition({
    dealId: deal.id,
    from: ["PENDING_ACCEPT"],
    to: "CANCELLED",
    actorTgId,
    action: isSeller ? "DECLINED_BY_SELLER" : "WITHDRAWN_BY_BUYER",
  });
  return after;
}

/** Either party may cancel before any money has been received. */
export async function cancelDeal(shortCode: string, actorTgId: bigint): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.buyerTgId !== actorTgId && deal.sellerTgId !== actorTgId) {
    throw new EscrowError("Only the buyer or seller on this deal can cancel it.");
  }
  const { after } = await transition({
    dealId: deal.id,
    from: ["PENDING_ACCEPT", "AWAITING_PAYMENT"],
    to: "CANCELLED",
    actorTgId,
    action: "CANCELLED",
    data: { checkoutUrl: null },
    guard: (d) => {
      if (d.amountPaidKobo > 0n) throw new EscrowError("A payment has already been received; raise a dispute instead.");
    },
  });
  return after;
}

export async function markDelivered(shortCode: string, actorTgId: bigint): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.sellerTgId !== actorTgId) throw new EscrowError("Only the seller can mark this deal as delivered.");
  const { after } = await transition({ dealId: deal.id, from: ["FUNDED"], to: "DELIVERED", actorTgId, action: "DELIVERED" });
  return after;
}

/** Pre-check for the 2-step release confirmation (no state change). */
export async function assertCanRelease(shortCode: string, actorTgId: bigint): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.buyerTgId !== actorTgId) throw new EscrowError("Only the buyer can release funds.");
  if (deal.status !== "FUNDED" && deal.status !== "DELIVERED") {
    throw new EscrowError(`Deal ${deal.shortCode} is ${deal.status.replace(/_/g, " ")}; funds cannot be released now.`);
  }
  return deal;
}

/**
 * Buyer confirms release (or an admin resolves a dispute for the seller).
 * The deal moves to RELEASING = "awaiting payout": an admin pays the seller from the
 * platform's bank and then marks it paid (markSettled).
 */
export async function releaseFunds(shortCode: string, actorTgId: bigint, opts: { adminOverride?: boolean } = {}): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (!opts.adminOverride && deal.buyerTgId !== actorTgId) throw new EscrowError("Only the buyer can release funds.");
  const seller = await prisma.user.findUnique({ where: { tgId: deal.sellerTgId } });
  if (!hasPayoutBank(seller)) throw new EscrowError("The seller has no payout bank on file. Ask them to run /setbank in DM.");

  const payout = feeBreakdown(deal).sellerReceivesKobo;
  const { after } = await transition({
    dealId: deal.id,
    from: opts.adminOverride ? ["DISPUTED", "FUNDED", "DELIVERED"] : ["FUNDED", "DELIVERED"],
    to: "RELEASING",
    actorTgId,
    action: opts.adminOverride ? "ADMIN_RELEASE" : "RELEASE_CONFIRMED",
    data: { payoutKobo: payout, payoutStatus: "PENDING", ...(opts.adminOverride ? { resolvedByTgId: actorTgId } : {}) },
    // Snapshot of where the money must go, as it was when release was confirmed.
    metadata: {
      payoutKobo: payout,
      bankName: seller!.bankName,
      bankCode: seller!.bankCode,
      accountNumber: seller!.accountNumber,
      accountName: seller!.accountName,
    },
    guard: (d) => {
      if (d.amountPaidKobo < feeBreakdown(d).buyerPaysKobo) throw new EscrowError("This deal is not fully funded.");
    },
  });
  return after;
}

/** Payment events that start the buyer's no-dispute window. */
const PAYMENT_EVENTS = ["UNDERPAID", "FUNDED", "LATE_PAYMENT"];

/** Africa/Lagos wall-clock time, e.g. "Fri 18 Dec, 4:30 PM". */
export function lagosTime(d: Date): string {
  return new Intl.DateTimeFormat("en-NG", { timeZone: "Africa/Lagos", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(d);
}

/**
 * When the buyer may open a dispute (their way to cancel once money is in), or null if they can now.
 * The window runs from the buyer's first payment, so an order in progress (e.g. a seller on the way)
 * can't be cancelled the moment it's paid for. Sellers and admins are never locked.
 */
export async function buyerDisputeOpensAt(deal: Deal, now = new Date()): Promise<Date | null> {
  if (deal.amountPaidKobo <= 0n) return null;
  const { buyerLockHours } = await getSettings();
  if (buyerLockHours <= 0) return null;
  const first = await prisma.dealEvent.findFirst({
    where: { dealId: deal.id, action: { in: PAYMENT_EVENTS } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  const paidAt = first?.createdAt ?? deal.fundedAt ?? deal.updatedAt;
  const opensAt = new Date(paidAt.getTime() + buyerLockHours * 3_600_000);
  return opensAt > now ? opensAt : null;
}

export async function raiseDispute(shortCode: string, actorTgId: bigint, reason?: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.buyerTgId !== actorTgId && deal.sellerTgId !== actorTgId) {
    throw new EscrowError("Only the buyer or seller on this deal can raise a dispute.");
  }
  const isBuyer = deal.buyerTgId === actorTgId;
  if (isBuyer) {
    const opensAt = await buyerDisputeOpensAt(deal);
    if (opensAt) {
      const { buyerLockHours } = await getSettings();
      throw new EscrowError(
        `🔒 To protect orders in progress, you can report a problem ${buyerLockHours}h after paying: from ${lagosTime(opensAt)}. Your money stays safe in escrow.`,
      );
    }
  }
  const { after } = await transition({
    dealId: deal.id,
    from: ["AWAITING_PAYMENT", "FUNDED", "DELIVERED"],
    to: "DISPUTED",
    actorTgId,
    action: "DISPUTE_RAISED",
    data: { disputeReason: reason?.slice(0, 2000) ?? null, disputedByTgId: actorTgId },
    metadata: { reason: reason ?? null },
    guard: (d) => {
      // A payment landed between the check above and this locked read: the window has just started.
      if (isBuyer && deal.amountPaidKobo === 0n && d.amountPaidKobo > 0n) {
        throw new EscrowError("🔒 Your payment just arrived. To protect orders in progress, you can report a problem later. Your money stays safe in escrow.");
      }
    },
  });
  return after;
}

export async function addDisputeReason(shortCode: string, actorTgId: bigint, reason: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.buyerTgId !== actorTgId && deal.sellerTgId !== actorTgId) {
    throw new EscrowError("Only the buyer or seller on this deal can do that.");
  }
  if (deal.status !== "DISPUTED") throw new EscrowError("This deal is not under dispute. Use the 🚨 Raise Dispute button first.");
  return prisma.$transaction(async (tx) => {
    const locked = await lockDeal(tx, deal.id);
    const combined = [locked.disputeReason, `[${actorTgId === deal.buyerTgId ? "BUYER" : "SELLER"}] ${reason}`]
      .filter(Boolean)
      .join("\n")
      .slice(-4000);
    const updated = await tx.deal.update({ where: { id: deal.id }, data: { disputeReason: combined } });
    await logEvent(tx, deal.id, actorTgId, "DISPUTE_DETAILS", { reason });
    return updated;
  }, TX_OPTS);
}

// ---------------------------------------------------------------------------
// Admin actions (permission checks happen in the caller)
// ---------------------------------------------------------------------------

/** Admin resolves for the buyer. Paid deals move to REFUNDING (awaiting refund); unpaid ones are cancelled. */
export async function startRefund(shortCode: string, adminTgId: bigint, note?: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.amountPaidKobo <= 0n) {
    const { after } = await transition({
      dealId: deal.id,
      from: ["DISPUTED", "AWAITING_PAYMENT", "PENDING_ACCEPT"],
      to: "CANCELLED",
      actorTgId: adminTgId,
      action: "ADMIN_CANCELLED",
      data: { resolvedByTgId: adminTgId, checkoutUrl: null },
      metadata: { note: note ?? null, reason: "Nothing was paid, so there is nothing to refund" },
    });
    return after;
  }
  const { after } = await transition({
    dealId: deal.id,
    from: ["DISPUTED", "FUNDED", "DELIVERED"],
    to: "REFUNDING",
    actorTgId: adminTgId,
    action: "ADMIN_REFUND",
    data: { payoutKobo: deal.amountPaidKobo, payoutStatus: "PENDING", resolvedByTgId: adminTgId },
    metadata: { refundKobo: deal.amountPaidKobo, note: note ?? null },
  });
  return after;
}

/** Admin cancels a deal that has received no money. */
export async function adminCancel(shortCode: string, adminTgId: bigint, note?: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  const { after } = await transition({
    dealId: deal.id,
    from: ["PENDING_ACCEPT", "AWAITING_PAYMENT", "DISPUTED"],
    to: "CANCELLED",
    actorTgId: adminTgId,
    action: "ADMIN_CANCELLED",
    data: { resolvedByTgId: adminTgId, checkoutUrl: null },
    metadata: { note: note ?? null },
    guard: (d) => {
      if (d.amountPaidKobo > 0n) throw new EscrowError("Money was received on this deal. Resolve it with a release or a refund instead.");
    },
  });
  return after;
}

/** Admin freezes a deal by opening a dispute on it. */
export async function adminFreeze(shortCode: string, adminTgId: bigint, reason?: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  const text = `[ADMIN] ${reason?.trim() || "Frozen by an admin for review."}`;
  const { after } = await transition({
    dealId: deal.id,
    from: ["AWAITING_PAYMENT", "FUNDED", "DELIVERED"],
    to: "DISPUTED",
    actorTgId: adminTgId,
    action: "ADMIN_FROZE",
    data: { disputeReason: [deal.disputeReason, text].filter(Boolean).join("\n").slice(-4000), disputedByTgId: adminTgId },
    metadata: { reason: reason ?? null },
  });
  return after;
}

/**
 * Admin confirms the money has been sent manually:
 * RELEASING → RELEASED (seller paid) or REFUNDING → REFUNDED (buyer refunded).
 */
export async function markSettled(shortCode: string, adminTgId: bigint, note?: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  const to: DealStatus = deal.status === "REFUNDING" ? "REFUNDED" : "RELEASED";
  const { after } = await transition({
    dealId: deal.id,
    from: ["RELEASING", "REFUNDING"],
    to,
    actorTgId: adminTgId,
    action: to === "RELEASED" ? "SETTLED_TO_SELLER" : "SETTLED_TO_BUYER",
    data: {
      payoutStatus: "SUCCESS",
      settledAt: new Date(),
      releasedAt: new Date(),
      settledByTgId: adminTgId,
      settlementNote: note?.trim().slice(0, 255) || null,
    },
    metadata: { note: note ?? null, amountKobo: deal.payoutKobo },
    guard: (d) => {
      if (d.paystackRefundId && d.payoutStatus === "PENDING") {
        throw new EscrowError("A Paystack refund is in progress for this deal. Wait for it to finish (or fail) before marking it refunded.");
      }
    },
  });
  return after;
}

/** Admin refunds a REFUNDING deal through Paystack, back to the buyer's original payment method. */
export async function refundViaPaystack(shortCode: string, adminTgId: bigint): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  return withDealMutex(deal.id, async () => {
    const fresh = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    if (fresh.status !== "REFUNDING") throw new EscrowError("Only deals awaiting a refund can be refunded through Paystack.");
    if (fresh.paystackRefundId && fresh.payoutStatus === "PENDING") throw new EscrowError("A Paystack refund has already been requested.");
    if (!fresh.paymentReference) throw new EscrowError("No Paystack payment is recorded on this deal. Refund the buyer manually.");

    const tx = await paystack.verifyTransaction(fresh.paymentReference).catch(() => null);
    if (!tx || tx.status !== "success") throw new EscrowError("Could not confirm the original payment with Paystack. Refund manually instead.");
    if (BigInt(tx.amount) < fresh.amountPaidKobo) {
      throw new EscrowError("The buyer paid in more than one payment. Refund manually instead.");
    }
    let refund: paystack.Refund;
    try {
      refund = await paystack.createRefund({
        transactionReference: fresh.paymentReference,
        amountKobo: fresh.amountPaidKobo,
        note: `Escrow refund ${fresh.shortCode}`,
      });
    } catch (err) {
      throw new EscrowError(`Paystack refused the refund: ${(err as Error).message}`);
    }
    const updated = await prisma.deal.update({
      where: { id: fresh.id },
      data: { paystackRefundId: String(refund.id), payoutStatus: "PENDING" },
    });
    await recordEvent(fresh.id, adminTgId, "PAYSTACK_REFUND_REQUESTED", { refundId: refund.id, status: refund.status, amountKobo: fresh.amountPaidKobo });
    return updated;
  });
}

// ---------------------------------------------------------------------------
// Webhook processing (Paystack)
// ---------------------------------------------------------------------------

export type ChargeOutcome =
  | { kind: "DUPLICATE" }
  | { kind: "FOREIGN" }
  | { kind: "UNMATCHED"; reference: string; amountKobo: bigint }
  | { kind: "FUNDED"; deal: Deal; paidKobo: bigint; overpaidKobo: bigint }
  | { kind: "UNDERPAID"; deal: Deal; paidKobo: bigint; outstandingKobo: bigint }
  | { kind: "LATE_PAYMENT"; deal: Deal; paidKobo: bigint };

export interface ChargeSuccessData {
  reference: string;
  amount: number;
  currency?: string;
  status?: string;
  metadata?: unknown;
}

export function isEscrowReference(reference: string | null | undefined): boolean {
  return typeof reference === "string" && reference.startsWith(paystack.ESCROW_REFERENCE_PREFIX);
}

/** Marks a webhook as processed inside `tx`. Returns false if it was already processed. */
async function claimWebhook(tx: Tx, reference: string, eventType: string): Promise<boolean> {
  try {
    await tx.processedWebhook.create({ data: { reference, eventType } });
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
}

function metadataDealId(meta: unknown): string | null {
  let m = meta;
  if (typeof m === "string") {
    try {
      m = JSON.parse(m);
    } catch {
      return null;
    }
  }
  if (m && typeof m === "object" && "deal_id" in m) {
    const id = (m as Record<string, unknown>).deal_id;
    return typeof id === "string" ? id : null;
  }
  return null;
}

export async function handleChargeSuccess(data: ChargeSuccessData): Promise<ChargeOutcome> {
  if (!isEscrowReference(data.reference)) return { kind: "FOREIGN" };
  const webhookKey = `charge.success:${data.reference}`;
  const already = await prisma.processedWebhook.findUnique({ where: { reference: webhookKey } });
  if (already) return { kind: "DUPLICATE" };

  // Double-check the payment with Paystack rather than trusting the payload alone.
  const verified = await paystack.verifyTransaction(data.reference);
  if (verified.status !== "success" || verified.currency !== "NGN") {
    throw new Error(`Transaction ${data.reference} not successful on verification (${verified.status} ${verified.currency})`);
  }
  const paidKobo = BigInt(verified.amount);
  const dealId = metadataDealId(verified.metadata) ?? metadataDealId(data.metadata);

  return prisma.$transaction(async (tx): Promise<ChargeOutcome> => {
    if (!(await claimWebhook(tx, webhookKey, "charge.success"))) return { kind: "DUPLICATE" };

    const match = await tx.deal.findFirst({
      where: dealId ? { id: dealId } : { checkoutReference: data.reference },
      select: { id: true },
    });
    if (!match) return { kind: "UNMATCHED", reference: data.reference, amountKobo: paidKobo };

    const deal = await lockDeal(tx, match.id);
    const totalPaid = deal.amountPaidKobo + paidKobo;
    const expected = feeBreakdown(deal).buyerPaysKobo;
    // Clearing the stored link makes the next Pay Now create one for whatever is still owed.
    const baseData: Prisma.DealUpdateInput = { amountPaidKobo: totalPaid, paymentReference: data.reference, checkoutUrl: null, checkoutAmountKobo: null };

    if (deal.status !== "AWAITING_PAYMENT") {
      // Money arrived for a deal that is not waiting for it (cancelled, already funded, disputed...).
      const toDispute = deal.status === "CANCELLED";
      const updated = await tx.deal.update({
        where: { id: deal.id },
        data: {
          ...baseData,
          ...(toDispute
            ? { status: "DISPUTED", disputeReason: "Payment received after the deal was cancelled — needs an admin refund.", disputedByTgId: SYSTEM_ACTOR }
            : {}),
          ...(deal.fundedAt ? {} : totalPaid >= expected ? { fundedAt: new Date() } : {}),
        },
      });
      await logEvent(tx, deal.id, SYSTEM_ACTOR, "LATE_PAYMENT", {
        reference: data.reference,
        paidKobo,
        totalPaidKobo: totalPaid,
        statusAtPayment: deal.status,
        movedToDispute: toDispute,
      });
      return { kind: "LATE_PAYMENT", deal: updated, paidKobo };
    }

    if (totalPaid < expected) {
      const updated = await tx.deal.update({ where: { id: deal.id }, data: baseData });
      await logEvent(tx, deal.id, SYSTEM_ACTOR, "UNDERPAID", { reference: data.reference, paidKobo, totalPaidKobo: totalPaid, expectedKobo: expected });
      return { kind: "UNDERPAID", deal: updated, paidKobo, outstandingKobo: expected - totalPaid };
    }

    const updated = await tx.deal.update({ where: { id: deal.id }, data: { ...baseData, status: "FUNDED", fundedAt: new Date() } });
    await logEvent(tx, deal.id, SYSTEM_ACTOR, "FUNDED", {
      from: deal.status,
      to: "FUNDED",
      reference: data.reference,
      channel: verified.channel,
      paidKobo,
      totalPaidKobo: totalPaid,
      expectedKobo: expected,
      overpaidKobo: totalPaid - expected,
    });
    return { kind: "FUNDED", deal: updated, paidKobo, overpaidKobo: totalPaid - expected };
  }, TX_OPTS);
}

export type RefundOutcome =
  | { kind: "DUPLICATE" }
  | { kind: "FOREIGN" }
  | { kind: "IGNORED" }
  | { kind: "REFUNDED"; deal: Deal }
  | { kind: "REFUND_FAILED"; deal: Deal };

/** Paystack refund.* events for refunds requested through refundViaPaystack. */
export async function handleRefundEvent(event: string, transactionReference: string | null): Promise<RefundOutcome> {
  if (!isEscrowReference(transactionReference)) return { kind: "FOREIGN" };
  const ref = transactionReference!;
  const final = event === "refund.processed" ? "processed" : event === "refund.failed" ? "failed" : null;
  if (!final) return { kind: "IGNORED" }; // refund.pending / refund.processing: nothing to do yet

  return prisma.$transaction(async (tx): Promise<RefundOutcome> => {
    if (!(await claimWebhook(tx, `${event}:${ref}`, event))) return { kind: "DUPLICATE" };
    const match = await tx.deal.findFirst({ where: { paymentReference: ref, paystackRefundId: { not: null } }, select: { id: true } });
    if (!match) return { kind: "IGNORED" };
    const deal = await lockDeal(tx, match.id);
    if (deal.status !== "REFUNDING") return { kind: "IGNORED" };

    if (final === "processed") {
      const updated = await tx.deal.update({
        where: { id: deal.id },
        data: { status: "REFUNDED", payoutStatus: "SUCCESS", settledAt: new Date(), releasedAt: new Date(), settlementNote: "Refunded through Paystack" },
      });
      await logEvent(tx, deal.id, SYSTEM_ACTOR, "REFUNDED", { from: "REFUNDING", to: "REFUNDED", reference: ref, via: "paystack" });
      return { kind: "REFUNDED", deal: updated };
    }
    const updated = await tx.deal.update({ where: { id: deal.id }, data: { payoutStatus: "FAILED" } });
    await logEvent(tx, deal.id, SYSTEM_ACTOR, "PAYSTACK_REFUND_FAILED", { reference: ref });
    return { kind: "REFUND_FAILED", deal: updated };
  }, TX_OPTS);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function listUserDeals(tgId: bigint, limit = 15): Promise<Deal[]> {
  const where = { OR: [{ buyerTgId: tgId }, { sellerTgId: tgId }] };
  const [active, recent] = await Promise.all([
    prisma.deal.findMany({ where: { ...where, status: { in: ACTIVE_STATUSES } }, orderBy: { createdAt: "desc" }, take: limit }),
    prisma.deal.findMany({ where: { ...where, status: { notIn: ACTIVE_STATUSES } }, orderBy: { updatedAt: "desc" }, take: 5 }),
  ]);
  return [...active, ...recent];
}

export async function listActiveDeals(groupChatId?: bigint, limit = 40): Promise<Deal[]> {
  return prisma.deal.findMany({
    where: { status: { in: ACTIVE_STATUSES }, ...(groupChatId !== undefined ? { groupChatId } : {}) },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

export async function dashboardStats() {
  const [total, active, disputed, released, toPaySellers, toRefund, held] = await Promise.all([
    prisma.deal.count(),
    prisma.deal.count({ where: { status: { in: ACTIVE_STATUSES } } }),
    prisma.deal.count({ where: { status: "DISPUTED" } }),
    prisma.deal.aggregate({ where: { status: "RELEASED" }, _sum: { amountKobo: true, feeKobo: true }, _count: true }),
    prisma.deal.aggregate({ where: { status: "RELEASING" }, _sum: { payoutKobo: true }, _count: true }),
    prisma.deal.aggregate({ where: { status: "REFUNDING" }, _sum: { payoutKobo: true }, _count: true }),
    prisma.deal.aggregate({ where: { status: { in: ["FUNDED", "DELIVERED", "DISPUTED", "RELEASING", "REFUNDING"] } }, _sum: { amountPaidKobo: true } }),
  ]);
  return {
    total,
    active,
    disputed,
    releasedCount: released._count,
    volumeKobo: released._sum.amountKobo ?? 0n,
    feesKobo: released._sum.feeKobo ?? 0n,
    heldKobo: held._sum.amountPaidKobo ?? 0n,
    toPaySellersCount: toPaySellers._count,
    toPaySellersKobo: toPaySellers._sum.payoutKobo ?? 0n,
    toRefundCount: toRefund._count,
    toRefundKobo: toRefund._sum.payoutKobo ?? 0n,
  };
}
