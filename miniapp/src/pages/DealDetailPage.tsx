import { Clock, CreditCard, Info, ShieldAlert, Zap } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, type Deal, type DealEvent } from "../lib/api";
import { FEE_PAYER_LABEL, formatDateTime, partyName } from "../lib/format";
import { haptic, openExternal } from "../lib/telegram";
import { AdminDealActions } from "../components/AdminDealActions";
import { ErrorState, FullScreenLoader, RoleBadge, Row, Section, Spinner, StatusPill } from "../components/ui";

const POLL_MS = 8000;

function PayBox({ deal }: { deal: Deal }) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const partial = deal.amountPaid.kobo !== "0";

  const pay = async () => {
    haptic.tap();
    setOpening(true);
    setError(null);
    try {
      const { url } = await api.checkout(deal.id);
      openExternal(url);
    } catch (err) {
      haptic.error();
      setError(err instanceof ApiError ? err.message : "Could not open the payment page.");
    } finally {
      setOpening(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-2xl border-2 border-tg-button/50 bg-tg-section-bg">
      <div className="bg-tg-button px-4 py-2.5 text-sm font-semibold text-tg-button-text">Pay into escrow</div>
      <div className="space-y-4 px-4 py-4">
        <div>
          <p className="text-xs text-tg-hint">Amount to pay{partial ? " (outstanding)" : ""}</p>
          <p className="text-3xl font-bold tracking-tight">{deal.outstanding.naira}</p>
          {partial && <p className="text-xs text-amber-600">{deal.amountPaid.naira} already received of {deal.total.naira}</p>}
        </div>
        <button
          onClick={() => void pay()}
          disabled={opening}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-tg-button py-3 font-semibold text-tg-button-text active:opacity-80 disabled:opacity-60"
        >
          {opening ? <Spinner className="h-4 w-4" /> : <CreditCard className="h-4 w-4" />} Pay with Paystack
        </button>
        {error && <p className="text-sm text-tg-destructive">{error}</p>}
        <ul className="space-y-1.5 text-xs text-tg-hint">
          <li className="flex gap-2">
            <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" /> Pay by card, bank transfer or USSD. This page updates to Funded on its own once Paystack confirms.
          </li>
          <li className="flex gap-2">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> The money is held in escrow until you release it to the seller.
          </li>
        </ul>
      </div>
    </section>
  );
}

const ACTOR_DOT: Record<DealEvent["actor"], string> = {
  BUYER: "bg-tg-button",
  SELLER: "bg-orange-500",
  ADMIN: "bg-violet-500",
  SYSTEM: "bg-emerald-500",
};

function Timeline({ events }: { events: DealEvent[] }) {
  if (events.length === 0) return <p className="px-4 py-4 text-sm text-tg-hint">No activity yet.</p>;
  return (
    <ol className="px-4 py-3">
      {events.map((e, i) => (
        <li key={e.id} className="relative flex gap-3 pb-4 last:pb-0">
          {i < events.length - 1 && <span className="absolute top-4 bottom-0 left-[5px] w-px bg-tg-separator" aria-hidden />}
          <span className={`mt-1.5 h-[11px] w-[11px] shrink-0 rounded-full ring-4 ring-tg-section-bg ${ACTOR_DOT[e.actor]}`} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{e.label}</p>
            <p className="text-xs text-tg-hint">
              {formatDateTime(e.createdAt)} · {e.actor.toLowerCase()}
              {e.detail ? ` · ${e.detail}` : ""}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

const NEXT_STEP: Partial<Record<Deal["status"], { BUYER: string; SELLER: string }>> = {
  PENDING_ACCEPT: { BUYER: "Waiting for the seller to accept in the group.", SELLER: "Accept or decline using the buttons on the group deal card." },
  AWAITING_PAYMENT: { BUYER: "Pay the amount below with Paystack to fund the escrow.", SELLER: "Waiting for the buyer's payment. Don't deliver yet." },
  FUNDED: { BUYER: "Funds are held safely. Release only after you receive the item.", SELLER: "Funds are secured — deliver now, then tap 📦 Mark Delivered in the group." },
  DELIVERED: { BUYER: "Received everything? Tap 💸 Release Funds on the group card.", SELLER: "Waiting for the buyer to release funds." },
  DISPUTED: { BUYER: "Funds are frozen. An admin will contact you.", SELLER: "Funds are frozen. An admin will contact you." },
  RELEASING: { BUYER: "You released the funds. The seller is being paid.", SELLER: "The buyer released the funds. Your payout is being sent to your bank account." },
  REFUNDING: { BUYER: "Your refund has been approved and is being processed.", SELLER: "This deal is being refunded to the buyer." },
};

export function DealDetailPage({ dealId }: { dealId: string }) {
  const [deal, setDeal] = useState<Deal | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const prevStatus = useRef<Deal["status"] | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api.deal(dealId);
      if (prevStatus.current === "AWAITING_PAYMENT" && d.status === "FUNDED") haptic.success();
      prevStatus.current = d.status;
      setDeal(d);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err : new ApiError("Could not load this deal.", 0));
    }
  }, [dealId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live-update while waiting for something to happen (e.g. the payment webhook).
  const shouldPoll = deal !== null && ["PENDING_ACCEPT", "AWAITING_PAYMENT", "RELEASING", "REFUNDING"].includes(deal.status);
  useEffect(() => {
    if (!shouldPoll) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [shouldPoll, load]);

  if (error && !deal) return <ErrorState message={error.status === 404 ? "Deal not found, or you are not part of it." : error.message} onRetry={error.status === 404 ? undefined : () => void load()} />;
  if (!deal) return <FullScreenLoader label="Loading deal…" />;

  const nextStep = deal.role !== "ADMIN" ? NEXT_STEP[deal.status]?.[deal.role] : undefined;

  return (
    <div className="space-y-4 px-3 pt-4">
      <header className="space-y-2 px-1">
        <div className="flex items-center justify-between gap-2">
          <h1 className="font-mono text-2xl font-bold">#{deal.shortCode}</h1>
          <StatusPill status={deal.status} />
        </div>
        <div className="flex items-center gap-2 text-sm text-tg-hint">
          <RoleBadge role={deal.role} />
          <span>Created {formatDateTime(deal.createdAt)}</span>
        </div>
      </header>

      {nextStep && (
        <div className="flex items-start gap-2.5 rounded-2xl bg-tg-button/10 px-4 py-3 text-sm">
          <Clock className="mt-0.5 h-4 w-4 shrink-0 text-tg-button" />
          <span>{nextStep}</span>
        </div>
      )}

      {deal.status === "DISPUTED" && deal.disputeReason && (
        <div className="flex items-start gap-2.5 rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
          <span className="whitespace-pre-line">{deal.disputeReason}</span>
        </div>
      )}

      {deal.canPay && <PayBox deal={deal} />}

      {deal.admin && <AdminDealActions deal={deal} onChange={setDeal} />}

      <Section title="Parties">
        <Row label="Buyer" value={`${partyName(deal.buyer)}${deal.role === "BUYER" ? " (you)" : ""}`} />
        <Row label="Seller" value={`${partyName(deal.seller)}${deal.role === "SELLER" ? " (you)" : ""}`} />
      </Section>

      <Section title="Terms">
        <p className="px-4 py-3 text-sm whitespace-pre-line">{deal.terms}</p>
      </Section>

      <Section title="Amounts">
        <Row label="Amount" value={deal.amount.naira} />
        <Row label="Escrow fee" value={`${deal.fee.naira} · ${FEE_PAYER_LABEL[deal.feePayer]}`} />
        <Row label="Total (buyer pays)" value={deal.total.naira} strong />
        <Row label="Seller receives" value={deal.sellerReceives.naira} />
        {deal.amountPaid.kobo !== "0" && <Row label="Received so far" value={deal.amountPaid.naira} />}
        {deal.payout && <Row label={deal.status === "REFUNDING" || deal.status === "REFUNDED" ? "Refund" : "Payout"} value={deal.payout.naira} />}
        {deal.settlementNote && <Row label="Payment ref" value={<span className="font-mono text-xs">{deal.settlementNote}</span>} />}
      </Section>

      <Section title="Activity">
        <Timeline events={deal.events} />
      </Section>

      {deal.role !== "ADMIN" && (
        <p className="px-2 text-center text-xs text-tg-hint">Accept, deliver, release and dispute using the buttons on the deal card in your Telegram group.</p>
      )}
    </div>
  );
}
