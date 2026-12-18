import type { DealStatus, Party } from "./api";

export function partyName(p: Party): string {
  return p.username ? `@${p.username}` : (p.firstName ?? `User ${p.tgId}`);
}

export function last4(account: string | null | undefined): string {
  return account ? account.slice(-4) : "";
}

const dateFmt = new Intl.DateTimeFormat("en-NG", { dateStyle: "medium", timeStyle: "short" });
export function formatDateTime(iso: string): string {
  return dateFmt.format(new Date(iso));
}

export function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Intl.DateTimeFormat("en-NG", { dateStyle: "medium" }).format(new Date(iso));
}

export const STATUS_META: Record<DealStatus, { label: string; className: string }> = {
  PENDING_ACCEPT: { label: "Pending", className: "bg-slate-500/15 text-slate-500" },
  AWAITING_PAYMENT: { label: "Awaiting payment", className: "bg-amber-500/15 text-amber-600" },
  FUNDED: { label: "Funded", className: "bg-emerald-500/15 text-emerald-600" },
  DELIVERED: { label: "Delivered", className: "bg-sky-500/15 text-sky-600" },
  RELEASING: { label: "Payout pending", className: "bg-indigo-500/15 text-indigo-500" },
  RELEASED: { label: "Released", className: "bg-emerald-600/15 text-emerald-600" },
  DISPUTED: { label: "Disputed", className: "bg-red-500/15 text-red-500" },
  REFUNDING: { label: "Refund pending", className: "bg-violet-500/15 text-violet-500" },
  REFUNDED: { label: "Refunded", className: "bg-violet-500/15 text-violet-500" },
  CANCELLED: { label: "Cancelled", className: "bg-zinc-500/15 text-zinc-500" },
};

export const FEE_PAYER_LABEL = { BUYER: "paid by buyer", SELLER: "paid by seller", SPLIT: "split 50/50" } as const;
