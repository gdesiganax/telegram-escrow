import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .default("false")
  .transform((v) => v === "true" || v === "1" || v === "yes");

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
  PUBLIC_BASE_URL: z.string().url().optional(),

  // Telegram Mini App
  /** Public HTTPS URL of the Mini App (e.g. ${PUBLIC_BASE_URL}/miniapp/). Enables web_app buttons and the menu button. */
  MINIAPP_URL: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://"), "MINIAPP_URL must be https:// (Telegram requirement)")
    .optional(),
  /** Max age of Mini App initData in seconds. */
  MINIAPP_INITDATA_MAX_AGE: z.coerce.number().int().positive().default(3600),

  // Database
  DATABASE_URL: z.string().startsWith("mysql://", "DATABASE_URL must be a mysql:// URL"),

  // Paystack
  PAYSTACK_SECRET_KEY: z.string().regex(/^sk_(test|live)_/, "PAYSTACK_SECRET_KEY must start with sk_test_ or sk_live_"),
  PAYSTACK_BASE_URL: z.string().url().default("https://api.paystack.co"),
  /** Bank slug for Dedicated Virtual Accounts. Use "test-bank" in test mode; "wema-bank" or "titan-paystack" in live. */
  PAYSTACK_DVA_PREFERRED_BANK: z.string().default("test-bank"),
  /** Domain used to build synthetic customer emails (Paystack customers require an email). */
  CUSTOMER_EMAIL_DOMAIN: z.string().default("escrow.invalid"),
  /** Phone number attached to per-deal Paystack customers (Paystack requires one for DVA). */
  DVA_CUSTOMER_PHONE: z.string().default("+2348000000000"),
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

export function isPlatformAdmin(tgId: number | bigint | undefined): boolean {
  if (tgId === undefined) return false;
  const id = BigInt(tgId);
  return env.ADMIN_TG_IDS.some((a) => a === id);
}
