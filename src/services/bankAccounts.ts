import type { User } from "@prisma/client";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { EscrowError } from "./escrow";
import * as paystack from "./paystack";

/** Popular Nigerian banks, shown first in pickers (Paystack bank codes). */
export const POPULAR_BANKS: { name: string; code: string }[] = [
  { name: "Access Bank", code: "044" },
  { name: "GTBank", code: "058" },
  { name: "Zenith Bank", code: "057" },
  { name: "UBA", code: "033" },
  { name: "First Bank", code: "011" },
  { name: "OPay", code: "999992" },
  { name: "PalmPay", code: "999991" },
  { name: "Moniepoint", code: "50515" },
  { name: "Kuda", code: "50211" },
];

export interface BankOption {
  code: string;
  name: string;
  shortName: string;
  popular: boolean;
}

/** Full NGN bank list (cached by the Paystack client), popular banks first, the rest alphabetical. */
export async function listBankOptions(): Promise<BankOption[]> {
  const banks = await paystack.listBanks();
  const byCode = new Map(banks.map((b) => [b.code, b]));
  const popular: BankOption[] = [];
  for (const p of POPULAR_BANKS) {
    const b = byCode.get(p.code);
    if (b) popular.push({ code: b.code, name: b.name, shortName: p.name, popular: true });
  }
  const popularCodes = new Set(popular.map((b) => b.code));
  const rest = banks
    .filter((b) => !popularCodes.has(b.code))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((b) => ({ code: b.code, name: b.name, shortName: b.name, popular: false }));
  return [...popular, ...rest];
}

export function bankShortName(code: string | null | undefined, fallback: string | null | undefined): string {
  return POPULAR_BANKS.find((b) => b.code === code)?.name ?? fallback ?? "";
}

/**
 * Verifies a NUBAN with Paystack (account-name lookup) and saves it as the user's payout account.
 * The account name is always taken from Paystack, never from the client.
 * Payouts are made manually by an admin, so no Paystack transfer recipient is needed.
 */
export async function saveBankDetails(input: {
  tgId: bigint;
  username: string | null;
  firstName: string;
  lastName?: string | null;
  bankCode: string;
  accountNumber: string;
}): Promise<User> {
  const { tgId, bankCode, accountNumber } = input;
  if (!/^\d{10}$/.test(accountNumber)) throw new EscrowError("Account number must be exactly 10 digits.");

  const existing = await prisma.user.findUnique({ where: { tgId } });
  if (existing?.isBanned) throw new EscrowError("Your account is restricted.");
  const payoutPending = await prisma.deal.count({ where: { sellerTgId: tgId, status: "RELEASING" } });
  if (payoutPending > 0) {
    throw new EscrowError("A payout to your current account is pending. Please wait until you have been paid before changing banks.");
  }

  const bank = await paystack.findBankByCode(bankCode);
  if (!bank) throw new EscrowError("Unknown bank. Please choose a bank from the list.");

  let resolved: paystack.ResolvedAccount;
  try {
    resolved = await paystack.resolveAccount(accountNumber, bankCode);
  } catch (err) {
    logger.warn({ err: (err as Error).message, tgId: tgId.toString() }, "Account resolve failed while saving bank");
    throw new EscrowError(
      err instanceof paystack.PaystackError && err.isDefinitive
        ? "Could not verify this account number with the selected bank."
        : "Bank verification is temporarily unavailable. Please try again.",
    );
  }

  const data = {
    username: input.username,
    firstName: input.firstName,
    bankCode,
    bankName: bank.name,
    accountNumber,
    accountName: resolved.account_name,
  };
  return prisma.user.upsert({ where: { tgId }, create: { tgId, ...data }, update: data });
}
