import { Ban, Copy, Gavel, Landmark, RotateCcw, Snowflake, Undo2, Wallet } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useApp } from "../App";
import { ApiError, api, type AdminAction, type BankDetails, type Deal, type Permission } from "../lib/api";
import { confirmDialog, copyText, haptic } from "../lib/telegram";
import { useToast } from "./Toast";
import { Spinner } from "./ui";

function BankCard({ title, bank, amount }: { title: string; bank: BankDetails; amount: string }) {
  const toast = useToast();
  const copy = async (value: string, what: string) => {
    if (await copyText(value)) {
      haptic.success();
      toast(`${what} copied`);
    }
  };
  return (
    <div className="space-y-2 rounded-xl bg-tg-secondary-bg p-3">
      <p className="text-xs text-tg-hint">{title}</p>
      <button onClick={() => void copy(amount.replace(/[₦,]/g, ""), "Amount")} className="flex items-center gap-2 text-2xl font-bold active:opacity-70">
        {amount} <Copy className="h-4 w-4 text-tg-hint" />
      </button>
      <p className="font-semibold">{bank.bankName}</p>
      <button onClick={() => void copy(bank.accountNumber ?? "", "Account number")} className="flex items-center gap-2 font-mono text-xl font-bold tracking-widest active:opacity-70">
        {bank.accountNumber} <Copy className="h-4 w-4 text-tg-hint" />
      </button>
      <p className="text-sm">{bank.accountName}</p>
    </div>
  );
}

function ActionButton({ icon, label, tone = "primary", onClick, busy }: { icon: ReactNode; label: string; tone?: "primary" | "danger" | "plain"; onClick: () => void; busy: boolean }) {
  const cls =
    tone === "primary"
      ? "bg-tg-button text-tg-button-text"
      : tone === "danger"
        ? "bg-red-500/15 text-red-500"
        : "bg-tg-secondary-bg text-tg-text";
  return (
    <button onClick={onClick} disabled={busy} className={`flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold active:opacity-80 disabled:opacity-50 ${cls}`}>
      {busy ? <Spinner className="h-4 w-4" /> : icon} {label}
    </button>
  );
}

