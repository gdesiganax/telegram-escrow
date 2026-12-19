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
  canPay: boolean;
  /** Buyer only: when they may report a problem (ISO), or null if they can now / no payment yet. */
  buyerDisputeOpensAt?: string | null;
  disputeReason: string | null;
  payoutStatus: "NONE" | "PENDING" | "SUCCESS" | "FAILED";
  payout: Money | null;
  settlementNote: string | null;
  settledAt: string | null;
  fundedAt: string | null;
  releasedAt: string | null;
  createdAt: string;
  updatedAt: string;
  events: DealEvent[];
  /** Present only for admins with the deals or payouts permission. */
  admin: {
    paymentReference: string | null;
    paystackRefundId: string | null;
    groupChatId: string;
    sellerBank: BankDetails | null;
    buyerBank: BankDetails | null;
  } | null;
}

export interface BankDetails {
  bankName: string | null;
  accountNumber: string | null;
  accountName: string | null;
}

export type Permission = "deals" | "payouts" | "users" | "settings" | "broadcast";

export interface AdminAccess {
  isOwner: boolean;
  permissions: Permission[];
}

export interface AdminSettings {
  feePercent: string;
  min: Money;
  max: Money;
  paused: boolean;
  memberWelcome: boolean;
  buyerLockHours: number;
}

export interface AdminOverview {
  access: AdminAccess;
  stats: {
    total: number;
    active: number;
    disputed: number;
    releasedCount: number;
    volume: Money;
    fees: Money;
    held: Money;
    payoutsDue: { count: number; total: Money };
    refundsDue: { count: number; total: Money };
  };
  settings: AdminSettings;
  permissionInfo: Record<Permission, string>;
}

export type AdminView = "payouts" | "refunds" | "disputes" | "active" | "all";
export type AdminAction = "release" | "refund" | "freeze" | "cancel" | "mark_paid" | "paystack_refund";

export interface AdminUserRow {
  tgId: string;
  username: string | null;
  firstName: string;
  isBanned: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  bank: { bankName: string | null; accountLast4: string; accountName: string | null } | null;
  createdAt: string;
}

export interface TeamMember {
  tgId: string;
  username: string | null;
  firstName: string | null;
  isOwner: boolean;
  permissions: Permission[];
  grantedAt?: string;
}

export interface Team {
  owners: TeamMember[];
  admins: TeamMember[];
  permissionInfo?: Record<Permission, string>;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  target: string | null;
  metadata: unknown;
  createdAt: string;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

export interface Profile {
  tgId: string;
  username: string | null;
  firstName: string;
  isBanned: boolean;
  admin: AdminAccess | null;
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

export interface AppConfig {
  feePercent: string;
  feeBps: number;
  min: Money;
  max: Money;
  paused: boolean;
  buyerLockHours: number;
}

export interface GroupOption {
  id: string;
  title: string;
}

export interface SellerLookup {
  tgId: string;
  username: string | null;
  firstName: string;
  hasBank: boolean;
  isBanned: boolean;
}

export type PartyAction = "accept" | "decline" | "cancel" | "deliver" | "release" | "dispute" | "dispute_note";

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
  config: () => request<AppConfig>("/config"),
  groups: (token: string | null) => request<{ current: GroupOption | null; groups: GroupOption[] }>(`/groups${token ? `?token=${encodeURIComponent(token)}` : ""}`),
  lookupUser: (username: string, signal?: AbortSignal) =>
    request<SellerLookup>("/users/lookup", { method: "POST", body: JSON.stringify({ username }), signal }),
  createDeal: (input: { groupId: string; seller: string; amount: string; terms: string; feePayer: "BUYER" | "SELLER" | "SPLIT" }) =>
    request<{ id: string; shortCode: string }>("/deals", { method: "POST", body: JSON.stringify(input) }),
  createServiceOffer: (input: { groupId: string; description: string; location: string; sessionType: "ST" | "OVN"; amount: string }) =>
    request<{ id: string; shortCode: string }>("/service-offers", { method: "POST", body: JSON.stringify(input) }),
  act: (id: string, action: PartyAction, reason?: string) =>
    request<{ deal: Deal }>(`/deals/${encodeURIComponent(id)}/act`, { method: "POST", body: JSON.stringify({ action, reason }) }).then((r) => r.deal),
  checkout: (id: string) => request<{ url: string; amount: Money }>(`/deals/${encodeURIComponent(id)}/checkout`, { method: "POST" }),

  admin: {
    overview: () => request<AdminOverview>("/admin/overview"),
    deals: (view: AdminView, q = "", page = 1) =>
      request<{ deals: Deal[]; pagination: Pagination }>(`/admin/deals?view=${view}&q=${encodeURIComponent(q)}&page=${page}&limit=10`),
    action: (id: string, action: AdminAction, note?: string) =>
      request<{ deal: Deal }>(`/admin/deals/${encodeURIComponent(id)}/action`, { method: "POST", body: JSON.stringify({ action, note }) }).then((r) => r.deal),
    users: (q = "", page = 1) => request<{ users: AdminUserRow[]; pagination: Pagination }>(`/admin/users?q=${encodeURIComponent(q)}&page=${page}&limit=10`),
    setBanned: (tgId: string, banned: boolean) =>
      request<{ ok: true }>(`/admin/users/${tgId}/ban`, { method: "POST", body: JSON.stringify({ banned }) }),
    saveSettings: (input: { feePercent?: string; minNaira?: string; maxNaira?: string; paused?: boolean; memberWelcome?: boolean; buyerLockHours?: number }) =>
      request<{ settings: AdminSettings }>("/admin/settings", { method: "POST", body: JSON.stringify(input) }).then((r) => r.settings),
    broadcast: (message: string) => request<{ ok: number; failed: number }>("/admin/broadcast", { method: "POST", body: JSON.stringify({ message }) }),
    team: () => request<Team>("/admin/team"),
    grant: (user: string, permissions: Permission[]) => request<Team>("/admin/team", { method: "POST", body: JSON.stringify({ user, permissions }) }),
    revoke: (tgId: string) => request<Team>(`/admin/team/${tgId}`, { method: "DELETE" }),
    audit: () => request<{ entries: AuditEntry[] }>("/admin/audit").then((r) => r.entries),
  },
};
