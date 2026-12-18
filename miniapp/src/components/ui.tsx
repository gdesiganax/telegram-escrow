import { AlertTriangle, Loader2 } from "lucide-react";
import type { ReactNode } from "react";
import type { DealStatus, Role } from "../lib/api";
import { STATUS_META } from "../lib/format";

export function StatusPill({ status }: { status: DealStatus }) {
  const meta = STATUS_META[status];
  return <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${meta.className}`}>{meta.label}</span>;
}

export function RoleBadge({ role }: { role: Role }) {
  const cls =
    role === "BUYER" ? "bg-tg-button/15 text-tg-button" : role === "SELLER" ? "bg-orange-500/15 text-orange-500" : "bg-zinc-500/15 text-zinc-500";
  return <span className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold tracking-wide ${cls}`}>{role}</span>;
}

export function Section({ title, children, className = "" }: { title?: string; children: ReactNode; className?: string }) {
  return (
    <section className={className}>
      {title && <h2 className="px-4 pb-1.5 text-xs font-medium tracking-wide text-tg-subtitle uppercase">{title}</h2>}
      <div className="overflow-hidden rounded-2xl bg-tg-section-bg">{children}</div>
    </section>
  );
}

export function Row({ label, value, strong = false }: { label: string; value: ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-tg-separator px-4 py-3 last:border-b-0">
      <span className="shrink-0 text-sm text-tg-hint">{label}</span>
      <span className={`text-right text-sm break-words ${strong ? "font-semibold" : ""}`}>{value}</span>
    </div>
  );
}

export function Spinner({ className = "" }: { className?: string }) {
  return <Loader2 className={`animate-spin ${className}`} aria-label="Loading" />;
}

export function FullScreenLoader({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-tg-hint">
      <Spinner className="h-7 w-7" />
      <span className="text-sm">{label}</span>
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 px-8 text-center">
      <AlertTriangle className="h-9 w-9 text-tg-destructive" />
      <p className="text-sm text-tg-hint">{message}</p>
      {onRetry && (
        <button onClick={onRetry} className="rounded-xl bg-tg-button px-5 py-2 text-sm font-semibold text-tg-button-text active:opacity-80">
          Try again
        </button>
      )}
    </div>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`animate-pulse rounded-xl bg-tg-hint/15 ${className}`} />;
}
