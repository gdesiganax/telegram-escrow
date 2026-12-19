import { type NextFunction, type Request, type Response, Router } from "express";
import type { Deal, Prisma } from "@prisma/client";
import { z } from "zod";
import { isOwner } from "../config/env";
import { prisma } from "../db/prisma";
import { dm, postToGroup, updateGroupCard } from "../bot/cards";
import { broadcastToGroups } from "../bot/handlers/admin";
import { alertPayoutDue, onSettled } from "../bot/notify";
import { findUserByRef } from "../bot/users";
import { ALL_PERMISSIONS, PERMISSIONS, audit, can, grantAdmin, listAdmins, revokeAdmin, type Permission } from "../services/admins";
import * as escrow from "../services/escrow";
import { getSettings, setSetting } from "../services/settings";
import { escapeHtml, formatNaira, nairaToKobo, percentToBps } from "../utils/format";
import { logger } from "../utils/logger";
import { handler, money, rateLimit, serializeDeal, usersFor } from "./miniappApi";

/**
 * Admin API (mounted at /api/miniapp/admin, behind Telegram initData verification).
 * Non-admins get 404 so the admin surface is not discoverable; admins without a permission get 403.
 */
function requireAdmin(...anyOf: Permission[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const access = req.admin ?? null;
    if (!access) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (anyOf.length && !anyOf.some((p) => can(access, p))) {
      res.status(403).json({ error: "You don't have permission for this. Ask the owner to grant it." });
      return;
    }
    next();
  };
}

function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (!req.admin) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!req.admin.isOwner) {
    res.status(403).json({ error: "Only the owner can do this." });
    return;
  }
  next();
}

const actor = (req: Request) => BigInt(req.tgUser!.id);

/** Runs follow-up notifications without failing the request that already succeeded. */
async function quietly(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    logger.error({ err }, `Admin follow-up failed: ${label}`);
  }
}

async function dealWithEvents(id: string) {
  return prisma.deal.findUniqueOrThrow({ where: { id }, include: { events: { orderBy: { createdAt: "asc" } } } });
}

const VIEWS = {
  payouts: { status: "RELEASING" },
  refunds: { status: "REFUNDING" },
  disputes: { status: "DISPUTED" },
  active: { status: { in: escrow.ACTIVE_STATUSES } },
  all: {},
} satisfies Record<string, Prisma.DealWhereInput>;
type View = keyof typeof VIEWS;

const ActionBody = z.object({
  action: z.enum(["release", "refund", "freeze", "cancel", "mark_paid", "paystack_refund"]),
  note: z.string().trim().max(255).optional(),
});

const ACTION_PERMISSION: Record<z.infer<typeof ActionBody>["action"], Permission> = {
  release: "deals",
  refund: "deals",
  freeze: "deals",
  cancel: "deals",
  mark_paid: "payouts",
  paystack_refund: "payouts",
};

const SettingsBody = z.object({
  feePercent: z.string().trim().refine((v) => percentToBps(v) !== null, "Fee must be 0–50% with up to 2 decimals").optional(),
  minNaira: z.string().trim().refine((v) => (nairaToKobo(v) ?? 0n) > 0n, "Minimum must be a positive amount").optional(),
  maxNaira: z.string().trim().refine((v) => (nairaToKobo(v) ?? 0n) > 0n, "Maximum must be a positive amount").optional(),
  paused: z.boolean().optional(),
  memberWelcome: z.boolean().optional(),
  buyerLockHours: z.number().int().min(0, "Use 0–720 hours").max(720, "Use 0–720 hours").optional(),
});

const GrantBody = z.object({
  user: z.string().trim().min(2, "Enter a @username or numeric Telegram ID").max(64),
  permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])).min(1, "Choose at least one permission"),
});

