import { Composer, InlineKeyboard, type NextFunction } from "grammy";
import type { Deal } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { audit, can, getAdminAccess, type Permission } from "../../services/admins";
import * as escrow from "../../services/escrow";
import * as paystack from "../../services/paystack";
import { getSettings, setSetting } from "../../services/settings";
import { escapeHtml, formatDate, formatNaira, nairaToKobo, percentToBps, userLabel } from "../../utils/format";
import { logger } from "../../utils/logger";
import { chunkMessage, feePayerLabel, formatEvents, postToGroup, statusLabel, updateGroupCard } from "../cards";
import { bot, miniAppUrl, type BotContext } from "../context";
import { alertPayoutDue, onSettled } from "../notify";
import { findUserByRef } from "../users";

export const adminHandlers = new Composer<BotContext>();

/**
 * Middleware: lets the update through only if the sender is an owner, or an admin holding `perm`.
 * Non-admins get the same reply whether a command exists or not.
 */
function requirePerm(perm?: Permission) {
  return async (ctx: BotContext, next: NextFunction): Promise<void> => {
    const access = await getAdminAccess(ctx.from?.id);
    if (!access || (perm && !can(access, perm))) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Admins only.", show_alert: true });
      else await ctx.reply(access ? "⛔ You don't have permission for this. Ask the owner to grant it." : "⛔ This command is restricted to admins.");
      return;
    }
    await next();
  };
}

/** Admins (deals permission), or Telegram administrators of the current group. */
async function adminOrGroupAdmin(ctx: BotContext, next: NextFunction): Promise<void> {
  if (can(await getAdminAccess(ctx.from?.id), "deals")) return next();
  if (ctx.chat && ctx.chat.type !== "private" && ctx.from) {
    const member = await ctx.getChatMember(ctx.from.id).catch(() => null);
    if (member && (member.status === "administrator" || member.status === "creator")) return next();
  }
  await ctx.reply("⛔ This command is restricted to admins.");
}

async function replyLong(ctx: BotContext, text: string, extra: { reply_markup?: InlineKeyboard } = {}) {
  const chunks = chunkMessage(text);
  for (let i = 0; i < chunks.length; i++) {
    await ctx.reply(chunks[i]!, { parse_mode: "HTML", ...(i === chunks.length - 1 ? extra : {}) });
  }
}

function args(ctx: BotContext): string[] {
  return (typeof ctx.match === "string" ? ctx.match : "").trim().split(/\s+/).filter(Boolean);
}

function dealRow(d: Deal, names: Map<string, string>): string {
  const b = names.get(d.buyerTgId.toString()) ?? d.buyerTgId.toString();
  const s = names.get(d.sellerTgId.toString()) ?? d.sellerTgId.toString();
  return `<code>${d.shortCode}</code> · ${formatNaira(d.amountKobo)} · <b>${statusLabel(d.status)}</b>\n    B: ${escapeHtml(b)} → S: ${escapeHtml(s)}`;
}

async function nameMap(deals: Deal[]): Promise<Map<string, string>> {
  const ids = [...new Set(deals.flatMap((d) => [d.buyerTgId, d.sellerTgId]))];
  const users = await prisma.user.findMany({ where: { tgId: { in: ids } } });
  return new Map(users.map((u) => [u.tgId.toString(), u.username ? `@${u.username}` : u.firstName]));
}

