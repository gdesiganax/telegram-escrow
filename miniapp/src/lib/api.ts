import { WebApp } from "./telegram";

// ---------- Types (mirror src/server/miniappApi.ts) ----------

export type DealStatus =
  | "PENDING_ACCEPT"
  | "AWAITING_PAYMENT"
  | "FUNDED"
  | "DELIVERED"
  | "RELEASING"
  | "RELEASED"
  | "DISPUTED"
  | "REFUNDING"
  | "REFUNDED"
  | "CANCELLED";

export type Role = "BUYER" | "SELLER" | "ADMIN";

export interface Money {
  kobo: string;
  naira: string;
}

export interface Party {
  tgId: string;
  username: string | null;
  firstName: string | null;
}

export interface DealEvent {
  id: number;
  action: string;
  label: string;
  detail: string | null;
  actor: "BUYER" | "SELLER" | "ADMIN" | "SYSTEM";
  createdAt: string;
  metadata?: unknown;
}

export interface Deal {
  id: string;
  shortCode: string;
  status: DealStatus;
  role: Role;
  isActive: boolean;
  buyer: Party;
  seller: Party;
  counterparty: Party;
  terms: string;
  feePayer: "BUYER" | "SELLER" | "SPLIT";
  amount: Money;
  fee: Money;
  total: Money;
  sellerReceives: Money;
  amountPaid: Money;
  outstanding: Money;
  virtualAccount: { bankName: string | null; accountNumber: string | null; accountName: string | null } | null;
  disputeReason: string | null;
  payoutStatus: "NONE" | "PENDING" | "SUCCESS" | "FAILED";
  payoutReference: string | null;
  fundedAt: string | null;
  releasedAt: string | null;
  createdAt: string;
  updatedAt: string;
  events: DealEvent[];
}

export interface Profile {
  tgId: string;
  username: string | null;
  firstName: string;
  isBanned: boolean;
  isAdmin: boolean;
  hasVerifiedBank: boolean;
  bank: {
    bankName: string | null;
    bankShortName: string;
    bankCode: string | null;
    accountNumber: string | null;
    accountName: string | null;
  } | null;
}

export interface Me extends Profile {
  counts: { buyingActive: number; sellingActive: number; disputed: number };
}

export interface Bank {
  code: string;
  name: string;
  shortName: string;
  popular: boolean;
}

// ---------- Client ----------

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const API_BASE = `${(import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, "") ?? ""}/api/miniapp`;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": WebApp.initData,
        ...init.headers,
      },
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError("Network error. Check your connection and try again.", 0);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status);
  return body as T;
}

export const api = {
  me: () => request<Me>("/me"),
  banks: () => request<{ banks: Bank[] }>("/banks").then((r) => r.banks),
  resolveBank: (bankCode: string, accountNumber: string, signal?: AbortSignal) =>
    request<{ accountName: string; accountNumber: string }>("/bank/resolve", {
      method: "POST",
      body: JSON.stringify({ bankCode, accountNumber }),
      signal,
    }),
  saveBank: (input: { bankCode: string; bankName: string; accountNumber: string; accountName: string }) =>
    request<Profile>("/bank/save", { method: "POST", body: JSON.stringify(input) }),
  deals: () => request<{ deals: Deal[] }>("/deals").then((r) => r.deals),
  deal: (id: string) => request<{ deal: Deal }>(`/deals/${encodeURIComponent(id)}`).then((r) => r.deal),
};
