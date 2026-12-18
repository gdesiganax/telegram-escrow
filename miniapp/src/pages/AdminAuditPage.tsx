import { useEffect, useState } from "react";
import { ApiError, api, type AuditEntry } from "../lib/api";
import { formatDateTime } from "../lib/format";
import { ErrorState, FullScreenLoader } from "../components/ui";

function summary(meta: unknown): string {
  if (!meta || typeof meta !== "object") return "";
  return Object.entries(meta as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join(" · ")
    .slice(0, 200);
}

export function AdminAuditPage() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.admin
      .audit()
      .then(setEntries)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load the log."));
  }, []);

  if (error) return <ErrorState message={error} />;
  if (!entries) return <FullScreenLoader />;

  return (
    <div className="space-y-3 px-3 pt-4">
      <header className="px-1">
        <h1 className="text-xl font-bold">Admin activity</h1>
        <p className="text-xs text-tg-hint">Every admin action, newest first.</p>
      </header>
      <div className="overflow-hidden rounded-2xl bg-tg-section-bg">
        {entries.length === 0 && <p className="px-4 py-4 text-sm text-tg-hint">No admin activity yet.</p>}
        {entries.map((e) => (
          <div key={e.id} className="border-b border-tg-separator px-4 py-3 last:border-b-0">
            <p className="text-sm">
              <b>{e.actor}</b> · {e.action.replace(/_/g, " ").toLowerCase()}
              {e.target && <span className="font-mono text-xs"> · {e.target}</span>}
            </p>
            <p className="text-xs text-tg-hint">{formatDateTime(e.createdAt)}</p>
            {summary(e.metadata) && <p className="mt-0.5 text-xs break-words text-tg-subtitle">{summary(e.metadata)}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}
