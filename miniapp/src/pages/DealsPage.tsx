import { AlertTriangle, BadgeCheck, ChevronRight, Inbox, Pencil, Plus, RefreshCw, ShieldCheck, Wrench } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useApp } from "../App";
import { ApiError, api, type Deal } from "../lib/api";
import { last4, partyName, timeAgo } from "../lib/format";
import { haptic } from "../lib/telegram";
import { ErrorState, RoleBadge, Skeleton, Spinner, StatusPill } from "../components/ui";

type Filter = "all" | "buying" | "selling" | "disputed";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "buying", label: "Buying" },
  { id: "selling", label: "Selling" },
  { id: "disputed", label: "Disputed" },
];

function BankBanner() {
  const { me, navigate } = useApp();
  if (!me) return null;
  if (me.hasVerifiedBank && me.bank) {
    return (
      <div className="flex items-center gap-3 rounded-2xl bg-tg-section-bg px-4 py-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-500">
          <BadgeCheck className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-medium">
            {me.bank.bankShortName} •••• {last4(me.bank.accountNumber)}
          </p>
          <p className="text-xs font-medium text-emerald-600">Verified payout bank</p>
        </div>
        <button
          onClick={() => {
            haptic.tap();
            navigate({ name: "bank" });
          }}
          className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium text-tg-link active:bg-tg-hint/10"
        >
          <Pencil className="h-3.5 w-3.5" /> Edit
        </button>
      </div>
    );
  }
  return (
    <button
      onClick={() => {
        haptic.tap();
        navigate({ name: "bank" });
      }}
      className="flex w-full items-center gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3.5 text-left active:opacity-80"
    >
      <AlertTriangle className="h-6 w-6 shrink-0 text-amber-500" />
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-semibold">Set up your payout bank</p>
        <p className="text-xs text-tg-hint">Needed to receive money (sellers and OS). Takes 30 seconds.</p>
      </div>
      <ChevronRight className="h-5 w-5 shrink-0 text-tg-hint" />
    </button>
  );
}

function DealCard({ deal, onOpen }: { deal: Deal; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="flex w-full items-center gap-3 border-b border-tg-separator px-4 py-3.5 text-left last:border-b-0 active:bg-tg-hint/10">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-sm font-semibold">#{deal.shortCode}</span>
          <RoleBadge role={deal.role} />
        </div>
        <p className="mt-0.5 truncate text-sm text-tg-hint">
          {deal.role === "SELLER" ? "from" : "with"} {partyName(deal.counterparty)} · {timeAgo(deal.createdAt)}
        </p>
        <p className="mt-0.5 truncate text-xs text-tg-subtitle">{deal.terms}</p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <span className="text-[15px] font-semibold">{deal.amount.naira}</span>
        <StatusPill status={deal.status} />
      </div>
    </button>
  );
}

export function DealsPage() {
  const { me, navigate, refreshMe } = useApp();
  const [deals, setDeals] = useState<Deal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setDeals(await api.deals());
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load deals.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    haptic.tap();
    setRefreshing(true);
    await Promise.all([load(), refreshMe()]);
    setRefreshing(false);
  };

  const filtered = useMemo(() => {
    if (!deals) return [];
    switch (filter) {
      case "buying":
        return deals.filter((d) => d.role === "BUYER");
      case "selling":
        return deals.filter((d) => d.role === "SELLER");
      case "disputed":
        return deals.filter((d) => d.status === "DISPUTED");
      default:
        return deals;
    }
  }, [deals, filter]);

  const counts = me?.counts;

  return (
    <div className="space-y-4 px-3 pt-4">
      <header className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-6 w-6 text-tg-button" />
          <div>
            <h1 className="text-xl leading-tight font-bold">My Deals</h1>
            {counts && (
              <p className="text-xs text-tg-hint">
                {counts.buyingActive} buying · {counts.sellingActive} selling active
                {counts.disputed > 0 && <span className="text-red-500"> · {counts.disputed} disputed</span>}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {me?.admin && (
            <button
              onClick={() => {
                haptic.tap();
                navigate({ name: "admin" });
              }}
              className="flex items-center gap-1 rounded-full bg-violet-500/15 px-3 py-1.5 text-sm font-semibold text-violet-500 active:opacity-80"
            >
              <Wrench className="h-4 w-4" /> Admin
            </button>
          )}
          <button onClick={() => void refresh()} className="rounded-full p-2 text-tg-link active:bg-tg-hint/10" aria-label="Refresh">
            {refreshing ? <Spinner className="h-5 w-5" /> : <RefreshCw className="h-5 w-5" />}
          </button>
        </div>
      </header>

      <button
        onClick={() => {
          haptic.tap();
          navigate({ name: "new-deal" });
        }}
        className="flex w-full items-center gap-3 rounded-2xl bg-tg-button px-4 py-4 text-left text-tg-button-text active:opacity-85"
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/20">
          <Plus className="h-6 w-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[16px] font-semibold">🛡 Hire / Pay Seller (Client)</span>
          <span className="block text-xs opacity-85">Pay a seller or an OS transport fee safely. No show? Get your money back.</span>
        </span>
        <ChevronRight className="h-5 w-5 opacity-80" />
      </button>

      <button
        onClick={() => {
          haptic.tap();
          navigate({ name: "post-service" });
        }}
        className="flex w-full items-center gap-3 rounded-2xl border border-tg-button/30 bg-tg-section-bg px-4 py-4 text-left text-tg-text active:opacity-85"
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-tg-button/15 text-tg-button">
          <Plus className="h-6 w-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[16px] font-semibold">🏷 Post Service Offer (Seller / OS)</span>
          <span className="block text-xs text-tg-hint">Post location, session type and price for the first client to book.</span>
        </span>
        <ChevronRight className="h-5 w-5 text-tg-hint" />
      </button>

      <BankBanner />

      <div className="flex gap-1 rounded-xl bg-tg-section-bg p-1" role="tablist">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            role="tab"
            aria-selected={filter === f.id}
            onClick={() => {
              haptic.select();
              setFilter(f.id);
            }}
            className={`flex-1 rounded-lg py-1.5 text-sm font-medium transition-colors ${
              filter === f.id ? "bg-tg-button text-tg-button-text" : "text-tg-hint"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {error && !deals ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !deals ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-20" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-14 text-center text-tg-hint">
          <Inbox className="h-10 w-10" />
          <p className="text-sm">{filter === "all" ? "No deals yet." : "No deals in this tab."}</p>
          {filter === "all" && <p className="max-w-xs text-xs">Tap “New escrow deal” above to start one.</p>}
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl bg-tg-section-bg">
          {filtered.map((d) => (
            <DealCard
              key={d.id}
              deal={d}
              onOpen={() => {
                haptic.tap();
                navigate({ name: "deal", id: d.id });
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}
