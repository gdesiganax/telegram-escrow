import { prisma } from "../db/prisma";
import { nairaToKobo, percentToBps } from "../utils/format";

export const SETTING_DEFAULTS = {
  fee_percent: "2.0",
  min_deal_naira: "500",
  max_deal_naira: "5000000",
  escrow_paused: "false",
  member_welcome: "true",
  buyer_dispute_lock_hours: "24",
} as const;

export type SettingKey = keyof typeof SETTING_DEFAULTS;

export interface PlatformSettings {
  feePercent: string;
  feeBps: number;
  minKobo: bigint;
  maxKobo: bigint;
  paused: boolean;
  /** Greet people who join a group with the short "how to use escrow" tips. */
  memberWelcome: boolean;
  /** After paying, the buyer cannot open a dispute (i.e. cancel and claim a refund) for this many hours. 0 = off. */
  buyerLockHours: number;
}

/** Inserts any missing defaults. Safe to call on every boot. */
export async function ensureDefaultSettings(): Promise<void> {
  await prisma.platformSetting.createMany({
    data: Object.entries(SETTING_DEFAULTS).map(([key, value]) => ({ key, value })),
    skipDuplicates: true,
  });
}

export async function getSettings(): Promise<PlatformSettings> {
  const rows = await prisma.platformSetting.findMany();
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const get = (k: SettingKey) => map.get(k) ?? SETTING_DEFAULTS[k];
  const feePercent = get("fee_percent");
  return {
    feePercent,
    feeBps: percentToBps(feePercent) ?? percentToBps(SETTING_DEFAULTS.fee_percent)!,
    minKobo: nairaToKobo(get("min_deal_naira")) ?? 50_000n,
    maxKobo: nairaToKobo(get("max_deal_naira")) ?? 500_000_000n,
    paused: get("escrow_paused") === "true",
    memberWelcome: get("member_welcome") !== "false",
    buyerLockHours: parseLockHours(get("buyer_dispute_lock_hours")),
  };
}

export function parseLockHours(v: string): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 720 ? n : 24;
}

export async function setSetting(key: SettingKey, value: string): Promise<void> {
  await prisma.platformSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}
