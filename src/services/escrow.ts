import crypto from "node:crypto";
import { Prisma, type Deal, type DealStatus, type FeePayer, type User } from "@prisma/client";
import { env } from "../config/env";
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

export type DealWithEvents = Prisma.DealGetPayload<{ include: { events: true } }>;

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

export interface FeeBreakdown {
  feeKobo: bigint;
  /** Amount the buyer must transfer into the virtual account. */
  buyerPaysKobo: bigint;
  /** Amount transferred to the seller on release. */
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
  if (!input.seller.transferRecipientCode) {
    throw new EscrowError("SELLER_NOT_REGISTERED");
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

/** Seller accepts: provisions a per-deal Dedicated Virtual Account and moves to AWAITING_PAYMENT. */
export async function acceptDeal(shortCode: string, actorTgId: bigint): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.sellerTgId !== actorTgId) throw new EscrowError("Only the seller on this deal can accept it.");

  return withDealMutex(deal.id, async () => {
    const fresh = await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
    if (fresh.status !== "PENDING_ACCEPT") throw new EscrowError(`Deal ${fresh.shortCode} is no longer awaiting acceptance.`);
    const settings = await getSettings();
    if (settings.paused) throw new EscrowError("⏸ Escrow is temporarily paused. Please try again later.");
    const { buyer, seller } = await getParties(fresh);
    if (!seller || seller.isBanned) throw new EscrowError("🚫 You are not allowed to accept escrow deals.");
    if (buyer?.isBanned) throw new EscrowError("🚫 The buyer on this deal is not allowed to use escrow.");
    if (!seller.transferRecipientCode) throw new EscrowError("Please register your payout bank in DM with the bot (/setbank) first.");

    // One Paystack customer per deal → a unique virtual account number per deal,
    // so incoming transfers map unambiguously to a single deal.
    let dva: paystack.DedicatedAccount;
    let customerCode: string;
    try {
      const customer = await paystack.createCustomer({
        email: `${fresh.shortCode.toLowerCase()}.${fresh.id.slice(0, 8)}@${env.CUSTOMER_EMAIL_DOMAIN}`,
        firstName: (buyer?.firstName || "Escrow").slice(0, 50),
        lastName: `Escrow ${fresh.shortCode}`,
        phone: env.DVA_CUSTOMER_PHONE,
        metadata: { dealId: fresh.id, shortCode: fresh.shortCode, buyerTgId: fresh.buyerTgId.toString() },
      });
      customerCode = customer.customer_code;
      dva = await paystack.createDedicatedAccount(customerCode);
    } catch (err) {
      logger.error({ err, dealId: fresh.id }, "DVA provisioning failed");
      await recordEvent(fresh.id, actorTgId, "DVA_FAILED", { error: (err as Error).message });
      throw new EscrowError("Could not generate a payment account right now. Please try again in a moment.");
    }

    const { after } = await transition({
      dealId: fresh.id,
      from: ["PENDING_ACCEPT"],
      to: "AWAITING_PAYMENT",
      actorTgId,
      action: "ACCEPTED",
      data: {
        virtualAccountNumber: dva.account_number,
        virtualBankName: dva.bank.name,
        virtualAccountName: dva.account_name,
        paystackDvaId: String(dva.id),
        paystackCustomerCode: customerCode,
      },
      metadata: { dvaId: dva.id, bank: dva.bank.name },
    });
    return after;
  });
}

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
    guard: (d) => {
      if (d.amountPaidKobo > 0n) throw new EscrowError("A payment has already been received; raise a dispute instead.");
    },
  });
  await deactivateDva(after);
  return after;
}

