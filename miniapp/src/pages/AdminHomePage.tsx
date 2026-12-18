import { ChevronRight, ClipboardList, Gavel, Megaphone, RefreshCw, Settings, ShieldCheck, Undo2, Users, UserCog, Wallet } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useApp, type Route } from "../App";
import { ApiError, api, type AdminOverview, type Permission } from "../lib/api";
import { haptic } from "../lib/telegram";
import { ErrorState, FullScreenLoader, Spinner } from "../components/ui";

function Stat({ label, value, sub, tone = "" }: { label: string; value: string | number; sub?: string; tone?: string }) {
  return (
    <div className="rounded-2xl bg-tg-section-bg px-4 py-3">
      <p className="text-xs text-tg-hint">{label}</p>
      <p className={`text-xl font-bold ${tone}`}>{value}</p>
      {sub && <p className="text-xs text-tg-hint">{sub}</p>}
    </div>
  );
}

function MenuItem({ icon, label, badge, onClick }: { icon: ReactNode; label: string; badge?: number; onClick: () => void }) {
  return (
    <button onClick={onClick} className="flex w-full items-center gap-3 border-b border-tg-separator px-4 py-3.5 text-left last:border-b-0 active:bg-tg-hint/10">
      <span className="text-tg-button">{icon}</span>
      <span className="flex-1 text-[15px]">{label}</span>
      {badge ? <span className="rounded-full bg-red-500 px-2 py-0.5 text-xs font-bold text-white">{badge}</span> : null}
      <ChevronRight className="h-4 w-4 text-tg-hint" />
    </button>
  );
}

export function AdminHomePage() {
  const { navigate } = useApp();
  const [data, setData] = useState<AdminOverview | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.admin.overview());
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err : new ApiError("Could not load the admin panel.", 0));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error && !data) return <ErrorState message={error.status === 404 ? "You don't have admin access." : error.message} onRetry={error.status === 404 ? undefined : () => void load()} />;
  if (!data) return <FullScreenLoader label="Loading admin panel…" />;

  const { stats, access, settings } = data;
  const has = (p: Permission) => access.isOwner || access.permissions.includes(p);
  const go = (route: Route) => {
    haptic.tap();
    navigate(route);
  };

  return (
    <div className="space-y-4 px-3 pt-4">
      <header className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-6 w-6 text-violet-500" />
          <div>
            <h1 className="text-xl leading-tight font-bold">Admin Panel</h1>
            <p className="text-xs text-tg-hint">{access.isOwner ? "Owner · full access" : `Admin · ${access.permissions.join(", ")}`}</p>
          </div>
        </div>
        <button
          onClick={async () => {
            haptic.tap();
            setRefreshing(true);
            await load();
            setRefreshing(false);
          }}
          className="rounded-full p-2 text-tg-link active:bg-tg-hint/10"
          aria-label="Refresh"
        >
          {refreshing ? <Spinner className="h-5 w-5" /> : <RefreshCw className="h-5 w-5" />}
        </button>
      </header>

      {settings.paused && <div className="rounded-2xl bg-amber-500/15 px-4 py-3 text-sm font-medium text-amber-600">⏸ Escrow is paused. No new deals can be created or accepted.</div>}

      <div className="grid grid-cols-2 gap-2">
        <Stat label="Seller payouts due" value={stats.payoutsDue.count} sub={stats.payoutsDue.total.naira} tone={stats.payoutsDue.count ? "text-amber-600" : ""} />
        <Stat label="Refunds due" value={stats.refundsDue.count} sub={stats.refundsDue.total.naira} tone={stats.refundsDue.count ? "text-amber-600" : ""} />
        <Stat label="Disputes" value={stats.disputed} tone={stats.disputed ? "text-red-500" : ""} />
        <Stat label="Active deals" value={stats.active} sub={`${stats.total} total`} />
        <Stat label="Held in escrow" value={stats.held.naira} />
        <Stat label="Fees earned" value={stats.fees.naira} sub={`${stats.releasedCount} completed · ${stats.volume.naira}`} />
      </div>

      <div className="overflow-hidden rounded-2xl bg-tg-section-bg">
        {has("payouts") && <MenuItem icon={<Wallet className="h-5 w-5" />} label="Pay sellers" badge={stats.payoutsDue.count} onClick={() => go({ name: "admin-deals", view: "payouts" })} />}
        {has("payouts") && <MenuItem icon={<Undo2 className="h-5 w-5" />} label="Refund buyers" badge={stats.refundsDue.count} onClick={() => go({ name: "admin-deals", view: "refunds" })} />}
        {has("deals") && <MenuItem icon={<Gavel className="h-5 w-5" />} label="Disputes" badge={stats.disputed} onClick={() => go({ name: "admin-deals", view: "disputes" })} />}
        {has("deals") && <MenuItem icon={<ClipboardList className="h-5 w-5" />} label="All deals" onClick={() => go({ name: "admin-deals", view: "active" })} />}
        {has("users") && <MenuItem icon={<Users className="h-5 w-5" />} label="Users" onClick={() => go({ name: "admin-users" })} />}
        {(has("settings") || has("broadcast")) && <MenuItem icon={<Settings className="h-5 w-5" />} label="Settings & broadcast" onClick={() => go({ name: "admin-settings" })} />}
        {access.isOwner && <MenuItem icon={<UserCog className="h-5 w-5" />} label="Admin team & permissions" onClick={() => go({ name: "admin-team" })} />}
        {access.isOwner && <MenuItem icon={<Megaphone className="h-5 w-5" />} label="Admin activity log" onClick={() => go({ name: "admin-audit" })} />}
      </div>

      <p className="px-2 text-center text-xs text-tg-hint">
        Fee {settings.feePercent}% · Limits {settings.min.naira} – {settings.max.naira}
      </p>
    </div>
  );
}
