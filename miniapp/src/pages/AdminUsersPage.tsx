import { Search } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, type AdminUserRow } from "../lib/api";
import { confirmDialog, haptic } from "../lib/telegram";
import { useToast } from "../components/Toast";
import { ErrorState, Skeleton, Spinner } from "../components/ui";

export function AdminUsersPage() {
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [users, setUsers] = useState<AdminUserRow[] | null>(null);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.admin.users(submitted, page);
      setUsers(result.users);
      setPages(result.pagination.pages);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load users.");
    }
  }, [submitted, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleBan = async (u: AdminUserRow) => {
    const name = u.username ? `@${u.username}` : u.firstName;
    if (!(await confirmDialog(u.isBanned ? `Unban ${name}?` : `Ban ${name}? They will not be able to create, accept or act on deals.`))) return;
    setBusy(u.tgId);
    try {
      await api.admin.setBanned(u.tgId, !u.isBanned);
      haptic.success();
      toast(u.isBanned ? "User unbanned" : "User banned");
      await load();
    } catch (err) {
      haptic.error();
      toast(err instanceof ApiError ? err.message : "Failed");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3 px-3 pt-4">
      <h1 className="px-1 text-xl font-bold">Users</h1>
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
          placeholder="@username, name or Telegram ID"
          className="w-full bg-transparent py-2.5 text-sm outline-none placeholder:text-tg-hint"
          enterKeyHint="search"
        />
      </form>

      {error && !users ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : !users ? (
        <Skeleton className="h-40" />
      ) : users.length === 0 ? (
        <p className="py-10 text-center text-sm text-tg-hint">No users found.</p>
      ) : (
        <>
        <div className="overflow-hidden rounded-2xl bg-tg-section-bg">
          {users.map((u) => (
            <div key={u.tgId} className="flex items-center gap-3 border-b border-tg-separator px-4 py-3 last:border-b-0">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-medium">
                  {u.username ? `@${u.username}` : u.firstName}
                  {u.isOwner && <span className="ml-1.5 rounded bg-violet-500/15 px-1.5 text-[10px] font-bold text-violet-500">OWNER</span>}
                  {u.isAdmin && <span className="ml-1.5 rounded bg-violet-500/15 px-1.5 text-[10px] font-bold text-violet-500">ADMIN</span>}
                  {u.isBanned && <span className="ml-1.5 rounded bg-red-500/15 px-1.5 text-[10px] font-bold text-red-500">BANNED</span>}
                </p>
                <p className="truncate text-xs text-tg-hint">
                  ID {u.tgId} · {u.bank ? `${u.bank.bankName} •••• ${u.bank.accountLast4}` : "no payout bank"}
                </p>
              </div>
              {!u.isOwner && (
                <button
                  onClick={() => void toggleBan(u)}
                  disabled={busy === u.tgId}
                  className={`rounded-lg px-3 py-1.5 text-sm font-medium ${u.isBanned ? "bg-tg-secondary-bg text-tg-text" : "bg-red-500/15 text-red-500"}`}
                >
                  {busy === u.tgId ? <Spinner className="h-4 w-4" /> : u.isBanned ? "Unban" : "Ban"}
                </button>
              )}
            </div>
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