async function deactivateDva(deal: Deal): Promise<void> {
  if (!deal.paystackDvaId) return;
  try {
    await paystack.deactivateDedicatedAccount(deal.paystackDvaId);
    await recordEvent(deal.id, SYSTEM_ACTOR, "DVA_DEACTIVATED", { dvaId: deal.paystackDvaId });
  } catch (err) {
    logger.warn({ err, dealId: deal.id }, "Failed to deactivate DVA");
  }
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
 * Releases escrowed funds to the seller.
 * - Buyer: deal must be FUNDED or DELIVERED.
 * - Admin override (`adminTgId`): deal must be DISPUTED and fully funded.
 */
export async function releaseFunds(shortCode: string, actorTgId: bigint, opts: { adminOverride?: boolean } = {}): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (!opts.adminOverride && deal.buyerTgId !== actorTgId) throw new EscrowError("Only the buyer can release funds.");
  const seller = await prisma.user.findUnique({ where: { tgId: deal.sellerTgId } });
  if (!seller?.transferRecipientCode) throw new EscrowError("The seller has no payout bank on file. Ask them to run /setbank in DM.");

  const payout = feeBreakdown(deal).sellerReceivesKobo;
  const reference = paystack.newTransferReference("rel", deal.shortCode);
  const { after } = await transition({
    dealId: deal.id,
    from: opts.adminOverride ? ["DISPUTED"] : ["FUNDED", "DELIVERED"],
    to: "RELEASING",
    actorTgId,
    action: opts.adminOverride ? "ADMIN_RELEASE" : "RELEASE_CONFIRMED",
    data: {
      payoutReference: reference,
      payoutKobo: payout,
      payoutStatus: "PENDING",
      ...(opts.adminOverride ? { resolvedByTgId: actorTgId } : {}),
    },
    metadata: { reference, payoutKobo: payout, recipient: seller.transferRecipientCode },
    guard: (d) => {
      if (d.amountPaidKobo < feeBreakdown(d).buyerPaysKobo) throw new EscrowError("This deal is not fully funded.");
    },
  });
  return executePayout(after.id);
}

/** Admin refund of a DISPUTED deal to a buyer-supplied bank account. */
export async function refundDeal(shortCode: string, adminTgId: bigint, accountNumber: string, bankCode: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.status !== "DISPUTED") throw new EscrowError(`Only DISPUTED deals can be refunded (deal is ${deal.status}).`);
  if (deal.amountPaidKobo <= 0n) throw new EscrowError("No funds have been received on this deal; nothing to refund.");
  if (!/^\d{10}$/.test(accountNumber)) throw new EscrowError("Account number must be 10 digits.");

  let resolved: paystack.ResolvedAccount;
  let recipient: paystack.TransferRecipient;
  try {
    resolved = await paystack.resolveAccount(accountNumber, bankCode);
    recipient = await paystack.createTransferRecipient({
      name: resolved.account_name,
      accountNumber,
      bankCode,
      description: `Refund for ${deal.shortCode}`,
      metadata: { dealId: deal.id, type: "refund" },
    });
  } catch (err) {
    throw new EscrowError(`Could not verify the refund account: ${(err as Error).message}`);
  }

  const reference = paystack.newTransferReference("rfd", deal.shortCode);
  const { after } = await transition({
    dealId: deal.id,
    from: ["DISPUTED"],
    to: "REFUNDING",
    actorTgId: adminTgId,
    action: "ADMIN_REFUND",
    data: {
      payoutReference: reference,
      payoutKobo: deal.amountPaidKobo,
      payoutStatus: "PENDING",
      refundRecipientCode: recipient.recipient_code,
      resolvedByTgId: adminTgId,
    },
    metadata: {
      reference,
      refundKobo: deal.amountPaidKobo,
      accountName: resolved.account_name,
      accountLast4: accountNumber.slice(-4),
      bankCode,
    },
  });
  await deactivateDva(after);
  return executePayout(after.id);
}

/**
 * Sends the Paystack transfer for a deal in RELEASING / REFUNDING.
 * The transfer reference is stored before calling Paystack, so a retry with the
 * same reference can never double-pay.
 */
