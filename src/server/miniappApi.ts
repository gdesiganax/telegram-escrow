import crypto from "node:crypto";
import express, { type NextFunction, type Request, type Response, Router } from "express";
import { InlineKeyboard } from "grammy";
import type { Deal, DealEvent, User } from "@prisma/client";
import { z } from "zod";
import { env } from "../config/env";
import { prisma } from "../db/prisma";
import { bot } from "../bot/context";
import { upsertTelegramUser } from "../bot/users";
import { bankShortName, listBankOptions, saveBankDetails } from "../services/bankAccounts";
import { can, getAdminAccess, type AdminAccess } from "../services/admins";
import { ACTIVE_STATUSES, EscrowError, addDisputeReason, buyerDisputeOpensAt, calculateFee, createDeal, ensureCheckout, feeBreakdown, hasPayoutBank } from "../services/escrow";
import { getSettings } from "../services/settings";
import * as actions from "../bot/dealActions";
import { parseGroupToken } from "../bot/links";
import { findUserByRef } from "../bot/users";
import { nairaToKobo } from "../utils/format";
import { adminRouter } from "./adminApi";
import * as paystack from "../services/paystack";
import { escapeHtml, formatNaira, maskAccount } from "../utils/format";
import { logger } from "../utils/logger";

// ---------------------------------------------------------------------------
// initData verification
// ---------------------------------------------------------------------------

export interface TgWebAppUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

declare module "express-serve-static-core" {
  interface Request {
    tgUser?: TgWebAppUser;
    /** Set by requireTelegramAuth: the caller's admin access, or null. */
    admin?: AdminAccess | null;
  }
}

export type InitDataResult = { ok: true; user: TgWebAppUser; authDate: number } | { ok: false; reason: string };

/**
 * Validates Telegram Mini App initData:
 *   secret = HMAC_SHA256(key="WebAppData", msg=BOT_TOKEN)
 *   hash   = hex(HMAC_SHA256(key=secret, msg=data_check_string))
 * where data_check_string is every field except `hash`, sorted by key, as "key=value" joined by "\n".
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyInitData(initData: string, botToken: string, maxAgeSec: number, nowSec = Math.floor(Date.now() / 1000)): InitDataResult {
  if (!initData || initData.length > 8192) return { ok: false, reason: "missing" };
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return { ok: false, reason: "no hash" };
  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = crypto.createHmac("sha256", secret).update(dataCheckString).digest();
  const given = Buffer.from(hash, "hex");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: "bad signature" };

  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || authDate <= 0) return { ok: false, reason: "no auth_date" };
  if (nowSec - authDate > maxAgeSec) return { ok: false, reason: "expired" };
  if (authDate - nowSec > 60) return { ok: false, reason: "auth_date in the future" };

  try {
    const user = JSON.parse(params.get("user") ?? "") as TgWebAppUser;
    if (!user || typeof user.id !== "number" || typeof user.first_name !== "string") return { ok: false, reason: "bad user" };
    return { ok: true, user, authDate };
  } catch {
    return { ok: false, reason: "bad user" };
  }
}

async function requireTelegramAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const result = verifyInitData(req.header("x-telegram-init-data") ?? "", env.BOT_TOKEN, env.MINIAPP_INITDATA_MAX_AGE);
  if (!result.ok) {
    res.status(401).json({ error: result.reason === "expired" ? "Session expired. Please reopen the Mini App." : "Unauthorized" });
    return;
  }
  req.tgUser = result.user;
  try {
    req.admin = await getAdminAccess(result.user.id);
  } catch (err) {
    next(err);
    return;
  }
  next();
}

/** Simple fixed-window rate limiter keyed by Telegram user. */
export function rateLimit(name: string, max: number, windowMs: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, windowMs).unref();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${name}:${req.tgUser?.id ?? req.ip}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (++entry.count > max) {
      res.status(429).json({ error: "Too many requests. Please wait a moment." });
      return;
    }
    next();
  };
}

