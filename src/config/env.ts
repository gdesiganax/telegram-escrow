import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .default("false")
  .transform((v) => v === "true" || v === "1" || v === "yes");

/** Treats `KEY=` (empty) as "not set" for optional settings. */
const blankAsUnset = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // Telegram
  BOT_TOKEN: z.string().min(20, "BOT_TOKEN is required"),
  ADMIN_TG_IDS: z
    .string()
    .min(1, "ADMIN_TG_IDS must list at least one Telegram user ID")
    .transform((s, ctx) => {
      const ids = s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      for (const id of ids) {
        if (!/^\d+$/.test(id)) {
          ctx.addIssue({ code: "custom", message: `Invalid admin Telegram ID: ${id}` });
          return z.NEVER;
        }
      }
      return ids.map((id) => BigInt(id));
    }),
  /** If set, Telegram updates are received via webhook at `${PUBLIC_BASE_URL}/telegram/webhook` instead of long polling. */
  TELEGRAM_USE_WEBHOOK: bool,
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional(),

  // HTTP server
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_BASE_URL: z.preprocess(blankAsUnset, z.string().url().optional()),

  // Telegram Mini App
  /** Public HTTPS URL of the Mini App (e.g. ${PUBLIC_BASE_URL}/miniapp/). Enables web_app buttons and the menu button. */
  MINIAPP_URL: z.preprocess(
    blankAsUnset,
    z
      .string()
      .url()
      .refine((u) => u.startsWith("https://"), "MINIAPP_URL must be https:// (Telegram requirement)")
      .optional(),
  ),
  /** Max age of Mini App initData in seconds. */
  MINIAPP_INITDATA_MAX_AGE: z.coerce.number().int().positive().default(3600),

  // Database
  DATABASE_URL: z.string().startsWith("mysql://", "DATABASE_URL must be a mysql:// URL"),

  // Paystack
  PAYSTACK_SECRET_KEY: z.string().regex(/^sk_(test|live)_/, "PAYSTACK_SECRET_KEY must start with sk_test_ or sk_live_"),
  /**
   * Paystack's API address. This is NOT your webhook URL. Every request carries your secret key,
   * so only Paystack's own API host is accepted.
   */
  PAYSTACK_BASE_URL: z
    .string()
    .url()
    .default("https://api.paystack.co")
    .transform((u) => u.replace(/\/+$/, ""))
    .refine((u) => new URL(u).protocol === "https:" && new URL(u).hostname === "api.paystack.co", {
      message:
        "PAYSTACK_BASE_URL must be https://api.paystack.co (or leave it unset). It is Paystack's API address, not your webhook URL — set the webhook in the Paystack dashboard to <PUBLIC_BASE_URL>/webhooks/paystack",
    }),
  /**
   * Paystack needs an e-mail on every checkout. Either a domain you own (→ tg<id>@domain) or your own
   * e-mail address (used as-is, so Paystack receipts land in your inbox).
   */
  CUSTOMER_EMAIL_DOMAIN: z
    .string()
    .trim()
    .regex(/^([a-z0-9._%-]+@)?[a-z0-9.-]+\.[a-z]{2,}$/i, "CUSTOMER_EMAIL_DOMAIN must be a domain (example.com) or an e-mail address")
    .default("escrow.example.com"),
  /**
   * Paystack allows one webhook URL per account. If another app (e.g. a WooCommerce store) used it before,
   * put its old webhook URL here: every Paystack event that is not an escrow payment is forwarded there unchanged.
   */
  PAYSTACK_WEBHOOK_FORWARD_URL: z.preprocess(
    blankAsUnset,
    z
      .string()
      .url()
      .refine((u) => u.startsWith("https://"), "PAYSTACK_WEBHOOK_FORWARD_URL must be https://")
      .optional(),
  ),
  /** Reject webhooks whose source IP is not one of Paystack's published IPs. Enable only if your proxy forwards the client IP. */
  PAYSTACK_ENFORCE_IP_WHITELIST: bool,
});

export type Env = z.infer<typeof EnvSchema>;

function loadEnv(): Env {
  // Load .env if present (Node 20.12+ built-in).
  try {
    process.loadEnvFile?.();
  } catch {
    /* no .env file: rely on the real environment */
  }
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    // eslint-disable-next-line no-console
    console.error(`Invalid environment configuration:\n${issues}`);
    process.exit(1);
  }
  const env = parsed.data;
  if (env.TELEGRAM_USE_WEBHOOK && !env.PUBLIC_BASE_URL) {
    console.error("TELEGRAM_USE_WEBHOOK=true requires PUBLIC_BASE_URL");
    process.exit(1);
  }
  return env;
}

export const env = loadEnv();

/** Owners (ADMIN_TG_IDS) have every admin permission and are the only ones who can grant admin access. */
export function isOwner(tgId: number | bigint | undefined): boolean {
  if (tgId === undefined) return false;
  const id = BigInt(tgId);
  return env.ADMIN_TG_IDS.some((a) => a === id);
}

/** The e-mail used for a buyer's Paystack checkout (see CUSTOMER_EMAIL_DOMAIN). */
export function checkoutEmail(tgId: bigint | number): string {
  const v = env.CUSTOMER_EMAIL_DOMAIN;
  return v.includes("@") ? v : `tg${tgId}@${v}`;
}