export function adminRouter(): Router {
  const r = Router();

  // ---- Overview ----
  r.get(
    "/overview",
    requireAdmin(),
    handler(async (req, res) => {
      const [stats, settings] = await Promise.all([escrow.dashboardStats(), getSettings()]);
      res.json({
        access: { isOwner: req.admin!.isOwner, permissions: req.admin!.permissions },
        stats: {
          total: stats.total,
          active: stats.active,
          disputed: stats.disputed,
          releasedCount: stats.releasedCount,
          volume: money(stats.volumeKobo),
          fees: money(stats.feesKobo),
          held: money(stats.heldKobo),
          payoutsDue: { count: stats.toPaySellersCount, total: money(stats.toPaySellersKobo) },
          refundsDue: { count: stats.toRefundCount, total: money(stats.toRefundKobo) },
        },
        settings: { feePercent: settings.feePercent, min: money(settings.minKobo), max: money(settings.maxKobo), paused: settings.paused, memberWelcome: settings.memberWelcome, buyerLockHours: settings.buyerLockHours },
        permissionInfo: PERMISSIONS,
      });
    }),
  );

  // ---- Deals ----
  r.get(
    "/deals",
    requireAdmin("deals", "payouts"),
    handler(async (req, res) => {
      const view = (String(req.query.view ?? "active") in VIEWS ? String(req.query.view ?? "active") : "active") as View;
      // People with only the payouts permission see the payout and refund queues, nothing else.
      if (!can(req.admin!, "deals") && view !== "payouts" && view !== "refunds") {
        res.status(403).json({ error: "You can only see the payout and refund queues." });
        return;
      }
      const q = String(req.query.q ?? "").trim();
      const where: Prisma.DealWhereInput = { ...VIEWS[view] };
      if (q) {
        const or: Prisma.DealWhereInput[] = [{ shortCode: { contains: q.toUpperCase() } }];
        const person = await findUserByRef(q);
        if (person) or.push({ buyerTgId: person.tgId }, { sellerTgId: person.tgId });
        where.AND = [{ OR: or }];
      }
      const page = Math.max(1, Number(req.query.page ?? 1) || 1);
      const limit = 10;
      const [total, deals] = await Promise.all([
        prisma.deal.count({ where }),
        prisma.deal.findMany({
          where,
          orderBy: view === "payouts" || view === "refunds" ? { updatedAt: "asc" } : { createdAt: "desc" },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);
      const users = await usersFor(deals);
      res.json({ deals: deals.map((d) => serializeDeal(d, actor(req), users, req.admin!)), pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
    }),
  );

  r.post(
    "/deals/:id/action",
    requireAdmin("deals", "payouts"),
    rateLimit("admin-action", 30, 60_000),
    handler(async (req, res) => {
      const body = ActionBody.parse(req.body);
      if (!can(req.admin!, ACTION_PERMISSION[body.action])) {
        res.status(403).json({ error: "You don't have permission for this action." });
        return;
      }
      const existing = await prisma.deal.findUnique({ where: { id: String(req.params.id) } });
      if (!existing) {
        res.status(404).json({ error: "Deal not found" });
        return;
      }
      const me = actor(req);
      const code = existing.shortCode;
      let deal: Deal;
      switch (body.action) {
        case "release":
          deal = await escrow.releaseFunds(code, me, { adminOverride: true });
          await quietly("release", async () => {
            await updateGroupCard(deal);
            await postToGroup(deal, `⚖️ An admin resolved <b>${deal.shortCode}</b> in favour of the <b>seller</b>. The payout is being processed.`);
            await dm(deal.sellerTgId, `💸 <b>${deal.shortCode}</b> was resolved in your favour. Your payout of ${formatNaira(deal.payoutKobo ?? 0n)} is being processed.`);
            await alertPayoutDue(deal);
          });
          break;
        case "refund":
          deal = await escrow.startRefund(code, me, body.note);
          await quietly("refund", async () => {
            await updateGroupCard(deal);
            if (deal.status === "CANCELLED") {
              await postToGroup(deal, `⚖️ An admin cancelled <b>${deal.shortCode}</b>. No money had been paid.`);
            } else {
              await postToGroup(deal, `⚖️ An admin resolved <b>${deal.shortCode}</b> with a <b>refund to the buyer</b>.`);
              await dm(deal.buyerTgId, `↩️ <b>${deal.shortCode}</b> was resolved with a refund to you of ${formatNaira(deal.payoutKobo ?? 0n)}. It is being processed.`);
              await alertPayoutDue(deal);
            }
          });
          break;
        case "freeze":
          deal = await escrow.adminFreeze(code, me, body.note);
          await quietly("freeze", async () => {
            await updateGroupCard(deal);
            const msg = `🧊 An admin froze <b>${deal.shortCode}</b> for review. No money can move until it is resolved.`;
            await dm(deal.buyerTgId, msg);
            await dm(deal.sellerTgId, msg);
          });
          break;
        case "cancel":
          deal = await escrow.adminCancel(code, me, body.note);
          await quietly("cancel", () => updateGroupCard(deal));
          break;
        case "mark_paid":
          deal = await escrow.markSettled(code, me, body.note);
          await quietly("settled", () => onSettled(deal));
          break;
        case "paystack_refund":
          deal = await escrow.refundViaPaystack(code, me);
          await quietly("paystack refund", () => updateGroupCard(deal));
          break;
      }
      await audit(me, `DEAL_${body.action.toUpperCase()}`, code, { note: body.note ?? null, status: deal.status });
      const full = await dealWithEvents(deal.id);
      res.json({ deal: serializeDeal(full, me, await usersFor([full]), req.admin!) });
    }),
  );

  // ---- Users ----
  r.get(
    "/users",
    requireAdmin("users"),
    handler(async (req, res) => {
      const q = String(req.query.q ?? "").trim().replace(/^@/, "");
      const where: Prisma.UserWhereInput = q
        ? /^\d+$/.test(q)
          ? { tgId: BigInt(q) }
          : { OR: [{ username: { contains: q } }, { firstName: { contains: q } }, { accountName: { contains: q } }] }
        : {};
      const page = Math.max(1, Number(req.query.page ?? 1) || 1);
      const limit = 10;
      const [total, users] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit }),
      ]);
      const admins = new Set((await prisma.adminUser.findMany({ select: { tgId: true } })).map((a) => a.tgId.toString()));
      res.json({
        users: users.map((u) => ({
          tgId: u.tgId.toString(),
          username: u.username,
          firstName: u.firstName,
          isBanned: u.isBanned,
          isOwner: isOwner(u.tgId),
          isAdmin: admins.has(u.tgId.toString()),
          bank: escrow.hasPayoutBank(u) ? { bankName: u.bankName, accountLast4: u.accountNumber!.slice(-4), accountName: u.accountName } : null,
          createdAt: u.createdAt.toISOString(),
        })),
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      });
    }),
  );

  r.post(
    "/users/:tgId/ban",
    requireAdmin("users"),
    handler(async (req, res) => {
      const { banned } = z.object({ banned: z.boolean() }).parse(req.body);
      const raw = String(req.params.tgId);
      if (!/^\d+$/.test(raw)) throw new escrow.EscrowError("Invalid Telegram ID.");
      const target = BigInt(raw);
      if (banned && target === actor(req)) throw new escrow.EscrowError("You cannot ban yourself.");
      if (banned && isOwner(target)) throw new escrow.EscrowError("Owners cannot be banned.");
      const user = await prisma.user.findUnique({ where: { tgId: target } });
      if (!user) throw new escrow.EscrowError("User not found.");
      await prisma.user.update({ where: { tgId: target }, data: { isBanned: banned } });
      await audit(actor(req), banned ? "USER_BANNED" : "USER_UNBANNED", target.toString());
      res.json({ ok: true });
    }),
  );

  // ---- Settings ----
  r.post(
    "/settings",
    requireAdmin("settings"),
    handler(async (req, res) => {
      const body = SettingsBody.parse(req.body);
      const current = await getSettings();
      const minKobo = body.minNaira !== undefined ? nairaToKobo(body.minNaira)! : current.minKobo;
      const maxKobo = body.maxNaira !== undefined ? nairaToKobo(body.maxNaira)! : current.maxKobo;
      if (maxKobo < minKobo) throw new escrow.EscrowError("The maximum must be at least the minimum.");
      if (body.feePercent !== undefined) await setSetting("fee_percent", body.feePercent);
      if (body.minNaira !== undefined) await setSetting("min_deal_naira", body.minNaira.replace(/[₦,\s]/g, ""));
      if (body.maxNaira !== undefined) await setSetting("max_deal_naira", body.maxNaira.replace(/[₦,\s]/g, ""));
      if (body.paused !== undefined) await setSetting("escrow_paused", body.paused ? "true" : "false");
      if (body.buyerLockHours !== undefined) await setSetting("buyer_dispute_lock_hours", String(body.buyerLockHours));
      if (body.memberWelcome !== undefined) await setSetting("member_welcome", body.memberWelcome ? "true" : "false");
      await audit(actor(req), "SETTINGS_CHANGED", null, body);
      const s = await getSettings();
      res.json({ settings: { feePercent: s.feePercent, min: money(s.minKobo), max: money(s.maxKobo), paused: s.paused, memberWelcome: s.memberWelcome, buyerLockHours: s.buyerLockHours } });
    }),
  );

  // ---- Broadcast ----
  r.post(
    "/broadcast",
    requireAdmin("broadcast"),
    rateLimit("admin-broadcast", 3, 60_000),
    handler(async (req, res) => {
      const { message } = z.object({ message: z.string().trim().min(1, "Write a message").max(3500) }).parse(req.body);
      const result = await broadcastToGroups(message);
      await audit(actor(req), "BROADCAST", null, { message: message.slice(0, 500), ...result });
      res.json(result);
    }),
  );

  // ---- Team (owner only) ----
  r.get(
    "/team",
    requireOwner,
    handler(async (_req, res) => {
      res.json({ ...(await listAdmins()), permissionInfo: PERMISSIONS });
    }),
  );

  r.post(
    "/team",
    requireOwner,
    handler(async (req, res) => {
      const body = GrantBody.parse(req.body);
      const ref = body.user.trim();
      const user = await findUserByRef(ref);
      const targetId = user?.tgId ?? (/^\d+$/.test(ref) ? BigInt(ref) : null);
      if (targetId === null) {
        throw new escrow.EscrowError("No user with that username has used the bot yet. Ask them to send /start to the bot, or use their numeric Telegram ID.");
      }
      await grantAdmin(actor(req), targetId, body.permissions);
      await dm(
        targetId,
        `🛠 You have been given <b>admin access</b> to the escrow bot (${body.permissions.map((p) => escapeHtml(p)).join(", ")}).\nSend /admin to open the Admin Panel.`,
      );
      res.json(await listAdmins());
    }),
  );

  r.delete(
    "/team/:tgId",
    requireOwner,
    handler(async (req, res) => {
      const raw = String(req.params.tgId);
      if (!/^\d+$/.test(raw)) throw new escrow.EscrowError("Invalid Telegram ID.");
      await revokeAdmin(actor(req), BigInt(raw));
      res.json(await listAdmins());
    }),
  );

  // ---- Audit log (owner only) ----
  r.get(
    "/audit",
    requireOwner,
    handler(async (_req, res) => {
      const rows = await prisma.adminAudit.findMany({ orderBy: { createdAt: "desc" }, take: 150 });
      const ids = [...new Set(rows.map((r) => r.actorTgId))];
      const users = await prisma.user.findMany({ where: { tgId: { in: ids } } });
      const names = new Map(users.map((u) => [u.tgId.toString(), u.username ? `@${u.username}` : u.firstName]));
      res.json({
        entries: rows.map((r) => ({
          id: r.id,
          actor: names.get(r.actorTgId.toString()) ?? r.actorTgId.toString(),
          action: r.action,
          target: r.target,
          metadata: r.metadata,
          createdAt: r.createdAt.toISOString(),
        })),
      });
    }),
  );

  return r;
}
