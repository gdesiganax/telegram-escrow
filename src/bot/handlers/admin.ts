import { Composer, InlineKeyboard, type NextFunction } from "grammy";
import type { Deal } from "@prisma/client";
import { isPlatformAdmin } from "../../config/env";
import { prisma } from "../../db/prisma";
import * as escrow from "../../services/escrow";
import * as paystack from "../../services/paystack";
import { getSettings, setSetting } from "../../services/settings";
import { escapeHtml, formatDate, formatNaira, maskAccount, nairaToKobo, percentToBps, userLabel } from "../../utils/format";
import { logger } from "../../utils/logger";
import { chunkMessage, feePayerLabel, formatEvents, postToGroup, statusLabel, updateGroupCard } from "../cards";
import { bot, type BotContext } from "../context";
import { alertIfPayoutStuck } from "../notify";
import { findUserByRef } from "../users";

export const adminHandlers = new Composer<BotContext>();

/** Restricts to ADMIN_TG_IDS. */
export async function adminOnly(ctx: BotContext, next: NextFunction): Promise<void> {
  if (!isPlatformAdmin(ctx.from?.id)) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Admins only.", show_alert: true });
    else await ctx.reply("⛔ This command is restricted to platform admins.");
    return;
  }
  await next();
}

/** Platform admins, or Telegram administrators of the current group. */
async function adminOrGroupAdmin(ctx: BotContext, next: NextFunction): Promise<void> {
  if (isPlatformAdmin(ctx.from?.id)) return next();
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
  return `<code>${d.shortCode}</code> · ${formatNaira(d.amountKobo)} · <b>${statusLabel(d.status)}</b>${d.payoutStatus === "FAILED" ? " ⚠️payout" : ""}\n    B: ${escapeHtml(b)} → S: ${escapeHtml(s)}`;
}

async function nameMap(deals: Deal[]): Promise<Map<string, string>> {
  const ids = [...new Set(deals.flatMap((d) => [d.buyerTgId, d.sellerTgId]))];
  const users = await prisma.user.findMany({ where: { tgId: { in: ids } } });
  return new Map(users.map((u) => [u.tgId.toString(), u.username ? `@${u.username}` : u.firstName]));
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

async function dashboard(): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const [stats, settings] = await Promise.all([escrow.dashboardStats(), getSettings()]);
  const text = [
    "🛠 <b>Escrow Admin Dashboard</b>",
    "",
    `Total deals: <b>${stats.total}</b>`,
    `Active escrows: <b>${stats.active}</b>`,
    `Disputed: <b>${stats.disputed}</b>`,
    `Payout issues: <b>${stats.payoutIssues}</b>`,
    `Completed (released): <b>${stats.releasedCount}</b>`,
    "",
    `Total volume released: <b>${formatNaira(stats.volumeKobo)}</b>`,
    `Total fees earned: <b>${formatNaira(stats.feesKobo)}</b>`,
    `Currently held in escrow: <b>${formatNaira(stats.heldKobo)}</b>`,
    "",
    `Fee: <b>${escapeHtml(settings.feePercent)}%</b> · Limits: ${formatNaira(settings.minKobo)} – ${formatNaira(settings.maxKobo)}`,
    `New escrows: <b>${settings.paused ? "⏸ PAUSED" : "▶️ ACCEPTING"}</b>`,
    "",
    `<i>Updated ${formatDate(new Date())}</i>`,
  ].join("\n");
  const keyboard = new InlineKeyboard()
    .text("🔄 Refresh", "adm:refresh")
    .text("📂 Active deals", "adm:active")
    .row()
    .text("🚨 Disputes", "adm:disputed")
    .text("⚠️ Payout issues", "adm:payouts")
    .row()
    .text(settings.paused ? "▶️ Unpause escrow" : "⏸ Pause escrow", settings.paused ? "adm:unpause" : "adm:pause");
  return { text, keyboard };
}