/** web_app buttons only work in private chats. */
function panelButton(ctx: BotContext, startapp = "admin"): InlineKeyboard | undefined {
  const url = miniAppUrl(startapp);
  return url && ctx.chat?.type === "private" ? new InlineKeyboard().webApp("🛠 Open Admin Panel", url) : undefined;
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

adminHandlers.command("admin", requirePerm(), async (ctx) => {
  const access = (await getAdminAccess(ctx.from!.id))!;
  const [stats, settings] = await Promise.all([escrow.dashboardStats(), getSettings()]);
  const text = [
    "🛠 <b>Escrow Admin</b>",
    `You: ${access.isOwner ? "<b>Owner</b> (full access)" : `Admin — ${access.permissions.join(", ")}`}`,
    "",
    `💰 Seller payouts due: <b>${stats.toPaySellersCount}</b> (${formatNaira(stats.toPaySellersKobo)})`,
    `↩️ Refunds due: <b>${stats.toRefundCount}</b> (${formatNaira(stats.toRefundKobo)})`,
    `🚨 Disputes: <b>${stats.disputed}</b>`,
    `📂 Active deals: <b>${stats.active}</b> of ${stats.total}`,
    `🔒 Held in escrow: <b>${formatNaira(stats.heldKobo)}</b>`,
    `✅ Completed: <b>${stats.releasedCount}</b> · volume ${formatNaira(stats.volumeKobo)} · fees ${formatNaira(stats.feesKobo)}`,
    "",
    `Fee ${escapeHtml(settings.feePercent)}% · Limits ${formatNaira(settings.minKobo)} – ${formatNaira(settings.maxKobo)} · ${settings.paused ? "⏸ PAUSED" : "▶️ Accepting deals"}`,
    "",
    panelButton(ctx) ? "Manage everything in the Admin Panel:" : "Open a private chat with me to use the Admin Panel.",
  ].join("\n");
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: panelButton(ctx) });
});

// ---------------------------------------------------------------------------
// Deal inspection
// ---------------------------------------------------------------------------

adminHandlers.command("activedeals", adminOrGroupAdmin, async (ctx) => {
  const inGroup = ctx.chat!.type !== "private";
  const deals = await escrow.listActiveDeals(inGroup ? BigInt(ctx.chat!.id) : undefined);
  if (deals.length === 0) {
    await ctx.reply(inGroup ? "No open deals in this group." : "No open deals.");
    return;
  }
  const names = await nameMap(deals);
  await replyLong(ctx, `📂 <b>Open deals${inGroup ? " in this group" : " (all groups)"}</b> — ${deals.length}\n\n${deals.map((d) => dealRow(d, names)).join("\n")}`);
});

adminHandlers.command("deal", requirePerm("deals"), async (ctx) => {
  const [code] = args(ctx);
  if (!code) return void (await ctx.reply("Usage: /deal ESC-1234"));
  const deal = await escrow.getDealWithEvents(code);
  const { buyer, seller } = await escrow.getParties(deal);
  const f = escrow.feeBreakdown(deal);
  const text = [
    `🔎 <b>${deal.shortCode}</b> — ${statusLabel(deal.status)}`,
    `Group: <code>${deal.groupChatId}</code>`,
    `Buyer: ${userLabel(buyer?.username, deal.buyerTgId, buyer?.firstName)}`,
    `Seller: ${userLabel(seller?.username, deal.sellerTgId, seller?.firstName)}`,
    "",
    `Amount: ${formatNaira(deal.amountKobo)} · Fee: ${formatNaira(deal.feeKobo)} (${feePayerLabel(deal.feePayer)})`,
    `Buyer pays: ${formatNaira(f.buyerPaysKobo)} · Seller gets: ${formatNaira(f.sellerReceivesKobo)}`,
    `Paid in: <b>${formatNaira(deal.amountPaidKobo)}</b> · Paystack ref <code>${escapeHtml(deal.paymentReference ?? "—")}</code>`,
    `Terms: ${escapeHtml(deal.terms)}`,
    deal.payoutKobo !== null ? `Payout: ${deal.payoutStatus} · ${formatNaira(deal.payoutKobo)}${deal.settlementNote ? ` · ref ${escapeHtml(deal.settlementNote)}` : ""}` : "",
    deal.disputeReason ? `Dispute: ${escapeHtml(deal.disputeReason)}` : "",
    `Created ${formatDate(deal.createdAt)} · Funded ${formatDate(deal.fundedAt)} · Closed ${formatDate(deal.settledAt ?? deal.releasedAt)}`,
    "",
    "<b>Audit log</b>",
    formatEvents(deal.events, 60),
  ]
    .filter((l) => l !== "")
    .join("\n");
  await replyLong(ctx, text, { reply_markup: panelButton(ctx, `deal_${deal.id}`) });
});

// ---------------------------------------------------------------------------
// Disputes & settlement
// ---------------------------------------------------------------------------