/** Admin-only panel on the deal screen. Every action is re-checked by the server. */
export function AdminDealActions({ deal, onChange }: { deal: Deal; onChange: (d: Deal) => void }) {
  const { me } = useApp();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<AdminAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const perms = new Set<Permission>(me?.admin?.permissions ?? []);
  const has = (p: Permission) => me?.admin?.isOwner === true || perms.has(p);
  const admin = deal.admin;
  if (!admin) return null;

  const paid = deal.amountPaid.kobo !== "0";
  const refundPending = deal.status === "REFUNDING" && admin.paystackRefundId !== null && deal.payoutStatus === "PENDING";

  const run = async (action: AdminAction, question: string) => {
    if (!(await confirmDialog(question))) return;
    setBusy(action);
    setError(null);
    try {
      const updated = await api.admin.action(deal.id, action, note.trim() || undefined);
      haptic.success();
      setNote("");
      onChange(updated);
    } catch (err) {
      haptic.error();
      setError(err instanceof ApiError ? err.message : "Action failed.");
    } finally {
      setBusy(null);
    }
  };

  const sections: ReactNode[] = [];

  if (deal.status === "RELEASING" && has("payouts")) {
    sections.push(
      <div key="payout" className="space-y-3">
        {admin.sellerBank ? (
          <BankCard title="Pay the seller" bank={admin.sellerBank} amount={deal.payout?.naira ?? deal.sellerReceives.naira} />
        ) : (
          <p className="text-sm text-tg-destructive">The seller has no payout bank on file.</p>
        )}
        <ActionButton
          icon={<Wallet className="h-4 w-4" />}
          label="I've paid the seller — mark paid"
          busy={busy === "mark_paid"}
          onClick={() => void run("mark_paid", `Confirm you have sent ${deal.payout?.naira} to the seller. The deal will be marked complete.`)}
        />
      </div>,
    );
  }

  if (deal.status === "REFUNDING" && has("payouts")) {
    sections.push(
      <div key="refund" className="space-y-3">
        <p className="text-sm">
          Refund <b>{deal.payout?.naira}</b> to the buyer.
          {refundPending && <span className="block text-amber-600">A Paystack refund is in progress. The deal completes automatically when Paystack finishes it.</span>}
          {deal.payoutStatus === "FAILED" && <span className="block text-red-500">The Paystack refund failed. Refund the buyer manually.</span>}
        </p>
        {admin.buyerBank && <BankCard title="Buyer's bank (if refunding manually)" bank={admin.buyerBank} amount={deal.payout?.naira ?? ""} />}
        {admin.paymentReference && !refundPending && deal.payoutStatus !== "FAILED" && (
          <ActionButton
            icon={<RotateCcw className="h-4 w-4" />}
            label="Refund through Paystack"
            busy={busy === "paystack_refund"}
            onClick={() => void run("paystack_refund", `Ask Paystack to refund ${deal.payout?.naira} to the buyer's original payment method?`)}
          />
        )}
        {!refundPending && (
          <ActionButton
            icon={<Wallet className="h-4 w-4" />}
            tone="plain"
            label="I've refunded the buyer manually — mark refunded"
            busy={busy === "mark_paid"}
            onClick={() => void run("mark_paid", `Confirm you have sent ${deal.payout?.naira} back to the buyer.`)}
          />
        )}
      </div>,
    );
  }

  if (has("deals")) {
    const canResolve = deal.status === "DISPUTED" || deal.status === "FUNDED" || deal.status === "DELIVERED";
    if (canResolve && paid) {
      sections.push(
        <div key="resolve" className="grid gap-2">
          <ActionButton
            icon={<Gavel className="h-4 w-4" />}
            label="Release to seller"
            busy={busy === "release"}
            onClick={() => void run("release", `Release this deal to the seller? They will be owed ${deal.sellerReceives.naira}.`)}
          />
          <ActionButton
            icon={<Undo2 className="h-4 w-4" />}
            tone="danger"
            label="Refund the buyer"
            busy={busy === "refund"}
            onClick={() => void run("refund", `Refund the buyer ${deal.amountPaid.naira}? The seller will not be paid.`)}
          />
        </div>,
      );
    }
    if (deal.status === "AWAITING_PAYMENT" || deal.status === "FUNDED" || deal.status === "DELIVERED") {
      sections.push(
        <ActionButton
          key="freeze"
          icon={<Snowflake className="h-4 w-4" />}
          tone="plain"
          label="Freeze deal (open a dispute)"
          busy={busy === "freeze"}
          onClick={() => void run("freeze", "Freeze this deal? No money can move until an admin resolves it.")}
        />,
      );
    }
    if (!paid && (deal.status === "PENDING_ACCEPT" || deal.status === "AWAITING_PAYMENT" || deal.status === "DISPUTED")) {
      sections.push(
        <ActionButton key="cancel" icon={<Ban className="h-4 w-4" />} tone="danger" label="Cancel deal" busy={busy === "cancel"} onClick={() => void run("cancel", "Cancel this deal? Nothing has been paid.")} />,
      );
    }
  }

  return (
    <section className="space-y-3 rounded-2xl border border-violet-500/40 bg-violet-500/5 p-4">
      <div className="flex items-center gap-2 text-sm font-semibold text-violet-500">
        <Landmark className="h-4 w-4" /> Admin
      </div>
      <div className="space-y-1 text-xs text-tg-hint">
        <p>
          Paid in: <b className="text-tg-text">{deal.amountPaid.naira}</b> of {deal.total.naira}
        </p>
        {admin.paymentReference && <p className="font-mono break-all">Paystack ref: {admin.paymentReference}</p>}
        {deal.settledAt && <p>Settled {new Date(deal.settledAt).toLocaleString()}</p>}
      </div>
      {sections.length > 0 ? (
        <>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, 255))}
            rows={2}
            placeholder="Note / bank transfer reference (optional, saved with the action)"
            className="w-full resize-none rounded-xl bg-tg-section-bg px-3 py-2 text-sm outline-none placeholder:text-tg-hint"
          />
          <div className="space-y-3">{sections}</div>
        </>
      ) : (
        <p className="text-sm text-tg-hint">No admin actions available for this deal right now.</p>
      )}
      {error && <p className="text-sm text-tg-destructive">{error}</p>}
    </section>
  );
}
