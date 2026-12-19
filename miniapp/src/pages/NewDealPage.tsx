import { AlertTriangle, BadgeCheck, Users } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useApp } from "../App";
import { ApiError, api, type AppConfig, type GroupOption, type SellerLookup } from "../lib/api";
import { haptic, useMainButton } from "../lib/telegram";
import { ErrorState, FullScreenLoader, Section, Spinner } from "../components/ui";

type FeePayer = "BUYER" | "SELLER" | "SPLIT";
const FEE_OPTIONS: { id: FeePayer; label: string }[] = [
  { id: "BUYER", label: "I pay" },
  { id: "SELLER", label: "Seller pays" },
  { id: "SPLIT", label: "Split 50/50" },
];

/** "25,000.50" → kobo, or null. Mirrors the server's nairaToKobo. */
function toKobo(input: string): bigint | null {
  const cleaned = input.replace(/[₦,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, frac = ""] = cleaned.split(".");
  return BigInt(whole!) * 100n + BigInt(frac.padEnd(2, "0"));
}

function naira(kobo: bigint): string {
  const whole = (kobo / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (kobo % 100n).toString().padStart(2, "0");
  return `₦${whole}${frac === "00" ? "" : `.${frac}`}`;
}

export function NewDealPage() {
  const { navigate, goBack, groupToken } = useApp();
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [groups, setGroups] = useState<GroupOption[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [groupId, setGroupId] = useState("");
  const [seller, setSeller] = useState("");
  const [sellerInfo, setSellerInfo] = useState<SellerLookup | null>(null);
  const [sellerError, setSellerError] = useState<string | null>(null);
  const [checkingSeller, setCheckingSeller] = useState(false);
  const [amount, setAmount] = useState("");
  const [terms, setTerms] = useState("");
  const [feePayer, setFeePayer] = useState<FeePayer>("BUYER");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api.config(), api.groups(groupToken)])
      .then(([c, g]) => {
        setConfig(c);
        setGroups(g.groups);
        setGroupId(g.current?.id ?? (g.groups.length === 1 ? g.groups[0]!.id : ""));
      })
      .catch((err) => setLoadError(err instanceof ApiError ? err.message : "Could not load."));
  }, [groupToken]);

  // Look the seller up as they type (debounced).
  useEffect(() => {
    const name = seller.trim().replace(/^@/, "");
    setSellerInfo(null);
    setSellerError(null);
    if (name.length < 2) return;
    const ctrl = new AbortController();
    const t = window.setTimeout(async () => {
      setCheckingSeller(true);
      try {
        setSellerInfo(await api.lookupUser(name, ctrl.signal));
      } catch (err) {
        if (!ctrl.signal.aborted) setSellerError(err instanceof ApiError ? err.message : "Could not check this user.");
      } finally {
        if (!ctrl.signal.aborted) setCheckingSeller(false);
      }
    }, 400);
    return () => {
      ctrl.abort();
      window.clearTimeout(t);
    };
  }, [seller]);

  const amountKobo = toKobo(amount);
  const summary = useMemo(() => {
    if (!config || !amountKobo) return null;
    const fee = (amountKobo * BigInt(config.feeBps) + 5000n) / 10000n;
    const buyerShare = feePayer === "BUYER" ? fee : feePayer === "SELLER" ? 0n : (fee + 1n) / 2n;
    return { fee, youPay: amountKobo + buyerShare, sellerGets: amountKobo - (fee - buyerShare) };
  }, [config, amountKobo, feePayer]);

  const amountProblem = (() => {
    if (!config || !amount.trim()) return null;
    if (!amountKobo) return "Enter a valid amount";
    if (amountKobo < BigInt(config.min.kobo)) return `Minimum is ${config.min.naira}`;
    if (amountKobo > BigInt(config.max.kobo)) return `Maximum is ${config.max.naira}`;
    return null;
  })();

  const ready = Boolean(groupId && sellerInfo && !sellerInfo.isBanned && amountKobo && !amountProblem && terms.trim().length >= 3 && !config?.paused);

  const submit = async () => {
    if (!ready) return;
    haptic.tap();
    setSubmitting(true);
    setSubmitError(null);
    try {
      const deal = await api.createDeal({ groupId, seller: sellerInfo!.tgId, amount, terms: terms.trim(), feePayer });
      haptic.success();
      goBack();
      navigate({ name: "deal", id: deal.id });
    } catch (err) {
      haptic.error();
      setSubmitError(err instanceof ApiError ? err.message : "Could not create the deal.");
    } finally {
      setSubmitting(false);
    }
  };

  useMainButton({ text: "Create Deal", onClick: () => void submit(), visible: Boolean(config && groups?.length), disabled: !ready, loading: submitting });

  if (loadError) return <ErrorState message={loadError} />;
  if (!config || !groups) return <FullScreenLoader />;

  if (groups.length === 0) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-8 text-center">
        <Users className="h-10 w-10 text-tg-hint" />
        <p className="text-[15px] font-semibold">Open this from your group</p>
        <p className="text-sm text-tg-hint">Deals are posted in a Telegram group. Add the bot to your group, then tap 🛡 Client (Carry OS) there.</p>
      </div>
    );
  }

  const input = "w-full rounded-xl bg-tg-secondary-bg px-3 py-2.5 text-[15px] outline-none placeholder:text-tg-hint";

  return (
    <div className="space-y-4 px-3 pt-4">
      <header className="px-1">
        <p className="mb-2 rounded-xl bg-tg-button/10 px-3 py-2 text-xs font-medium text-tg-link">
          🙋 This page is for the person <b>requesting</b> the service (the one paying).
        </p>
        <h1 className="text-xl font-bold">New escrow deal</h1>
        <p className="text-xs text-tg-hint">Your money is held safely until you release it. If they don't deliver, you get it back.</p>
      </header>

      {config.paused && <div className="rounded-2xl bg-amber-500/15 px-4 py-3 text-sm text-amber-600">⏸ New deals are paused right now. Please try again later.</div>}

      <Section>
        <div className="space-y-4 px-4 py-4">
          {groups.length > 1 || !groupId ? (
            <label className="block space-y-1">
              <span className="text-xs text-tg-hint">Group</span>
              <select value={groupId} onChange={(e) => setGroupId(e.target.value)} className={input}>
                <option value="">Choose a group…</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.title}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-xs text-tg-hint">
              Group: <b className="text-tg-text">{groups.find((g) => g.id === groupId)?.title}</b>
            </p>
          )}

          <label className="block space-y-1">
            <span className="text-xs text-tg-hint">Pay to (seller / OS) handle</span>
            <input value={seller} onChange={(e) => setSeller(e.target.value)} placeholder="@username" autoCapitalize="none" autoCorrect="off" className={input} />
            {checkingSeller && (
              <span className="flex items-center gap-1.5 text-xs text-tg-hint">
                <Spinner className="h-3 w-3" /> Checking…
              </span>
            )}
            {sellerInfo && (
              <span className={`flex items-center gap-1.5 text-xs ${sellerInfo.isBanned ? "text-red-500" : "text-emerald-600"}`}>
                <BadgeCheck className="h-3.5 w-3.5" />
                {sellerInfo.isBanned ? "This user can't take part in escrow deals." : `${sellerInfo.firstName}${sellerInfo.username ? ` (@${sellerInfo.username})` : ""}`}
              </span>
            )}
            {sellerInfo && !sellerInfo.hasBank && !sellerInfo.isBanned && (
              <span className="flex items-center gap-1.5 text-xs text-amber-600">
                <AlertTriangle className="h-3.5 w-3.5" /> They'll be asked to add a payout bank before accepting.
              </span>
            )}
            {sellerError && <span className="block text-xs text-tg-destructive">{sellerError}</span>}
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-tg-hint">Amount (₦)</span>
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="e.g. 15000" className={input} />
            {amountProblem && <span className="block text-xs text-tg-destructive">{amountProblem}</span>}
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-tg-hint">What is it for?</span>
            <textarea value={terms} onChange={(e) => setTerms(e.target.value.slice(0, 1500))} rows={3} placeholder="e.g. OS transport fee for Saturday's booking" className={`${input} resize-none`} />
          </label>

          <div className="space-y-1">
            <span className="text-xs text-tg-hint">Escrow fee ({config.feePercent}%)</span>
            <div className="flex gap-1 rounded-xl bg-tg-secondary-bg p-1">
              {FEE_OPTIONS.map((o) => (
                <button
                  key={o.id}
                  onClick={() => {
                    haptic.select();
                    setFeePayer(o.id);
                  }}
                  className={`flex-1 rounded-lg py-1.5 text-sm font-medium ${feePayer === o.id ? "bg-tg-button text-tg-button-text" : "text-tg-hint"}`}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </Section>

      {summary && !amountProblem && (
        <Section title="Summary">
          <div className="space-y-1.5 px-4 py-3 text-sm">
            <div className="flex justify-between">
              <span className="text-tg-hint">Escrow fee</span>
              <span>{naira(summary.fee)}</span>
            </div>
            <div className="flex justify-between font-semibold">
              <span>You pay</span>
              <span>{naira(summary.youPay)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-tg-hint">Seller receives on release</span>
              <span>{naira(summary.sellerGets)}</span>
            </div>
          </div>
        </Section>
      )}

      {submitError && <p className="px-2 text-sm text-tg-destructive">{submitError}</p>}
      <p className="px-2 pb-4 text-center text-xs text-tg-hint">
        The seller gets a notification to accept. You pay after they accept.
        {config && config.buyerLockHours > 0 && ` Once you've paid, you can report a problem after ${config.buyerLockHours} hours.`}
      </p>
    </div>
  );
}
