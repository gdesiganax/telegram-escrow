import crypto from "node:crypto";
import { env } from "../config/env";
import { logger } from "../utils/logger";

/**
 * Thin, typed Paystack client (NGN).
 * Docs: https://paystack.com/docs/api/
 */

export class PaystackError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "PaystackError";
  }
  /** True when the request definitely did not take effect (validation/4xx). False for network errors/5xx (outcome unknown). */
  get isDefinitive(): boolean {
    return this.httpStatus !== null && this.httpStatus >= 400 && this.httpStatus < 500;
  }
}

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
  meta?: unknown;
}

async function request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
  const url = `${env.PAYSTACK_BASE_URL}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    logger.error({ err, method, path }, "Paystack network error");
    throw new PaystackError(`Network error calling Paystack ${path}`, null);
  }
  let json: PaystackEnvelope<T> | undefined;
  try {
    json = (await res.json()) as PaystackEnvelope<T>;
  } catch {
    /* non-JSON body */
  }
  if (!res.ok || !json || json.status !== true) {
    const message = json?.message ?? `HTTP ${res.status}`;
    logger.warn({ method, path, status: res.status, message }, "Paystack request failed");
    throw new PaystackError(message, res.status, json);
  }
  return json.data;
}

// ---------- Webhook signature ----------

export function verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = crypto.createHmac("sha512", env.PAYSTACK_SECRET_KEY).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const PAYSTACK_WEBHOOK_IPS = ["52.31.139.75", "52.49.173.169", "52.214.14.220"];

// ---------- Banks ----------

export interface Bank {
  id: number;
  name: string;
  slug: string;
  code: string;
  active: boolean;
  type: string;
}

let bankCache: { at: number; banks: Bank[] } | null = null;

export async function listBanks(): Promise<Bank[]> {
  if (bankCache && Date.now() - bankCache.at < 6 * 60 * 60 * 1000) return bankCache.banks;
  const banks = await request<Bank[]>("GET", "/bank?country=nigeria&currency=NGN&perPage=500");
  const active = banks.filter((b) => b.active && b.type === "nuban");
  bankCache = { at: Date.now(), banks: active };
  return active;
}

export async function findBankByCode(code: string): Promise<Bank | undefined> {
  return (await listBanks()).find((b) => b.code === code);
}

export interface ResolvedAccount {
  account_number: string;
  account_name: string;
  bank_id: number;
}

export function resolveAccount(accountNumber: string, bankCode: string): Promise<ResolvedAccount> {
  const q = new URLSearchParams({ account_number: accountNumber, bank_code: bankCode });
  return request<ResolvedAccount>("GET", `/bank/resolve?${q.toString()}`);
}

// ---------- Checkout (hosted payment page) ----------

export interface InitializedTransaction {
  authorization_url: string;
  access_code: string;
  reference: string;
}

/**
 * Creates a Paystack checkout for a fixed amount. The buyer pays on Paystack's page by card,
 * bank transfer or USSD; the money lands in the merchant's Paystack balance and is settled
 * to the merchant's bank on Paystack's normal schedule.
 */
export function initializeTransaction(input: {
  email: string;
  amountKobo: bigint;
  reference: string;
  callbackUrl?: string;
  metadata: Record<string, unknown>;
}): Promise<InitializedTransaction> {
  if (input.amountKobo <= 0n || input.amountKobo > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid amount");
  return request<InitializedTransaction>("POST", "/transaction/initialize", {
    email: input.email,
    amount: Number(input.amountKobo),
    currency: "NGN",
    reference: input.reference,
    callback_url: input.callbackUrl,
    metadata: input.metadata,
  });
}

/** Escrow payment references start with "esc_" so webhook events can be told apart from other apps on the same account. */
export const ESCROW_REFERENCE_PREFIX = "esc_";

export function newCheckoutReference(shortCode: string): string {
  return `${ESCROW_REFERENCE_PREFIX}${shortCode.toLowerCase().replace(/[^a-z0-9]/g, "")}_${crypto.randomBytes(6).toString("hex")}`;
}

export interface PaystackCustomer {
  customer_code: string;
  email: string;
}

export function createCustomer(input: { email: string; firstName: string; lastName?: string; phone?: string }): Promise<PaystackCustomer> {
  return request<PaystackCustomer>("POST", "/customer", {
    email: input.email,
    first_name: input.firstName,
    last_name: input.lastName,
    phone: input.phone,
  });
}

export interface DedicatedAccount {
  id: number;
  account_name: string;
  account_number: string;
  bank: { name: string };
}

export function createDedicatedAccount(customerCode: string): Promise<DedicatedAccount> {
  return request<DedicatedAccount>("POST", "/dedicated_account", {
    customer: customerCode,
    preferred_bank: "wema-bank",
  });
}

// ---------- Transactions ----------

export interface VerifiedTransaction {
  id: number;
  status: string;
  reference: string;
  amount: number;
  currency: string;
  channel: string;
  paid_at: string | null;
  metadata?: unknown;
}

export function verifyTransaction(reference: string): Promise<VerifiedTransaction> {
  return request<VerifiedTransaction>("GET", `/transaction/verify/${encodeURIComponent(reference)}`);
}

// ---------- Refunds ----------

export interface Refund {
  id: number;
  status: string;
  amount: number;
  transaction?: { reference?: string } | number;
}

/** Refunds a successful transaction to the buyer's original payment method (card / bank). */
export function createRefund(input: { transactionReference: string; amountKobo?: bigint; note?: string }): Promise<Refund> {
  return request<Refund>("POST", "/refund", {
    transaction: input.transactionReference,
    ...(input.amountKobo !== undefined ? { amount: Number(input.amountKobo) } : {}),
    currency: "NGN",
    merchant_note: input.note?.slice(0, 200),
  });
}