adminHandlers.command("admin", adminOnly, async (ctx) => {
  const { text, keyboard } = await dashboard();
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
});

adminHandlers.callbackQuery(/^adm:(refresh|active|disputed|payouts|pause|unpause)$/, adminOnly, async (ctx) => {
  const action = ctx.match![1];
  if (action === "pause" || action === "unpause") {
    await setSetting("escrow_paused", action === "pause" ? "true" : "false");
    logger.warn({ admin: ctx.from.id, action }, "Escrow pause toggled");
  }
  if (action === "active" || action === "disputed" || action === "payouts") {
    const deals = await prisma.deal.findMany({
      where:
        action === "active"
          ? { status: { in: escrow.ACTIVE_STATUSES } }
          : action === "disputed"
            ? { status: "DISPUTED" }
            : { payoutStatus: "FAILED", status: { in: ["RELEASING", "REFUNDING"] } },
      orderBy: { createdAt: "desc" },
      take: 40,
    });
    await ctx.answerCallbackQuery();
    const names = await nameMap(deals);
    await replyLong(ctx, deals.length ? `<b>${action.toUpperCase()}</b> (${deals.length})\n\n${deals.map((d) => dealRow(d, names)).join("\n")}` : "Nothing here.");
    return;
  }
  const { text, keyboard } = await dashboard();
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard }).catch(() => undefined);
  await ctx.answerCallbackQuery({ text: action === "refresh" ? "Refreshed" : `Escrow ${action}d` });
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

adminHandlers.command("deal", adminOnly, async (ctx) => {
  const [code] = args(ctx);
  if (!code) return void (await ctx.reply("Usage: /deal ESC-1234"));
  const deal = await escrow.getDealWithEvents(code);
  const { buyer, seller } = await escrow.getParties(deal);
  const f = escrow.feeBreakdown(deal);
  const text = [
    `🔎 <b>${deal.shortCode}</b> — ${statusLabel(deal.status)}`,
    `ID: <code>${deal.id}</code>`,
    `Group: <code>${deal.groupChatId}</code> · msg ${deal.groupMessageId ?? "—"}`,
    `Buyer: ${userLabel(buyer?.username, deal.buyerTgId, buyer?.firstName)}`,
    `Seller: ${userLabel(seller?.username, deal.sellerTgId, seller?.firstName)}${seller?.accountNumber ? ` · ${escapeHtml(seller.bankName ?? "")} ${maskAccount(seller.accountNumber)} (${escapeHtml(seller.accountName ?? "")})` : ""}`,
    "",
    `Amount: ${formatNaira(deal.amountKobo)} · Fee: ${formatNaira(deal.feeKobo)} (${feePayerLabel(deal.feePayer)})`,
    `Buyer pays: ${formatNaira(f.buyerPaysKobo)} · Seller gets: ${formatNaira(f.sellerReceivesKobo)}`,
    `Paid in: <b>${formatNaira(deal.amountPaidKobo)}</b>`,
    `Terms: ${escapeHtml(deal.terms)}`,
    "",
    `Virtual account: <code>${deal.virtualAccountNumber ?? "—"}</code> ${escapeHtml(deal.virtualBankName ?? "")}`,
    `DVA id: ${deal.paystackDvaId ?? "—"} · Customer: ${deal.paystackCustomerCode ?? "—"}`,
    `Payment ref: <code>${escapeHtml(deal.paymentReference ?? "—")}</code>`,
    `Payout: ${deal.payoutStatus} · ${deal.payoutKobo !== null ? formatNaira(deal.payoutKobo) : "—"} · ref <code>${escapeHtml(deal.payoutReference ?? "—")}</code> · ${escapeHtml(deal.payoutTransferCode ?? "")}`,
    deal.disputeReason ? `Dispute: ${escapeHtml(deal.disputeReason)}` : "",
    deal.resolvedByTgId ? `Resolved by: <code>${deal.resolvedByTgId}</code>` : "",
    `Created ${formatDate(deal.createdAt)} · Funded ${formatDate(deal.fundedAt)} · Closed ${formatDate(deal.releasedAt)}`,
    "",
    "<b>Audit log</b>",
    formatEvents(deal.events, 60),
  ]
    .filter((l) => l !== "")
    .join("\n");
  await replyLong(ctx, text);
});