async function executePayout(dealId: string): Promise<Deal> {
  const deal = await prisma.deal.findUniqueOrThrow({ where: { id: dealId } });
  if ((deal.status !== "RELEASING" && deal.status !== "REFUNDING") || !deal.payoutReference || deal.payoutKobo === null) {
    throw new EscrowError("Deal is not awaiting a payout.");
  }
  const isRefund = deal.status === "REFUNDING";
  const recipientCode = isRefund
    ? deal.refundRecipientCode
    : (await prisma.user.findUnique({ where: { tgId: deal.sellerTgId } }))?.transferRecipientCode;
  if (!recipientCode) throw new EscrowError("Payout recipient is missing.");

  try {
    const transfer = await paystack.initiateTransfer({
      amountKobo: deal.payoutKobo,
      recipientCode,
      reference: deal.payoutReference,
      reason: `${isRefund ? "Escrow refund" : "Escrow payout"} ${deal.shortCode}`,
    });
    await recordEvent(deal.id, SYSTEM_ACTOR, "TRANSFER_INITIATED", {
      reference: deal.payoutReference,
      transferCode: transfer.transfer_code,
      transferStatus: transfer.status,
      amountKobo: deal.payoutKobo,
    });
    const updated = await prisma.deal.update({ where: { id: deal.id }, data: { payoutTransferCode: transfer.transfer_code } });
    if (transfer.status === "otp") {
      logger.error({ dealId: deal.id }, "Transfer requires OTP — disable transfer OTP on the Paystack dashboard");
    }
    return updated;
  } catch (err) {
    const definitive = err instanceof paystack.PaystackError && err.isDefinitive;
    await prisma.$transaction(async (tx) => {
      await lockDeal(tx, deal.id);
      if (definitive) await tx.deal.update({ where: { id: deal.id }, data: { payoutStatus: "FAILED" } });
      await logEvent(tx, deal.id, SYSTEM_ACTOR, "TRANSFER_INIT_FAILED", {
        reference: deal.payoutReference,
        definitive,
        error: (err as Error).message,
      });
    }, TX_OPTS);
    logger.error({ err, dealId: deal.id }, "Payout initiation failed");
    return prisma.deal.findUniqueOrThrow({ where: { id: deal.id } });
  }
}

/**
 * Admin: retry a stuck/failed payout. Verifies the previous reference at Paystack first
 * so a payout that actually went through is never sent twice.
 */
export async function retryPayout(shortCode: string, adminTgId: bigint): Promise<{ deal: Deal; message: string }> {
  const deal = await getDealByCode(shortCode);
  if (deal.status !== "RELEASING" && deal.status !== "REFUNDING") {
    throw new EscrowError(`Deal is ${deal.status}; only RELEASING/REFUNDING deals have payouts to retry.`);
  }
  return withDealMutex(deal.id, async () => {
    if (deal.payoutReference) {
      try {
        const existing = await paystack.verifyTransfer(deal.payoutReference);
        if (existing.status === "success") {
          const applied = await applyTransferOutcome(deal.payoutReference, "transfer.success", { manual: true });
          return { deal: applied && "deal" in applied ? applied.deal : deal, message: "Previous transfer had already succeeded — deal finalised." };
        }
        if (["pending", "otp", "received"].includes(existing.status)) {
          return { deal, message: `Previous transfer is still ${existing.status} at Paystack. Not retrying.` };
        }
      } catch (err) {
        if (!(err instanceof paystack.PaystackError && err.httpStatus === 404)) {
          throw new EscrowError(`Could not verify the previous transfer: ${(err as Error).message}`);
        }
      }
    }
    const reference = paystack.newTransferReference(deal.status === "REFUNDING" ? "rfd" : "rel", deal.shortCode);
    await prisma.$transaction(async (tx) => {
      const locked = await lockDeal(tx, deal.id);
      if (locked.status !== deal.status) throw new EscrowError("Deal changed state; please re-check.");
      await tx.deal.update({ where: { id: deal.id }, data: { payoutReference: reference, payoutStatus: "PENDING", payoutTransferCode: null } });
      await logEvent(tx, deal.id, adminTgId, "PAYOUT_RETRY", { oldReference: deal.payoutReference, reference });
    }, TX_OPTS);
    const updated = await executePayout(deal.id);
    return { deal: updated, message: updated.payoutStatus === "FAILED" ? "Retry failed — check logs." : "Payout re-initiated." };
  });
}