adminHandlers.command("resolve_release", requirePerm("deals"), async (ctx) => {
  const [code] = args(ctx);
  if (!code) return void (await ctx.reply("Usage: /resolve_release ESC-1234"));
  const deal = await escrow.releaseFunds(code, BigInt(ctx.from!.id), { adminOverride: true });
  await updateGroupCard(deal);
  await postToGroup(deal, `⚖️ An admin resolved <b>${deal.shortCode}</b> in favour of the <b>seller</b>. The payout is being processed.`);
  await alertPayoutDue(deal);
  await ctx.reply(`✅ ${deal.shortCode} released. Pay the seller ${formatNaira(deal.payoutKobo ?? 0n)}, then mark it paid with /settle ${deal.shortCode} &lt;transfer ref&gt;.`, {
    parse_mode: "HTML",
  });
});

adminHandlers.command("resolve_refund", requirePerm("deals"), async (ctx) => {
  const [code, ...noteParts] = args(ctx);
  if (!code) return void (await ctx.reply("Usage: /resolve_refund ESC-1234 [note]"));
  const deal = await escrow.startRefund(code, BigInt(ctx.from!.id), noteParts.join(" ") || undefined);
  await updateGroupCard(deal);
  if (deal.status === "CANCELLED") {
    await postToGroup(deal, `⚖️ An admin cancelled <b>${deal.shortCode}</b>. No money had been paid.`);
    await ctx.reply(`${deal.shortCode} had no payment, so it was cancelled.`);
    return;
  }
  await postToGroup(deal, `⚖️ An admin resolved <b>${deal.shortCode}</b> with a <b>refund to the buyer</b>.`);
  await alertPayoutDue(deal);
  await ctx.reply(`✅ ${deal.shortCode} is awaiting a refund of ${formatNaira(deal.payoutKobo ?? 0n)}. Refund it from the Admin Panel, or pay the buyer and send /settle ${deal.shortCode} &lt;ref&gt;.`, {
    parse_mode: "HTML",
  });
});

adminHandlers.command("settle", requirePerm("payouts"), async (ctx) => {
  const [code, ...noteParts] = args(ctx);
  if (!code) return void (await ctx.reply("Usage: /settle ESC-1234 [bank transfer reference]\nMarks a released deal as paid to the seller, or a refund as sent to the buyer."));
  const deal = await escrow.markSettled(code, BigInt(ctx.from!.id), noteParts.join(" ") || undefined);
  await audit(BigInt(ctx.from!.id), deal.status === "RELEASED" ? "MARKED_SELLER_PAID" : "MARKED_BUYER_REFUNDED", deal.shortCode, { note: deal.settlementNote });
  await onSettled(deal);
  await ctx.reply(`✅ ${deal.shortCode} marked ${deal.status === "RELEASED" ? "paid to the seller" : "refunded to the buyer"}.`);
});

adminHandlers.command("banks", requirePerm(), async (ctx) => {
  const term = (ctx.match as string).trim().toLowerCase();
  if (!term) return void (await ctx.reply("Usage: /banks &lt;part of bank name&gt;", { parse_mode: "HTML" }));
  const banks = (await paystack.listBanks()).filter((b) => b.name.toLowerCase().includes(term)).slice(0, 25);
  await ctx.reply(banks.length ? banks.map((b) => `<code>${b.code}</code> — ${escapeHtml(b.name)}`).join("\n") : "No banks matched.", { parse_mode: "HTML" });
});

// ---------------------------------------------------------------------------
// Platform settings
// ---------------------------------------------------------------------------

adminHandlers.command("setfee", requirePerm("settings"), async (ctx) => {
  const [pct] = args(ctx);
  if (!pct || percentToBps(pct) === null) {
    await ctx.reply("Usage: /setfee <percent>  (0 – 50, up to 2 decimals, e.g. /setfee 2.5)");
    return;
  }
  await setSetting("fee_percent", pct);
  await audit(BigInt(ctx.from!.id), "SETTINGS_CHANGED", "fee_percent", { value: pct });
  await ctx.reply(`✅ Platform fee set to ${pct}%. Applies to new deals only.`);
});