// ---------------------------------------------------------------------------
// Dispute resolution & payouts
// ---------------------------------------------------------------------------

adminHandlers.command("resolve_release", adminOnly, async (ctx) => {
  const [code] = args(ctx);
  if (!code) return void (await ctx.reply("Usage: /resolve_release ESC-1234"));
  const deal = await escrow.releaseFunds(code, BigInt(ctx.from!.id), { adminOverride: true });
  await updateGroupCard(deal);
  await postToGroup(deal, `⚖️ An admin resolved the dispute on <b>${deal.shortCode}</b> in favour of the <b>seller</b>. Payout is being processed.`);
  await alertIfPayoutStuck(deal);
  await ctx.reply(
    deal.payoutStatus === "FAILED"
      ? `⚠️ ${deal.shortCode} moved to RELEASING but the transfer failed to start. See /deal ${deal.shortCode}, then /retry_payout.`
      : `✅ Release initiated for ${deal.shortCode}: ${formatNaira(deal.payoutKobo ?? 0n)} (ref ${deal.payoutReference}). Awaiting transfer confirmation.`,
  );
});

adminHandlers.command("resolve_refund", adminOnly, async (ctx) => {
  const [code, account, bankCode] = args(ctx);
  if (!code || !account || !bankCode) {
    await ctx.reply(
      "Usage: /resolve_refund ESC-1234 &lt;buyer_account_number&gt; &lt;bank_code&gt;\nFind bank codes with /banks &lt;name&gt;",
      { parse_mode: "HTML" },
    );
    return;
  }
  const deal = await escrow.refundDeal(code, BigInt(ctx.from!.id), account, bankCode);
  await updateGroupCard(deal);
  await postToGroup(deal, `⚖️ An admin resolved the dispute on <b>${deal.shortCode}</b> with a <b>refund to the buyer</b>.`);
  await alertIfPayoutStuck(deal);
  await ctx.reply(
    deal.payoutStatus === "FAILED"
      ? `⚠️ ${deal.shortCode} moved to REFUNDING but the transfer failed to start. See /deal ${deal.shortCode}, then /retry_payout.`
      : `✅ Refund initiated for ${deal.shortCode}: ${formatNaira(deal.payoutKobo ?? 0n)} (ref ${deal.payoutReference}). The deal becomes REFUNDED once Paystack confirms.`,
  );
});

adminHandlers.command("retry_payout", adminOnly, async (ctx) => {
  const [code] = args(ctx);
  if (!code) return void (await ctx.reply("Usage: /retry_payout ESC-1234"));
  const { deal, message } = await escrow.retryPayout(code, BigInt(ctx.from!.id));
  await updateGroupCard(deal);
  await ctx.reply(`${deal.shortCode}: ${message}`);
});

adminHandlers.command("banks", adminOnly, async (ctx) => {
  const term = (ctx.match as string).trim().toLowerCase();
  if (!term) return void (await ctx.reply("Usage: /banks &lt;part of bank name&gt;", { parse_mode: "HTML" }));
  const banks = (await paystack.listBanks()).filter((b) => b.name.toLowerCase().includes(term)).slice(0, 25);
  await ctx.reply(banks.length ? banks.map((b) => `<code>${b.code}</code> — ${escapeHtml(b.name)}`).join("\n") : "No banks matched.", {
    parse_mode: "HTML",
  });
});

// ---------------------------------------------------------------------------
// Platform settings
// ---------------------------------------------------------------------------