export async function raiseDispute(shortCode: string, actorTgId: bigint, reason?: string): Promise<Deal> {
  const deal = await getDealByCode(shortCode);
  if (deal.buyerTgId !== actorTgId && deal.sellerTgId !== actorTgId) {
    throw new EscrowError("Only the buyer or seller on this deal can raise a dispute.");
  }
  const { after } = await transition({
    dealId: deal.id,
    from: ["AWAITING_PAYMENT", "FUNDED", "DELIVERED"],
    to: "DISPUTED",
    actorTgId,
    action: "DISPUTE_RAISED",
    data: { disputeReason: reason?.slice(0, 2000) ?? null, disputedByTgId: actorTgId },
    metadata: { reason: reason ?? null },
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
// Webhook processing (Paystack)
// ---------------------------------------------------------------------------

export type ChargeOutcome =
  | { kind: "DUPLICATE" }
  | { kind: "UNMATCHED"; accountNumber: string | null; amountKobo: bigint }
  | { kind: "FUNDED"; deal: Deal; paidKobo: bigint; overpaidKobo: bigint }
  | { kind: "UNDERPAID"; deal: Deal; paidKobo: bigint; outstandingKobo: bigint }
  | { kind: "LATE_PAYMENT"; deal: Deal; paidKobo: bigint };

export interface ChargeSuccessData {
  reference: string;
  amount: number;
  currency?: string;
  status?: string;
  channel?: string;
  authorization?: { receiver_bank_account_number?: string | null; channel?: string } | null;
  metadata?: { receiver_account_number?: string } | string | null;
  customer?: { customer_code?: string } | null;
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

export async function handleChargeSuccess(data: ChargeSuccessData): Promise<ChargeOutcome> {
  const webhookKey = `charge.success:${data.reference}`;
  const already = await prisma.processedWebhook.findUnique({ where: { reference: webhookKey } });
  if (already) return { kind: "DUPLICATE" };

  // Double-check the payment with Paystack rather than trusting the payload alone.
  const verified = await paystack.verifyTransaction(data.reference);
  if (verified.status !== "success" || verified.currency !== "NGN") {
    throw new Error(`Transaction ${data.reference} not successful on verification (${verified.status} ${verified.currency})`);
  }
  const paidKobo = BigInt(verified.amount);

  const meta = typeof data.metadata === "object" && data.metadata ? data.metadata : undefined;
  const accountNumber = data.authorization?.receiver_bank_account_number ?? meta?.receiver_account_number ?? null;
  const customerCode = data.customer?.customer_code ?? null;

  return prisma.$transaction(async (tx): Promise<ChargeOutcome> => {
    if (!(await claimWebhook(tx, webhookKey, "charge.success"))) return { kind: "DUPLICATE" };

    const match = await tx.deal.findFirst({
      where: accountNumber
        ? { virtualAccountNumber: accountNumber }
        : customerCode
          ? { paystackCustomerCode: customerCode }
          : { id: "__none__" },
      select: { id: true },
    });
    if (!match) return { kind: "UNMATCHED", accountNumber, amountKobo: paidKobo };

    const deal = await lockDeal(tx, match.id);
    const totalPaid = deal.amountPaidKobo + paidKobo;
    const expected = feeBreakdown(deal).buyerPaysKobo;
    const baseData: Prisma.DealUpdateInput = { amountPaidKobo: totalPaid, paymentReference: data.reference };

    if (deal.status !== "AWAITING_PAYMENT") {
      // Money arrived for a deal that is not waiting for it (cancelled, already funded, disputed...).
      const toDispute = deal.status === "CANCELLED";
      const updated = await tx.deal.update({
        where: { id: deal.id },
        data: {
          ...baseData,
          ...(toDispute
            ? { status: "DISPUTED", disputeReason: "Payment received after the deal was cancelled — needs admin refund.", disputedByTgId: SYSTEM_ACTOR }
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
      await logEvent(tx, deal.id, SYSTEM_ACTOR, "UNDERPAID", {
        reference: data.reference,
        paidKobo,
        totalPaidKobo: totalPaid,
        expectedKobo: expected,
      });
      return { kind: "UNDERPAID", deal: updated, paidKobo, outstandingKobo: expected - totalPaid };
    }

    const updated = await tx.deal.update({
      where: { id: deal.id },
      data: { ...baseData, status: "FUNDED", fundedAt: new Date() },
    });
    await logEvent(tx, deal.id, SYSTEM_ACTOR, "FUNDED", {
      from: deal.status,
      to: "FUNDED",
      reference: data.reference,
      paidKobo,
      totalPaidKobo: totalPaid,
      expectedKobo: expected,
      overpaidKobo: totalPaid - expected,
    });
    return { kind: "FUNDED", deal: updated, paidKobo, overpaidKobo: totalPaid - expected };
  }, TX_OPTS);
}

export type TransferOutcome =
  | { kind: "DUPLICATE" }
  | { kind: "UNMATCHED"; reference: string }
  | { kind: "IGNORED"; deal: Deal }
  | { kind: "RELEASED" | "REFUNDED"; deal: Deal }
  | { kind: "PAYOUT_FAILED"; deal: Deal; event: string };

export async function handleTransferEvent(
  event: "transfer.success" | "transfer.failed" | "transfer.reversed",
  data: { reference: string; transfer_code?: string; status?: string },
): Promise<TransferOutcome> {
  return (await applyTransferOutcome(data.reference, event, { transferCode: data.transfer_code })) ?? { kind: "DUPLICATE" };
}

async function applyTransferOutcome(
  reference: string,
  event: "transfer.success" | "transfer.failed" | "transfer.reversed",
  extra: Record<string, unknown>,
): Promise<TransferOutcome | null> {
  return prisma.$transaction(async (tx): Promise<TransferOutcome | null> => {
    if (!(await claimWebhook(tx, `${event}:${reference}`, event))) return null;
    const match = await tx.deal.findUnique({ where: { payoutReference: reference }, select: { id: true } });
    if (!match) return { kind: "UNMATCHED", reference };
    const deal = await lockDeal(tx, match.id);

    if (deal.status !== "RELEASING" && deal.status !== "REFUNDING") {
      await logEvent(tx, deal.id, SYSTEM_ACTOR, "TRANSFER_EVENT_IGNORED", { event, reference, status: deal.status, ...extra });
      return { kind: "IGNORED", deal };
    }

    if (event === "transfer.success") {
      const to: DealStatus = deal.status === "RELEASING" ? "RELEASED" : "REFUNDED";
      const updated = await tx.deal.update({
        where: { id: deal.id },
        data: { status: to, payoutStatus: "SUCCESS", releasedAt: new Date() },
      });
      await logEvent(tx, deal.id, SYSTEM_ACTOR, to, { from: deal.status, to, reference, ...extra });
      return { kind: to, deal: updated };
    }

    const updated = await tx.deal.update({ where: { id: deal.id }, data: { payoutStatus: "FAILED" } });
    await logEvent(tx, deal.id, SYSTEM_ACTOR, event === "transfer.failed" ? "TRANSFER_FAILED" : "TRANSFER_REVERSED", {
      reference,
      ...extra,
    });
    return { kind: "PAYOUT_FAILED", deal: updated, event };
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
  const [total, active, disputed, payoutIssues, released] = await Promise.all([
    prisma.deal.count(),
    prisma.deal.count({ where: { status: { in: ACTIVE_STATUSES } } }),
    prisma.deal.count({ where: { status: "DISPUTED" } }),
    prisma.deal.count({ where: { payoutStatus: "FAILED", status: { in: ["RELEASING", "REFUNDING"] } } }),
    prisma.deal.aggregate({ where: { status: "RELEASED" }, _sum: { amountKobo: true, feeKobo: true }, _count: true }),
  ]);
  const escrowHeld = await prisma.deal.aggregate({
    where: { status: { in: ["FUNDED", "DELIVERED", "DISPUTED", "RELEASING", "REFUNDING"] } },
    _sum: { amountPaidKobo: true },
  });
  return {
    total,
    active,
    disputed,
    payoutIssues,
    releasedCount: released._count,
    volumeKobo: released._sum.amountKobo ?? 0n,
    feesKobo: released._sum.feeKobo ?? 0n,
    heldKobo: escrowHeld._sum.amountPaidKobo ?? 0n,
  };
}
