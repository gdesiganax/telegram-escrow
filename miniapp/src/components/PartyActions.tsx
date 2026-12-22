import { AlertOctagon, Ban, Check, Lock, PackageCheck, Send, Wallet, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useApp } from "../App";
import { ApiError, api, type Deal, type PartyAction } from "../lib/api";
import { confirmDialog, haptic } from "../lib/telegram";
import { Spinner } from "./ui";

function Btn({ icon, label, tone = "primary", busy, onClick }: { icon: ReactNode; label: string; tone?: "primary" | "danger" | "plain"; busy: boolean; onClick: () => void }) {
  const cls = tone === "primary" ? "bg-tg-button text-tg-button-text" : tone === "danger" ? "bg-red-500/12 text-red-500" : "bg-tg-section-bg text-tg-text";
  return (
    <button onClick={onClick} disabled={busy} className={`flex w-full items-center justify-center gap-2 rounded-xl py-3 text-[15px] font-semibold active:opacity-80 disabled:opacity-50 ${cls}`}>
      {busy ? <Spinner className="h-4 w-4" /> : icon} {label}
    </button>
  );
}

/** Buyer / seller buttons on the deal screen. The server enforces every rule; this only shows what fits. */
export function PartyActions({ deal, onChange }: { deal: Deal; onChange: (d: Deal) => void }) {
  const { me, navigate } = useApp();
  const [busy, setBusy] = useState<PartyAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [reason, setReason] = useState("");

  const isBuyer = deal.role === "BUYER";
  const isSeller = deal.role === "SELLER";
  if (!isBuyer && !isSeller) return null;

  const run = async (action: PartyAction, question?: string) => {
    if (question && !(await confirmDialog(question))) return;
    setBusy(action);
    setError(null);
    try {
      const updated = await api.act(deal.id, action, action === "dispute" || action === "dispute_note" ? reason.trim() : undefined);
      haptic.success();
      setReason("");
      setDisputeOpen(false);
      onChange(updated);
    } catch (err) {
      haptic.error();
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  };

  const buttons: ReactNode[] = [];
  const s = deal.status;

  if (s === "PENDING_ACCEPT" && isSeller) {
    if (me?.hasVerifiedBank) {
      buttons.push(<Btn key="acc" icon={<Check className="h-4 w-4" />} label="Accept deal" busy={busy === "accept"} onClick={() => void run("accept")} />);
    } else {
      buttons.push(<Btn key="bank" icon={<Wallet className="h-4 w-4" />} label="Set up payout bank to accept" busy={false} onClick={() => navigate({ name: "bank" })} />);
    }
    buttons.push(<Btn key="dec" icon={<X className="h-4 w-4" />} tone="plain" label="Decline" busy={busy === "decline"} onClick={() => void run("decline", "Decline this deal?")} />);
  }
  if (s === "PENDING_ACCEPT" && isBuyer) {
    buttons.push(<Btn key="wd" icon={<X className="h-4 w-4" />} tone="plain" label="Withdraw deal" busy={busy === "decline"} onClick={() => void run("decline", "Withdraw this deal?")} />);
  }
  if (s === "FUNDED" && isSeller) {
    buttons.push(
      <Btn key="dlv" icon={<PackageCheck className="h-4 w-4" />} label="I've delivered" busy={busy === "deliver"} onClick={() => void run("deliver", "Confirm you have delivered / shown up as agreed?")} />,
    );
  }
  if ((s === "FUNDED" || s === "DELIVERED") && isBuyer) {
    buttons.push(
      <Btn
        key="rel"
        icon={<Send className="h-4 w-4" />}
        label={`Release ${deal.sellerReceives.naira} to seller`}
        busy={busy === "release"}
        onClick={() => void run("release", `Release ${deal.sellerReceives.naira} to the seller? Only do this once you've received what you paid for. This can't be undone.`)}
      />,
    );
  }
  if (s === "AWAITING_PAYMENT" && deal.amountPaid.kobo === "0") {
    buttons.push(<Btn key="can" icon={<Ban className="h-4 w-4" />} tone="plain" label="Cancel deal" busy={busy === "cancel"} onClick={() => void run("cancel", "Cancel this deal?")} />);
  }
  const disputable = s === "AWAITING_PAYMENT" || s === "FUNDED" || s === "DELIVERED";
  // After paying, the buyer waits (24h by default) before they can report a problem, so an order
  // already in progress can't be cancelled straight away. The server enforces this too.
  const lockedUntil = isBuyer && deal.buyerDisputeOpensAt && new Date(deal.buyerDisputeOpensAt) > new Date() ? new Date(deal.buyerDisputeOpensAt) : null;
  const canDispute = disputable && !lockedUntil;

  return (
    <section className="space-y-2">
      {buttons}

      {canDispute && !disputeOpen && (
        <button onClick={() => setDisputeOpen(true)} className="flex w-full items-center justify-center gap-2 py-2 text-sm font-medium text-red-500">
          <AlertOctagon className="h-4 w-4" /> {isBuyer ? "They didn't come / something's wrong" : "Report a problem"}
        </button>
      )}

      {disputable && lockedUntil && (
        <div className="flex items-start gap-2 rounded-2xl bg-tg-section-bg px-3 py-2.5 text-xs text-tg-hint">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            You can report a problem from <b className="text-tg-text">{lockedUntil.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</b>. This protects orders already in progress. Your money stays safe in escrow until you release it.
          </span>
        </div>
      )}

      {(disputeOpen || s === "DISPUTED") && (
        <div className="space-y-2 rounded-2xl bg-tg-section-bg p-3">
          <p className="text-sm font-medium">{s === "DISPUTED" ? "Add details for the admin" : "What went wrong?"}</p>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value.slice(0, 1000))}
            rows={3}
            placeholder={isBuyer ? "e.g. The seller didn't show up at the agreed time" : "Describe the problem"}
            className="w-full resize-none rounded-xl bg-tg-secondary-bg px-3 py-2 text-sm outline-none placeholder:text-tg-hint"
          />
          {s === "DISPUTED" ? (
            <Btn key="note" icon={<Send className="h-4 w-4" />} label="Send to admin" busy={busy === "dispute_note"} onClick={() => reason.trim() && void run("dispute_note")} />
          ) : (
            <Btn
              key="dis"
              icon={<AlertOctagon className="h-4 w-4" />}
              tone="danger"
              label="Freeze money & call an admin"
              busy={busy === "dispute"}
              onClick={() => void run("dispute", "Open a dispute? The money stays frozen until an admin decides.")}
            />
          )}
        </div>
      )}

      {error && <p className="px-1 text-sm text-tg-destructive">{error}</p>}
    </section>
  );
}
