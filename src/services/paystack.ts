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

// ---------- Customers & transfer recipients ----------

export interface Customer {
  id: number;
  customer_code: string;
  email: string;
}

export function createCustomer(input: {
  email: string;
  firstName: string;
  lastName: string;
  phone?: string;
  metadata?: Record<string, unknown>;
}): Promise<Customer> {
  return request<Customer>("POST", "/customer", {
    email: input.email,
    first_name: input.firstName,
    last_name: input.lastName,
    phone: input.phone,
    metadata: input.metadata,
  });
}

export function updateCustomer(
  customerCode: string,
  input: { firstName?: string; lastName?: string; metadata?: Record<string, unknown> },
): Promise<Customer> {
  return request<Customer>("PUT", `/customer/${encodeURIComponent(customerCode)}`, {
    first_name: input.firstName,
    last_name: input.lastName,
    metadata: input.metadata,
  });
}

export interface TransferRecipient {
  recipient_code: string;
  name: string;
  details: { account_number: string; bank_code: string; bank_name: string };
}

export function createTransferRecipient(input: {
  name: string;
  accountNumber: string;
  bankCode: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<TransferRecipient> {
  return request<TransferRecipient>("POST", "/transferrecipient", {
    type: "nuban",
    name: input.name,
    account_number: input.accountNumber,
    bank_code: input.bankCode,
    currency: "NGN",
    description: input.description,
    metadata: input.metadata,
  });
}

// ---------- Dedicated Virtual Accounts ----------

export interface DedicatedAccount {
  id: number;
  account_name: string;
  account_number: string;
  active: boolean;
  bank: { name: string; id: number; slug: string };
  customer: { customer_code: string };
}

export function createDedicatedAccount(customerCode: string): Promise<DedicatedAccount> {
  return request<DedicatedAccount>("POST", "/dedicated_account", {
    customer: customerCode,
    preferred_bank: env.PAYSTACK_DVA_PREFERRED_BANK,
  });
}

export function deactivateDedicatedAccount(dvaId: string): Promise<unknown> {
  return request<unknown>("DELETE", `/dedicated_account/${encodeURIComponent(dvaId)}`);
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
}

export function verifyTransaction(reference: string): Promise<VerifiedTransaction> {
  return request<VerifiedTransaction>("GET", `/transaction/verify/${encodeURIComponent(reference)}`);
}

// ---------- Transfers ----------

export interface Transfer {
  transfer_code: string;
  reference: string;
  status: "success" | "pending" | "otp" | "failed" | "reversed" | "abandoned" | "blocked" | "rejected" | "received";
  amount: number;
}

/**
 * Initiates a bank transfer. `reference` makes it idempotent at Paystack:
 * retrying with the same reference never pays twice.
 */
export function initiateTransfer(input: {
  amountKobo: bigint;
  recipientCode: string;
  reference: string;
  reason: string;
}): Promise<Transfer> {
  if (input.amountKobo > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Amount too large");
  return request<Transfer>("POST", "/transfer", {
    source: "balance",
    amount: Number(input.amountKobo),
    recipient: input.recipientCode,
    reference: input.reference,
    reason: input.reason.slice(0, 100),
    currency: "NGN",
  });
}

export function verifyTransfer(reference: string): Promise<Transfer> {
  return request<Transfer>("GET", `/transfer/verify/${encodeURIComponent(reference)}`);
}

/** Paystack transfer references: lowercase alphanumerics, `-` and `_`, 16–50 chars. */
export function newTransferReference(prefix: "rel" | "rfd", shortCode: string): string {
  return `${prefix}_${shortCode.toLowerCase().replace(/[^a-z0-9]/g, "")}_${crypto.randomBytes(8).toString("hex")}`;
}