adminHandlers.command("setfee", adminOnly, async (ctx) => {
  const [pct] = args(ctx);
  if (!pct || percentToBps(pct) === null) {
    await ctx.reply("Usage: /setfee <percent>  (0 – 50, up to 2 decimals, e.g. /setfee 2.5)");
    return;
  }
  await setSetting("fee_percent", pct);
  logger.warn({ admin: ctx.from!.id, pct }, "Fee updated");
  await ctx.reply(`✅ Platform fee set to ${pct}%. Applies to new deals only.`);
});

adminHandlers.command("setlimits", adminOnly, async (ctx) => {
  const [minStr, maxStr] = args(ctx);
  const min = minStr ? nairaToKobo(minStr) : null;
  const max = maxStr ? nairaToKobo(maxStr) : null;
  if (min === null || max === null || min <= 0n || max < min) {
    await ctx.reply("Usage: /setlimits <min_naira> <max_naira>  (e.g. /setlimits 500 5000000)");
    return;
  }
  await setSetting("min_deal_naira", minStr!.replace(/[₦,]/g, ""));
  await setSetting("max_deal_naira", maxStr!.replace(/[₦,]/g, ""));
  logger.warn({ admin: ctx.from!.id, minStr, maxStr }, "Limits updated");
  await ctx.reply(`✅ Deal limits set to ${formatNaira(min)} – ${formatNaira(max)}.`);
});

adminHandlers.command("pause", adminOnly, async (ctx) => {
  await setSetting("escrow_paused", "true");
  logger.warn({ admin: ctx.from!.id }, "Escrow paused");
  await ctx.reply("⏸ New escrow creation and acceptance are PAUSED. Existing funded deals can still be released or disputed.");
});

adminHandlers.command("unpause", adminOnly, async (ctx) => {
  await setSetting("escrow_paused", "false");
  logger.warn({ admin: ctx.from!.id }, "Escrow unpaused");
  await ctx.reply("▶️ Escrow is accepting new deals again.");
});

// ---------------------------------------------------------------------------
// Moderation
// ---------------------------------------------------------------------------

async function setBan(ctx: BotContext, banned: boolean) {
  const [ref] = args(ctx);
  if (!ref) return void (await ctx.reply(`Usage: /${banned ? "ban" : "unban"} <tgId or @username>`));
  let user = await findUserByRef(ref);
  if (!user && /^\d+$/.test(ref)) {
    user = await prisma.user.create({ data: { tgId: BigInt(ref), firstName: "Unknown" } });
  }
  if (!user) return void (await ctx.reply(`No known user ${ref}. Use their numeric Telegram ID instead.`));
  if (banned && user.tgId === BigInt(ctx.from!.id)) return void (await ctx.reply("You cannot ban yourself."));
  await prisma.user.update({ where: { id: user.id }, data: { isBanned: banned } });
  logger.warn({ admin: ctx.from!.id, target: user.tgId.toString(), banned }, "Ban status changed");
  const open = banned
    ? await prisma.deal.count({
        where: { status: { in: escrow.ACTIVE_STATUSES }, OR: [{ buyerTgId: user.tgId }, { sellerTgId: user.tgId }] },
      })
    : 0;
  await ctx.reply(
    `${banned ? "🚫 Banned" : "✅ Unbanned"} ${userLabel(user.username, user.tgId, user.firstName)}.${open ? `\nThey have ${open} open deal(s) — review with /activedeals.` : ""}`,
    { parse_mode: "HTML" },
  );
}

adminHandlers.command("ban", adminOnly, (ctx) => setBan(ctx, true));
adminHandlers.command("unban", adminOnly, (ctx) => setBan(ctx, false));

adminHandlers.command("broadcast", adminOnly, async (ctx) => {
  const message = (ctx.match as string).trim();
  if (!message) return void (await ctx.reply("Usage: /broadcast <message>"));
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
  await ctx.reply(`📢 Broadcast sent to ${ok} group(s)${failed ? `, ${failed} failed` : ""}.`);
});
