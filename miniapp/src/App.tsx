import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { MessageCircle } from "lucide-react";
import { ApiError, api, type AdminView, type Me } from "./lib/api";
import { getStartParam, isTelegram, useBackButton } from "./lib/telegram";
import { ErrorState, FullScreenLoader } from "./components/ui";
import { AdminAuditPage } from "./pages/AdminAuditPage";
import { AdminDealsPage } from "./pages/AdminDealsPage";
import { AdminHomePage } from "./pages/AdminHomePage";
import { AdminSettingsPage } from "./pages/AdminSettingsPage";
import { AdminTeamPage } from "./pages/AdminTeamPage";
import { AdminUsersPage } from "./pages/AdminUsersPage";
import { BankSetupPage } from "./pages/BankSetupPage";
import { DealDetailPage } from "./pages/DealDetailPage";
import { DealsPage } from "./pages/DealsPage";
import { NewDealPage } from "./pages/NewDealPage";
import { PostServicePage } from "./pages/PostServicePage";

export type Route =
  | { name: "deals" }
  | { name: "bank" }
  | { name: "deal"; id: string }
  | { name: "new-deal" }
  | { name: "post-service" }
  | { name: "admin" }
  | { name: "admin-deals"; view: AdminView }
  | { name: "admin-users" }
  | { name: "admin-settings" }
  | { name: "admin-team" }
  | { name: "admin-audit" };

interface AppState {
  me: Me | null;
  refreshMe: () => Promise<void>;
  setMe: (updater: (me: Me | null) => Me | null) => void;
  navigate: (route: Route) => void;
  goBack: () => void;
  /** The screen the Mini App was deep-linked to (via startapp), if any. */
  launchRoute: Route["name"] | null;
  /** Signed group token when the app was opened from a group's Open Escrow button. */
  groupToken: string | null;
}

const AppContext = createContext<AppState | null>(null);
export function useApp(): AppState {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp outside <App>");
  return ctx;
}

/** Group-launch links open the matching form directly; other startapp values retain their routes. */
function initialStack(): Route[] {
  const param = getStartParam();
  const home: Route = { name: "deals" };
  if (param === "bank") return [home, { name: "bank" }];
  if (param === "admin") return [home, { name: "admin" }];
  if (param === "new" || (param && /^g(?:n)?\d{1,20}_[0-9a-f]{12}$/i.test(param))) return [home, { name: "new-deal" }];
  if (param === "post_service" || param?.startsWith("post_service_")) return [home, { name: "post-service" }];
  const m = param ? /^deal_([A-Za-z0-9-]{1,64})$/.exec(param) : null;
  if (m?.[1]) return [home, { name: "deal", id: m[1] }];
  return [home];
}

export default function App() {
  const [stack, setStack] = useState<Route[]>(initialStack);
  const [groupToken] = useState<string | null>(() => {
    const p = getStartParam();
    if (p?.startsWith("post_service_")) return p.slice("post_service_".length);
    return p && /^g/.test(p) ? p : null;
  });
  const [launchRoute] = useState<Route["name"] | null>(() => (stack.length > 1 ? (stack[stack.length - 1]?.name ?? null) : null));
  const [me, setMeState] = useState<Me | null>(null);
  const [bootError, setBootError] = useState<ApiError | null>(null);
  const [booting, setBooting] = useState(true);

  const refreshMe = useCallback(async () => {
    try {
      setMeState(await api.me());
      setBootError(null);
    } catch (err) {
      setBootError(err instanceof ApiError ? err : new ApiError("Unexpected error", 0));
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  const navigate = useCallback((route: Route) => {
    setStack((s) => [...s, route]);
    window.scrollTo(0, 0);
  }, []);
  const goBack = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const setMe = useCallback((updater: (me: Me | null) => Me | null) => setMeState(updater), []);

  useBackButton(stack.length > 1 ? goBack : null);

  const value = useMemo<AppState>(
    () => ({ me, refreshMe, setMe, navigate, goBack, launchRoute, groupToken }),
    [me, refreshMe, setMe, navigate, goBack, launchRoute, groupToken],
  );

  if (!isTelegram()) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-8 text-center">
        <MessageCircle className="h-10 w-10 text-tg-button" />
        <h1 className="text-lg font-semibold">Open in Telegram</h1>
        <p className="text-sm text-tg-hint">This Mini App must be opened from the escrow bot inside Telegram.</p>
      </div>
    );
  }
  if (booting) return <FullScreenLoader />;
  if (bootError) {
    return (
      <ErrorState
        message={bootError.status === 401 ? "Your session has expired. Close and reopen the Mini App from the bot." : bootError.message}
        onRetry={bootError.status === 401 ? undefined : () => void refreshMe()}
      />
    );
  }

  const route = stack[stack.length - 1] ?? { name: "deals" };
  return (
    <AppContext.Provider value={value}>
      <main className="mx-auto max-w-xl pb-10">
        {route.name === "deals" && <DealsPage />}
        {route.name === "bank" && <BankSetupPage />}
        {route.name === "deal" && <DealDetailPage key={route.id} dealId={route.id} />}
        {route.name === "new-deal" && <NewDealPage />}
        {route.name === "post-service" && <PostServicePage />}
        {/* Admin screens: shown only to admins; the server enforces every permission anyway. */}
        {me?.admin && route.name === "admin" && <AdminHomePage />}
        {me?.admin && route.name === "admin-deals" && <AdminDealsPage key={route.view} initialView={route.view} />}
        {me?.admin && route.name === "admin-users" && <AdminUsersPage />}
        {me?.admin && route.name === "admin-settings" && <AdminSettingsPage />}
        {me?.admin?.isOwner && route.name === "admin-team" && <AdminTeamPage />}
        {me?.admin?.isOwner && route.name === "admin-audit" && <AdminAuditPage />}
        {!me?.admin && route.name.startsWith("admin") && <DealsPage />}
      </main>
    </AppContext.Provider>
  );
}
