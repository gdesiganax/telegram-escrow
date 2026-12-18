import type { Conversation } from "@grammyjs/conversations";
import { InlineKeyboard } from "grammy";
import { POPULAR_BANKS, saveBankDetails } from "../../services/bankAccounts";
import { EscrowError } from "../../services/escrow";
import * as paystack from "../../services/paystack";
import { escapeHtml, maskAccount } from "../../utils/format";
import { logger } from "../../utils/logger";
import type { BotContext, ConvContext } from "../context";


type BankChoice = { name: string; code: string };
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function popularKeyboard(): InlineKeyboard {
  const kb = new InlineKeyboard();
  POPULAR_BANKS.forEach((b, i) => {
    kb.text(b.name, `sb:${b.code}`);
    if (i % 3 === 2) kb.row();
  });
  return kb.row().text("🔎 Other Bank", "sb:other").row().text("✖️ Cancel", "sb:cancel");
}

/**
 * DM conversation: pick bank → enter NUBAN → verify name via Paystack → confirm →
 * save (payouts are made manually by an admin).
 */
export async function setBankConversation(conversation: Conversation<BotContext, ConvContext>, ctx: ConvContext): Promise<void> {
  const from = ctx.from;
  if (!from || ctx.chat?.type !== "private") return;

  await ctx.reply(
    "🏦 <b>Set up your payout bank</b>\nThis is where escrow payouts to you will be sent. Choose your bank:\n\n<i>Send /cancel at any time to stop.</i>",
    { parse_mode: "HTML", reply_markup: popularKeyboard() },
  );

  // ---- 1. Bank selection ----
  let bank: BankChoice | null = null;
  while (!bank) {
    const pick = await conversation.waitForCallbackQuery(/^sb:/, {
      otherwise: (c) => c.reply("Please tap one of the bank buttons above (or send /cancel)."),
    });
    const value = pick.callbackQuery.data.slice(3);
    await pick.answerCallbackQuery();

    if (value === "cancel") {
      await pick.editMessageText("Bank setup cancelled.");
      return;
    }
    if (value !== "other") {
      bank = POPULAR_BANKS.find((b) => b.code === value) ?? null;
      if (!bank) {
        // A code chosen from search results.
        const found = await conversation.external(async (): Promise<BankChoice | null> => {
          const b = await paystack.findBankByCode(value).catch(() => undefined);
          return b ? { name: b.name, code: b.code } : null;
        });
        bank = found;
      }
      if (!bank) await pick.reply("That bank is unavailable, please choose another.");
      continue;
    }

    // "Other bank" search loop
    await pick.reply("🔎 Type part of your bank's name (e.g. <i>Sterling</i>, <i>Wema</i>, <i>Fidelity</i>):", { parse_mode: "HTML" });
    const q = await conversation.waitFor("message:text", { otherwise: (c) => c.reply("Please type the bank name.") });
    const term = q.message.text.trim().toLowerCase();
    const matches = await conversation.external(async (): Promise<Result<BankChoice[]>> => {
      try {
        const banks = await paystack.listBanks();
        return {
          ok: true,
          value: banks
            .filter((b) => b.name.toLowerCase().includes(term))
            .slice(0, 10)
            .map((b) => ({ name: b.name, code: b.code })),
        };
      } catch (err) {
        logger.warn({ err }, "listBanks failed");
        return { ok: false, error: "Could not load the bank list right now." };
      }
    });
    if (!matches.ok) {
      await q.reply(`${matches.error} Please try again later with /setbank.`);
      return;
    }
    if (matches.value.length === 0) {
      await q.reply("No banks matched. Choose again:", { reply_markup: popularKeyboard() });
      continue;
    }
    const kb = new InlineKeyboard();
    for (const b of matches.value) kb.text(b.name.slice(0, 40), `sb:${b.code}`).row();
    kb.text("↩️ Back to popular banks", "sb:back").row().text("✖️ Cancel", "sb:cancel");
    await q.reply("Select your bank:", { reply_markup: kb });
    const sel = await conversation.waitForCallbackQuery(/^sb:/, {
      otherwise: (c) => c.reply("Please tap one of the buttons above."),
    });
    const code = sel.callbackQuery.data.slice(3);
    await sel.answerCallbackQuery();
    if (code === "cancel") {
      await sel.editMessageText("Bank setup cancelled.");
      return;
    }
    if (code === "back") {
      await sel.reply("Choose your bank:", { reply_markup: popularKeyboard() });
      continue;
    }
    bank = matches.value.find((b) => b.code === code) ?? null;
  }

  // ---- 2. Account number + verification ----
  let resolved: { accountNumber: string; accountName: string } | null = null;
  for (let attempt = 0; attempt < 4 && !resolved; attempt++) {
    await ctx.reply(`Bank: <b>${escapeHtml(bank.name)}</b>\nNow send your <b>10-digit account number</b> (NUBAN):`, { parse_mode: "HTML" });
    const msg = await conversation.waitFor("message:text", { otherwise: (c) => c.reply("Please send your 10-digit account number.") });
    const acct = msg.message.text.replace(/\s/g, "");
    if (!/^\d{10}$/.test(acct)) {
      await msg.reply("❗ Account numbers are exactly 10 digits.");
      continue;
    }
    const bankCode = bank.code;
    const res = await conversation.external(async (): Promise<Result<{ accountNumber: string; accountName: string }>> => {
      try {
        const r = await paystack.resolveAccount(acct, bankCode);
        return { ok: true, value: { accountNumber: r.account_number, accountName: r.account_name } };
      } catch (err) {
        return { ok: false, error: err instanceof paystack.PaystackError ? err.message : "Verification failed" };
      }
    });
    if (!res.ok) {
      await msg.reply(`❗ Could not verify that account (${escapeHtml(res.error)}). Check the number and bank, then try again.`, { parse_mode: "HTML" });
      continue;
    }

    await msg.reply(
      `Please confirm your payout account:\n\n<b>${escapeHtml(res.value.accountName)}</b>\n${escapeHtml(bank.name)} — ${res.value.accountNumber}`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("✅ Yes, that's me", "sbc:yes").text("✏️ Re-enter", "sbc:no") },
    );
    const confirm = await conversation.waitForCallbackQuery(/^sbc:/, { otherwise: (c) => c.reply("Please tap ✅ or ✏️ above.") });
    await confirm.answerCallbackQuery();
    if (confirm.callbackQuery.data === "sbc:yes") {
      await confirm.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
      resolved = res.value;
    }
  }
  if (!resolved) {
    await ctx.reply("Too many attempts. Run /setbank to try again.");
    return;
  }

  // ---- 3. Create Paystack recipient + customer and save ----
  const account = resolved;
  const chosenBank = bank;
  const saved = await conversation.external(async (): Promise<Result<null>> => {
    try {
      await saveBankDetails({
        tgId: BigInt(from.id),
        username: from.username ?? null,
        firstName: from.first_name,
        lastName: from.last_name ?? null,
        bankCode: chosenBank.code,
        accountNumber: account.accountNumber,
      });
      return { ok: true, value: null };
    } catch (err) {
      logger.error({ err, tgId: from.id }, "Saving bank details failed");
      return {
        ok: false,
        error: err instanceof EscrowError || err instanceof paystack.PaystackError ? err.message : "Internal error",
      };
    }
  });

  if (!saved.ok) {
    await ctx.reply(`❗ Could not save your bank details: ${escapeHtml(saved.error)}. Please try /setbank again later.`, { parse_mode: "HTML" });
    return;
  }
  await ctx.reply(
    `✅ <b>Payout bank saved</b>\n${escapeHtml(account.accountName)}\n${escapeHtml(chosenBank.name)} — ${maskAccount(account.accountNumber)}\n\nYou can now sell through escrow in any group I'm in. Use /profile to view your details.`,
    { parse_mode: "HTML" },
  );
}