/** Wraps async handlers; EscrowError → 400 with its message, ZodError → 400, else 500. */
export function handler(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: err.issues[0]?.message ?? "Invalid request" });
      } else if (err instanceof EscrowError) {
        res.status(400).json({ error: err.message });
      } else {
        logger.error({ err, path: req.path, tgId: req.tgUser?.id }, "Mini App API error");
        res.status(500).json({ error: "Something went wrong. Please try again." });
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

type Role = "BUYER" | "SELLER" | "ADMIN";

export const money = (kobo: bigint) => ({ kobo: kobo.toString(), naira: formatNaira(kobo) });

export function publicUser(u: User | undefined, tgId: bigint) {
  return { tgId: tgId.toString(), username: u?.username ?? null, firstName: u?.firstName ?? null };
}

const EVENT_LABELS: Record<string, string> = {
  CREATED: "Deal created by buyer",
  ACCEPTED: "Seller accepted the deal",
  CHECKOUT_CREATED: "Payment link created",
  DECLINED_BY_SELLER: "Seller declined the deal",
  WITHDRAWN_BY_BUYER: "Buyer withdrew the deal",
  CANCELLED: "Deal cancelled",
  UNDERPAID: "Partial payment received",
  FUNDED: "Payment received — deal funded",
  LATE_PAYMENT: "Payment received after deal closed",
  DELIVERED: "Seller marked as delivered",
  RELEASE_CONFIRMED: "Buyer released funds — payout to seller pending",
  SETTLED_TO_SELLER: "Seller paid",
  SETTLED_TO_BUYER: "Buyer refunded",
  PAYSTACK_REFUND_REQUESTED: "Refund requested through Paystack",
  PAYSTACK_REFUND_FAILED: "Paystack refund failed — admins notified",
  RELEASED: "Seller paid",
  REFUNDED: "Buyer refunded",
  ADMIN_FROZE: "Admin froze the deal for review",
  ADMIN_CANCELLED: "Admin cancelled the deal",
  DISPUTE_RAISED: "Dispute raised — funds frozen",
  DISPUTE_DETAILS: "Dispute details added",
  ADMIN_RELEASE: "Admin resolved dispute: release to seller",
  ADMIN_REFUND: "Admin resolved dispute: refund to buyer",
};
/** Internal events not shown to buyers/sellers. */
const INTERNAL_EVENTS = new Set(["DVA_FAILED", "TRANSFER_EVENT_IGNORED", "CHECKOUT_FAILED", "CHECKOUT_CREATED"]);

function metaKobo(meta: unknown, key: string): bigint | null {
  if (meta && typeof meta === "object" && key in meta) {
    const v = (meta as Record<string, unknown>)[key];
    if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
    if (typeof v === "number") return BigInt(Math.trunc(v));
  }
  return null;
}

function serializeEvent(e: DealEvent, deal: Deal, isAdmin: boolean) {
  const actor = e.actorTgId === 0n ? "SYSTEM" : e.actorTgId === deal.buyerTgId ? "BUYER" : e.actorTgId === deal.sellerTgId ? "SELLER" : "ADMIN";
  const paid = metaKobo(e.metadata, "paidKobo");
  const payout = metaKobo(e.metadata, "amountKobo");
  const detail =
    paid !== null && ["FUNDED", "UNDERPAID", "LATE_PAYMENT"].includes(e.action)
      ? `${formatNaira(paid)} received`
      : (e.action === "SETTLED_TO_SELLER" || e.action === "SETTLED_TO_BUYER") && payout !== null
        ? formatNaira(payout)
        : null;
  return {
    id: e.id,
    action: e.action,
    label: EVENT_LABELS[e.action] ?? e.action.replace(/_/g, " ").toLowerCase(),
    detail,
    actor,
    createdAt: e.createdAt.toISOString(),
    ...(isAdmin ? { metadata: e.metadata } : {}),
  };
}

/** Adds when the buyer may open a dispute (ISO time), so the app can show the lock instead of the button. */
async function withBuyerLock<T extends { role: string }>(view: T, deal: Deal): Promise<T & { buyerDisputeOpensAt: string | null }> {
  const opensAt = view.role === "BUYER" ? await buyerDisputeOpensAt(deal) : null;
  return { ...view, buyerDisputeOpensAt: opensAt?.toISOString() ?? null };
}

export function serializeDeal(deal: Deal & { events?: DealEvent[] }, viewer: bigint, users: Map<string, User>, access: AdminAccess | null) {
  const isAdmin = can(access, "deals") || can(access, "payouts");
  const role: Role = deal.buyerTgId === viewer ? "BUYER" : deal.sellerTgId === viewer ? "SELLER" : "ADMIN";
  const isBuyer = role === "BUYER";
  const f = feeBreakdown(deal);
  const buyer = publicUser(users.get(deal.buyerTgId.toString()), deal.buyerTgId);
  const seller = publicUser(users.get(deal.sellerTgId.toString()), deal.sellerTgId);
  const outstanding = f.buyerPaysKobo > deal.amountPaidKobo ? f.buyerPaysKobo - deal.amountPaidKobo : 0n;

  return {
    id: deal.id,
    shortCode: deal.shortCode,
    status: deal.status,
    role,
    isActive: ACTIVE_STATUSES.includes(deal.status),
    buyer,
    seller,
    counterparty: role === "SELLER" ? buyer : seller,
    terms: deal.terms,
    feePayer: deal.feePayer,
    amount: money(deal.amountKobo),
    fee: money(deal.feeKobo),
    total: money(f.buyerPaysKobo),
    sellerReceives: money(f.sellerReceivesKobo),
    amountPaid: money(deal.amountPaidKobo),
    outstanding: money(outstanding),
    canPay: isBuyer && deal.status === "AWAITING_PAYMENT" && outstanding > 0n,
    disputeReason: deal.disputeReason,
    payoutStatus: deal.payoutStatus,
    payout: deal.payoutKobo !== null ? money(deal.payoutKobo) : null,
    settlementNote: deal.status === "RELEASED" || deal.status === "REFUNDED" || isAdmin ? deal.settlementNote : null,
    settledAt: deal.settledAt?.toISOString() ?? null,
    fundedAt: deal.fundedAt?.toISOString() ?? null,
    releasedAt: deal.releasedAt?.toISOString() ?? null,
    createdAt: deal.createdAt.toISOString(),
    updatedAt: deal.updatedAt.toISOString(),
    events: (deal.events ?? []).filter((e) => isAdmin || !INTERNAL_EVENTS.has(e.action)).map((e) => serializeEvent(e, deal, isAdmin)),
    admin: isAdmin
      ? {
          paymentReference: deal.paymentReference,
          paystackRefundId: deal.paystackRefundId,
          groupChatId: deal.groupChatId.toString(),
          // Full payout bank details only for people who make payouts.
          sellerBank: can(access, "payouts") ? bankDetails(users.get(deal.sellerTgId.toString())) : null,
          buyerBank: can(access, "payouts") ? bankDetails(users.get(deal.buyerTgId.toString())) : null,
        }
      : null,
  };
}

function bankDetails(u: User | undefined) {
  return u && hasPayoutBank(u) ? { bankName: u.bankName, accountNumber: u.accountNumber, accountName: u.accountName } : null;
}

export async function usersFor(deals: Deal[]): Promise<Map<string, User>> {
  const ids = [...new Set(deals.flatMap((d) => [d.buyerTgId, d.sellerTgId]))];
  const users = ids.length ? await prisma.user.findMany({ where: { tgId: { in: ids } } }) : [];
  return new Map(users.map((u) => [u.tgId.toString(), u]));
}

function profile(u: User, access: AdminAccess | null) {
  const hasVerifiedBank = hasPayoutBank(u);
  return {
    tgId: u.tgId.toString(),
    username: u.username,
    firstName: u.firstName,
    isBanned: u.isBanned,
    admin: access ? { isOwner: access.isOwner, permissions: access.permissions } : null,
    hasVerifiedBank,
    bank: hasVerifiedBank
      ? {
          bankName: u.bankName,
          bankShortName: bankShortName(u.bankCode, u.bankName),
          bankCode: u.bankCode,
          accountNumber: u.accountNumber,
          accountName: u.accountName,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const ResolveBody = z.object({
  bankCode: z.string().trim().regex(/^[0-9A-Za-z-]{2,16}$/, "Choose a bank"),
  accountNumber: z.string().trim().regex(/^\d{10}$/, "Account number must be exactly 10 digits"),
});
const SaveBody = ResolveBody.extend({
  // Accepted for API compatibility; the server always uses Paystack's bank list and resolved account name.
  bankName: z.string().trim().max(128).optional(),
  accountName: z.string().trim().max(191).optional(),
});

const CreateDealBody = z.object({
  groupId: z.string().regex(/^-?\d{1,20}$/, "Choose a group"),
  seller: z.string().trim().min(2, "Enter the seller's @username").max(64),
  amount: z.string().trim().min(1, "Enter an amount").max(20),
  terms: z.string().trim().min(3, "Describe what the deal is for").max(1500),
  feePayer: z.enum(["BUYER", "SELLER", "SPLIT"]).default("BUYER"),
});

const CreateServiceOfferBody = z.object({
  groupId: z.string().regex(/^-?\d{1,20}$/, "Choose a group"),
  description: z.string().trim().min(3, "Describe the service").max(1500),
  location: z.string().trim().min(2, "Enter a location").max(255),
  sessionType: z.enum(["ST", "OVN"]),
  amount: z.string().trim().min(1, "Enter a price").max(20),
});

const ActBody = z.object({
  action: z.enum(["accept", "decline", "cancel", "deliver", "release", "dispute", "dispute_note"]),
  reason: z.string().trim().max(1000).optional(),
});

/** True if the user is currently in the group (the bot must be a member to ask). */
async function isGroupMember(chatId: bigint, userId: number): Promise<boolean> {
  try {
    const m = await bot.api.getChatMember(Number(chatId), userId);
    return m.status === "creator" || m.status === "administrator" || m.status === "member" || (m.status === "restricted" && m.is_member);
  } catch {
    return false;
  }
}

export function miniappRouter(): Router {
  const router = Router();

  // Allow a separately-hosted Mini App origin (same-origin hosting needs no CORS).
  const allowedOrigin = env.MINIAPP_URL ? new URL(env.MINIAPP_URL).origin : null;
  router.use((req, res, next) => {
    const origin = req.header("origin");
    if (origin && origin === allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Telegram-Init-Data");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.use(express.json({ limit: "16kb" }));
  router.use(requireTelegramAuth);

  router.get(
    "/me",
    handler(async (req, res) => {
      const t = req.tgUser!;
      const user = await upsertTelegramUser({ id: t.id, is_bot: false, first_name: t.first_name, last_name: t.last_name, username: t.username });
      const me = user.tgId;
      const [buyingActive, sellingActive, disputed] = await Promise.all([
        prisma.deal.count({ where: { buyerTgId: me, status: { in: ACTIVE_STATUSES } } }),
        prisma.deal.count({ where: { sellerTgId: me, status: { in: ACTIVE_STATUSES } } }),
        prisma.deal.count({ where: { status: "DISPUTED", OR: [{ buyerTgId: me }, { sellerTgId: me }] } }),
      ]);
      res.json({ ...profile(user, req.admin ?? null), counts: { buyingActive, sellingActive, disputed } });
    }),
  );

  router.get(
    "/banks",
    handler(async (_req, res) => {
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.json({ banks: await listBankOptions() });
    }),
  );

  router.post(
    "/bank/resolve",
    rateLimit("resolve", 15, 60_000),
    handler(async (req, res) => {
      const body = ResolveBody.parse(req.body);
      try {
        const r = await paystack.resolveAccount(body.accountNumber, body.bankCode);
        res.json({ accountName: r.account_name, accountNumber: r.account_number });
      } catch (err) {
        if (err instanceof paystack.PaystackError && err.isDefinitive) {
          res.status(422).json({ error: "Could not resolve this account. Check the number and bank." });
          return;
        }
        if (err instanceof paystack.PaystackError) {
          // Network error, timeout or a non-Paystack reply: tell the user it is temporary, not their input.
          logger.error({ err: err.message, status: err.httpStatus }, "Account resolve failed upstream");
          res.status(502).json({ error: "Couldn't reach Paystack to verify the account. Please try again in a moment." });
          return;
        }
        throw err;
      }
    }),
  );

  router.post(
    "/bank/save",
    rateLimit("save", 5, 60_000),
    handler(async (req, res) => {
      const body = SaveBody.parse(req.body);
      const t = req.tgUser!;
      const user = await saveBankDetails({
        tgId: BigInt(t.id),
        username: t.username ?? null,
        firstName: t.first_name,
        lastName: t.last_name ?? null,
        bankCode: body.bankCode,
        accountNumber: body.accountNumber,
      });
      logger.info({ tgId: t.id }, "Payout bank saved via Mini App");
      await bot.api
        .sendMessage(
          t.id,
          `✅ <b>Payout bank saved</b>\n${escapeHtml(user.accountName ?? "")}\n${escapeHtml(user.bankName ?? "")} — ${maskAccount(user.accountNumber)}\n\nYou can now sell through escrow in any group I'm in.`,
          { parse_mode: "HTML" },
        )
        .catch((err) => logger.debug({ err }, "Could not send bank confirmation DM"));
      res.json(profile(user, req.admin ?? null));
    }),
  );

  router.get(
    "/deals",
    handler(async (req, res) => {
      const me = BigInt(req.tgUser!.id);
      const deals = await prisma.deal.findMany({
        where: { OR: [{ buyerTgId: me }, { sellerTgId: me }] },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { events: { orderBy: { createdAt: "desc" }, take: 3 } },
      });
      const users = await usersFor(deals);
      res.json({ deals: deals.map((d) => serializeDeal(d, me, users, req.admin ?? null)) });
    }),
  );

  router.get(
    "/deals/:id",
    handler(async (req, res) => {
      const me = BigInt(req.tgUser!.id);
      const id = String(req.params.id);
      const deal = await prisma.deal.findFirst({
        where: /^ESC-/i.test(id) ? { shortCode: id.toUpperCase() } : { id },
        include: { events: { orderBy: { createdAt: "asc" } } },
      });
      // Same 404 for "missing" and "not yours", so deal IDs cannot be probed.
      const staff = can(req.admin ?? null, "deals") || can(req.admin ?? null, "payouts");
      if (!deal || (deal.buyerTgId !== me && deal.sellerTgId !== me && !staff)) {
        res.status(404).json({ error: "Deal not found" });
        return;
      }
      const users = await usersFor([deal]);
      res.json({ deal: await withBuyerLock(serializeDeal(deal, me, users, req.admin ?? null), deal) });
    }),
  );

  // Buyer: get (or create) the Paystack checkout link for what is still owed.
  router.post(
    "/deals/:id/checkout",
    rateLimit("checkout", 10, 60_000),
    handler(async (req, res) => {
      const me = BigInt(req.tgUser!.id);
      const deal = await prisma.deal.findUnique({ where: { id: String(req.params.id) } });
      if (!deal || deal.buyerTgId !== me) {
        res.status(404).json({ error: "Deal not found" });
        return;
      }
      const { url, outstandingKobo } = await ensureCheckout(deal.shortCode);
      res.json({ url, amount: money(outstandingKobo) });
    }),
  );

  // ---- Creating deals from the Mini App ----

  router.get(
    "/config",
    handler(async (_req, res) => {
      const s = await getSettings();
      res.json({ feePercent: s.feePercent, feeBps: s.feeBps, min: money(s.minKobo), max: money(s.maxKobo), paused: s.paused, buyerLockHours: s.buyerLockHours });
    }),
  );

  /** Groups the user can post a deal in: the one the app was opened from (signed token) plus others they share with the bot. */
  router.get(
    "/groups",
    handler(async (req, res) => {
      const me = req.tgUser!.id;
      const fromToken = parseGroupToken(typeof req.query.token === "string" ? req.query.token : null);
      const active = await prisma.chatGroup.findMany({ where: { isActive: true }, orderBy: { updatedAt: "desc" }, take: 40 });
      const checks = await Promise.all(active.map(async (g) => ((await isGroupMember(g.chatId, me)) ? g : null)));
      const groups = checks.filter((g): g is NonNullable<typeof g> => g !== null).map((g) => ({ id: g.chatId.toString(), title: g.title ?? "Group" }));
      const current = fromToken !== null ? (groups.find((g) => g.id === fromToken.toString()) ?? null) : null;
      res.json({ current, groups });
    }),
  );

  router.post(
    "/users/lookup",
    rateLimit("lookup", 30, 60_000),
    handler(async (req, res) => {
      const { username } = z.object({ username: z.string().trim().min(2).max(64) }).parse(req.body);
      const u = await findUserByRef(username.startsWith("@") ? username : /^\d+$/.test(username) ? username : `@${username}`);
      if (!u) {
        res.status(404).json({ error: "This person hasn't used the bot yet. Ask them to open the Escrow app once, then try again." });
        return;
      }
      if (u.tgId === BigInt(req.tgUser!.id)) {
        res.status(400).json({ error: "You can't create a deal with yourself." });
        return;
      }
      res.json({ tgId: u.tgId.toString(), username: u.username, firstName: u.firstName, hasBank: hasPayoutBank(u), isBanned: u.isBanned });
    }),
  );

  router.post(
    "/deals",
    rateLimit("create", 10, 60_000),
    handler(async (req, res) => {
      const body = CreateDealBody.parse(req.body);
      const me = BigInt(req.tgUser!.id);
      const groupId = BigInt(body.groupId);
      const group = await prisma.chatGroup.findUnique({ where: { chatId: groupId } });
      if (!group?.isActive || !(await isGroupMember(groupId, req.tgUser!.id))) {
        throw new EscrowError("You can only create deals in a group you're in, where the bot is also a member.");
      }
      const buyer = await prisma.user.findUnique({ where: { tgId: me } });
      const seller = await findUserByRef(body.seller);
      if (!buyer) throw new EscrowError("Please reopen the app.");
      if (!seller) throw new EscrowError("Seller not found. Ask them to open the Escrow app once.");
      const amountKobo = nairaToKobo(body.amount);
      if (!amountKobo) throw new EscrowError("Enter a valid amount.");
      const deal = await createDeal({ groupChatId: groupId, buyer, seller, amountKobo, terms: body.terms, feePayer: body.feePayer });
      await actions.announceNewDeal(deal, seller);
      logger.info({ dealId: deal.id, via: "miniapp" }, "Deal created");
      res.json({ id: deal.id, shortCode: deal.shortCode });
    }),
  );

  router.post(
    "/service-offers",
    rateLimit("service-offer", 10, 60_000),
    handler(async (req, res) => {
      const body = CreateServiceOfferBody.parse(req.body);
      const seller = await prisma.user.findUnique({ where: { tgId: BigInt(req.tgUser!.id) } });
      if (!seller) throw new EscrowError("Please reopen the app.");
      if (seller.isBanned) throw new EscrowError("Your account is restricted.");
      if (!hasPayoutBank(seller)) throw new EscrowError("Set up a verified payout bank before posting a service offer.");

      const groupId = BigInt(body.groupId);
      const group = await prisma.chatGroup.findUnique({ where: { chatId: groupId } });
      if (!group?.isActive || !(await isGroupMember(groupId, req.tgUser!.id))) {
        throw new EscrowError("You can only post offers in a group you're in, where the bot is also a member.");
      }
      const amountKobo = nairaToKobo(body.amount);
      if (!amountKobo) throw new EscrowError("Enter a valid price.");
      const settings = await getSettings();
      if (settings.paused) throw new EscrowError("Escrow is temporarily paused.");
      if (amountKobo < settings.minKobo || amountKobo > settings.maxKobo) {
        throw new EscrowError(`Price must be between ${formatNaira(settings.minKobo)} and ${formatNaira(settings.maxKobo)}.`);
      }
      const feeKobo = calculateFee(amountKobo, settings.feeBps);
      const shortCode = `ESC-${crypto.randomInt(1000, 100000)}`;
      const terms = `Service: ${body.description}\nLocation: ${body.location}\nSession Type: ${body.sessionType}\nPrice: ${formatNaira(amountKobo)}`;
      const deal = await prisma.$transaction(async (tx) => {
        const created = await tx.deal.create({
          data: {
            shortCode,
            groupChatId: groupId,
            buyerTgId: 0n,
            sellerTgId: seller.tgId,
            amountKobo,
            feeKobo,
            feePayer: "BUYER",
            status: "PENDING_ACCEPT",
            terms,
          },
        });
        await tx.dealEvent.create({
          data: {
            dealId: created.id,
            actorTgId: seller.tgId,
            action: "SERVICE_OFFER_CREATED",
            metadata: { offer: true, description: body.description, location: body.location, sessionType: body.sessionType, amountKobo: amountKobo.toString() },
          },
        });
        return created;
      });
      const sellerName = seller.username ? `@${escapeHtml(seller.username)}` : escapeHtml(seller.firstName);
      const keyboard = new InlineKeyboard()
        .text("🛡 Book & Pay Escrow (Client)", `offer:book:${deal.id}`)
        .row()
        .text("❌ Cancel Offer", `offer:cancel:${deal.id}`);
      const card = await bot.api.sendMessage(Number(groupId), [
        "🏷 <b>Service Offer</b>",
        `Seller: ${sellerName}`,
        `Service: ${escapeHtml(body.description)}`,
        `Location: ${escapeHtml(body.location)}`,
        `Session Type: <b>${body.sessionType}</b>`,
        `Price: <b>${formatNaira(amountKobo)}</b>`,
        `Code: <code>${deal.shortCode}</code>`,
        "",
        "Available — first client to book it wins.",
      ].join("\n"), { parse_mode: "HTML", reply_markup: keyboard });
      await prisma.deal.update({ where: { id: deal.id }, data: { groupMessageId: card.message_id } });
      res.json({ id: deal.id, shortCode: deal.shortCode });
    }),
  );

  /** Buyer/seller actions from the deal screen (same rules and notifications as the group buttons). */
  router.post(
    "/deals/:id/act",
    rateLimit("act", 20, 60_000),
    handler(async (req, res) => {
      const body = ActBody.parse(req.body);
      const me = BigInt(req.tgUser!.id);
      const found = await prisma.deal.findUnique({ where: { id: String(req.params.id) } });
      if (!found || (found.buyerTgId !== me && found.sellerTgId !== me)) {
        res.status(404).json({ error: "Deal not found" });
        return;
      }
      const user = await prisma.user.findUnique({ where: { tgId: me } });
      if (user?.isBanned && body.action !== "release") throw new EscrowError("🚫 Your account is restricted from escrow actions.");
      const code = found.shortCode;
      switch (body.action) {
        case "accept":
          await actions.accept(code, me);
          break;
        case "decline":
          await actions.decline(code, me);
          break;
        case "cancel":
          await actions.cancel(code, me);
          break;
        case "deliver":
          await actions.deliver(code, me);
          break;
        case "release":
          await actions.release(code, me);
          break;
        case "dispute":
          await actions.dispute(code, me, body.reason);
          break;
        case "dispute_note":
          if (!body.reason?.trim()) throw new EscrowError("Write what went wrong.");
          await addDisputeReason(code, me, body.reason.trim());
          break;
      }
      const deal = await prisma.deal.findUniqueOrThrow({ where: { id: found.id }, include: { events: { orderBy: { createdAt: "asc" } } } });
      res.json({ deal: await withBuyerLock(serializeDeal(deal, me, await usersFor([deal]), req.admin ?? null), deal) });
    }),
  );

  router.use("/admin", adminRouter());

  return router;
}
