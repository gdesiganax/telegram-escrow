import { Inbox, Search } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useApp } from "../App";
import { ApiError, api, type AdminView, type Deal } from "../lib/api";
import { partyName, timeAgo } from "../lib/format";
import { haptic } from "../lib/telegram";
import { ErrorState, Skeleton, StatusPill } from "../components/ui";

const TABS: { id: AdminView; label: string; needsDeals?: boolean }[] = [
  { id: "payouts", label: "Pay sellers" },
  { id: "refunds", label: "Refunds" },
  { id: "disputes", label: "Disputes", needsDeals: true },
  { id: "active", label: "Active", needsDeals: true },
  { id: "all", label: "All", needsDeals: true },
];

export function AdminDealsPage({ initialView }: { initialView: AdminView }) {
  const { me, navigate } = useApp();
  const [view, setView] = useState<AdminView>(initialView);
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [deals, setDeals] = useState<Deal[] | null>(null);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const canDeals = me?.admin?.isOwner || me?.admin?.permissions.includes("deals");
  const canPayouts = me?.admin?.isOwner || me?.admin?.permissions.includes("payouts");
  const tabs = TABS.filter((t) => (t.needsDeals ? canDeals : canPayouts || canDeals));

  const load = useCallback(async () => {
    setDeals(null);
    try {
      const result = await api.admin.deals(view, submitted, page);
      setDeals(result.deals);
      setPages(result.pagination.pages);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load deals.");
    }
  }, [view, submitted, page]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-3 px-3 pt-4">
      <h1 className="px-1 text-xl font-bold">Deals</h1>

      <div className="flex gap-1 overflow-x-auto rounded-xl bg-tg-section-bg p-1">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => {
              haptic.select();
              setView(t.id);
              setPage(1);
            }}
            className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium ${view === t.id ? "bg-tg-button text-tg-button-text" : "text-tg-hint"}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setSubmitted(query.trim());
          setPage(1);
        }}
        className="flex items-center gap-2 rounded-xl bg-tg-section-bg px-3"
      >
        <Search className="h-4 w-4 text-tg-hint" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Deal code, @username or Telegram ID"
          className="w-full bg-transparent py-2.5 text-sm outline-none placeholder:text-tg-hint"
          enterKeyHint="search"
        />
      </form>

      {error && !deals ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !deals ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-20" />
          ))}
        </div>
      ) : deals.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-14 text-tg-hint">
          <Inbox className="h-10 w-10" />
          <p className="text-sm">Nothing here.</p>
        </div>
      ) : (
        <>
        <div className="overflow-hidden rounded-2xl bg-tg-section-bg">
          {deals.map((d) => (
            <button
              key={d.id}
              onClick={() => {
                haptic.tap();
                navigate({ name: "deal", id: d.id });
              }}
              className="flex w-full items-center gap-3 border-b border-tg-separator px-4 py-3.5 text-left last:border-b-0 active:bg-tg-hint/10"
            >
              <div className="min-w-0 flex-1">
                <span className="font-mono text-sm font-semibold">#{d.shortCode}</span>
                <p className="mt-0.5 truncate text-sm text-tg-hint">
                  {partyName(d.buyer)} → {partyName(d.seller)} · {timeAgo(d.updatedAt)}
                </p>
                <p className="mt-0.5 truncate text-xs text-tg-subtitle">{d.terms}</p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1.5">
                <span className="text-[15px] font-semibold">{(view === "payouts" || view === "refunds") && d.payout ? d.payout.naira : d.amount.naira}</span>
                <StatusPill status={d.status} />
              </div>
            </button>
          ))}
        </div>
        <div className="flex items-center justify-between px-1 py-2">
          <button disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} className="rounded-lg bg-tg-section-bg px-3 py-2 text-sm disabled:opacity-40">⬅️ Prev</button>
          <span className="text-xs text-tg-hint">Page {page} / {pages}</span>
          <button disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))} className="rounded-lg bg-tg-section-bg px-3 py-2 text-sm disabled:opacity-40">Next ➡️</button>
        </div>
        </>
      )}
    </div>
  );
}