adminHandlers.command("setlimits", requirePerm("settings"), async (ctx) => {
  const [minStr, maxStr] = args(ctx);
  const min = minStr ? nairaToKobo(minStr) : null;
  const max = maxStr ? nairaToKobo(maxStr) : null;
  if (min === null || max === null || min <= 0n || max < min) {
    await ctx.reply("Usage: /setlimits <min_naira> <max_naira>  (e.g. /setlimits 500 5000000)");
    return;
  }
  await setSetting("min_deal_naira", minStr!.replace(/[₦,]/g, ""));
  await setSetting("max_deal_naira", maxStr!.replace(/[₦,]/g, ""));
  await audit(BigInt(ctx.from!.id), "SETTINGS_CHANGED", "limits", { min: minStr, max: maxStr });
  await ctx.reply(`✅ Deal limits set to ${formatNaira(min)} – ${formatNaira(max)}.`);
});

adminHandlers.command(["pause", "unpause"], requirePerm("settings"), async (ctx) => {
  const paused = ctx.message!.text!.startsWith("/pause");
  await setSetting("escrow_paused", paused ? "true" : "false");
  await audit(BigInt(ctx.from!.id), "SETTINGS_CHANGED", "escrow_paused", { value: paused });
  await ctx.reply(
    paused ? "⏸ New escrow creation and acceptance are PAUSED. Existing funded deals can still be released or disputed." : "▶️ Escrow is accepting new deals again.",
  );
});

// ---------------------------------------------------------------------------
// Moderation
// ---------------------------------------------------------------------------

async function setBan(ctx: BotContext, banned: boolean) {
  const [ref] = args(ctx);
  if (!ref) return void (await ctx.reply(`Usage: /${banned ? "ban" : "unban"} <tgId or @username>`));
  let user = await findUserByRef(ref);
  if (!user && /^\d+$/.test(ref)) user = await prisma.user.create({ data: { tgId: BigInt(ref), firstName: "Unknown" } });
  if (!user) return void (await ctx.reply(`No known user ${ref}. Use their numeric Telegram ID instead.`));
  if (banned && user.tgId === BigInt(ctx.from!.id)) return void (await ctx.reply("You cannot ban yourself."));
  if (banned && (await getAdminAccess(user.tgId))?.isOwner) return void (await ctx.reply("Owners cannot be banned."));
  await prisma.user.update({ where: { id: user.id }, data: { isBanned: banned } });
  await audit(BigInt(ctx.from!.id), banned ? "USER_BANNED" : "USER_UNBANNED", user.tgId.toString());
  logger.warn({ admin: ctx.from!.id, target: user.tgId.toString(), banned }, "Ban status changed");
  await ctx.reply(`${banned ? "🚫 Banned" : "✅ Unbanned"} ${userLabel(user.username, user.tgId, user.firstName)}.`, { parse_mode: "HTML" });
}

adminHandlers.command("ban", requirePerm("users"), (ctx) => setBan(ctx, true));
adminHandlers.command("unban", requirePerm("users"), (ctx) => setBan(ctx, false));

export async function broadcastToGroups(message: string): Promise<{ ok: number; failed: number }> {
  const groups = await prisma.chatGroup.findMany({ where: { isActive: true } });
  let ok = 0;
  let failed = 0;
  for (const g of groups) {
    try {
      await bot.api.sendMessage(Number(g.chatId), `📢 <b>Announcement</b>\n\n${escapeHtml(message)}`, { parse_mode: "HTML" });
      ok++;
    } catch (err) {
      failed++;
      logger.warn({ err, chatId: g.chatId.toString() }, "Broadcast failed");
      const desc = (err as { description?: string }).description ?? "";
      if (/kicked|not a member|chat not found|deactivated/i.test(desc)) {
        await prisma.chatGroup.update({ where: { chatId: g.chatId }, data: { isActive: false } });
      }
    }
    await new Promise((r) => setTimeout(r, 60)); // stay under Telegram's broadcast rate limits
  }
  return { ok, failed };
}

adminHandlers.command("broadcast", requirePerm("broadcast"), async (ctx) => {
  const message = (ctx.match as string).trim();
  if (!message) return void (await ctx.reply("Usage: /broadcast <message>"));
  const { ok, failed } = await broadcastToGroups(message);
  await audit(BigInt(ctx.from!.id), "BROADCAST", null, { message: message.slice(0, 500), ok, failed });
  await ctx.reply(`📢 Broadcast sent to ${ok} group(s)${failed ? `, ${failed} failed` : ""}.`);
});
