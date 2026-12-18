import { Building2, Check, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Bank } from "../lib/api";
import { haptic } from "../lib/telegram";

interface Props {
  banks: Bank[];
  selectedCode: string | null;
  onSelect: (bank: Bank) => void;
  onClose: () => void;
}

/** Full-screen searchable bank selector (popular banks first). */
export function BankPicker({ banks, selectedCode, onSelect, onClose }: Props) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = window.setTimeout(() => inputRef.current?.focus(), 150);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.clearTimeout(t);
      document.body.style.overflow = prev;
    };
  }, []);

  const { popular, others } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (b: Bank) => !q || b.name.toLowerCase().includes(q) || b.shortName.toLowerCase().includes(q) || b.code === q;
    const filtered = banks.filter(match);
    return { popular: q ? [] : filtered.filter((b) => b.popular), others: q ? filtered : filtered.filter((b) => !b.popular) };
  }, [banks, query]);

  const item = (b: Bank) => (
    <button
      key={b.code}
      onClick={() => {
        haptic.select();
        onSelect(b);
      }}
      className="flex w-full items-center gap-3 border-b border-tg-separator px-4 py-3 text-left last:border-b-0 active:bg-tg-hint/10"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-tg-button/10 text-tg-button">
        <Building2 className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px]">{b.shortName}</span>
        {b.shortName !== b.name && <span className="block truncate text-xs text-tg-hint">{b.name}</span>}
      </span>
      {b.code === selectedCode && <Check className="h-5 w-5 text-tg-button" />}
    </button>
  );

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-tg-secondary-bg" role="dialog" aria-modal="true" aria-label="Select bank">
      <div className="flex items-center gap-2 bg-tg-secondary-bg px-3 pt-3 pb-2">
        <div className="flex flex-1 items-center gap-2 rounded-xl bg-tg-section-bg px-3 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-tg-hint" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search banks"
            className="w-full bg-transparent outline-none placeholder:text-tg-hint"
            autoComplete="off"
          />
          {query && (
            <button onClick={() => setQuery("")} aria-label="Clear search">
              <X className="h-4 w-4 text-tg-hint" />
            </button>
          )}
        </div>
        <button onClick={onClose} className="px-2 py-2 text-[15px] font-medium text-tg-link">
          Cancel
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-3 pt-2 pb-8">
        {popular.length > 0 && (
          <div>
            <h3 className="px-4 pb-1.5 text-xs font-medium tracking-wide text-tg-subtitle uppercase">Popular</h3>
            <div className="overflow-hidden rounded-2xl bg-tg-section-bg">{popular.map(item)}</div>
          </div>
        )}
        {others.length > 0 ? (
          <div>
            <h3 className="px-4 pb-1.5 text-xs font-medium tracking-wide text-tg-subtitle uppercase">{query ? "Results" : "All banks"}</h3>
            <div className="overflow-hidden rounded-2xl bg-tg-section-bg">{others.map(item)}</div>
          </div>
        ) : (
          popular.length === 0 && <p className="py-12 text-center text-sm text-tg-hint">No banks match “{query}”.</p>
        )}
      </div>
    </div>
  );
}
