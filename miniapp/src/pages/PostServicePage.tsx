import { MapPin } from "lucide-react";
import { useEffect, useState } from "react";
import { useApp } from "../App";
import { ApiError, api, type AppConfig, type GroupOption } from "../lib/api";
import { haptic, useMainButton } from "../lib/telegram";
import { ErrorState, FullScreenLoader, Section } from "../components/ui";

function toKobo(input: string): bigint | null {
  const cleaned = input.replace(/[₦,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, frac = ""] = cleaned.split(".");
  return BigInt(whole || "0") * 100n + BigInt(frac.padEnd(2, "0"));
}

export function PostServicePage() {
  const { me, navigate, groupToken } = useApp();
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [groups, setGroups] = useState<GroupOption[] | null>(null);
  const [groupId, setGroupId] = useState("");
  const [description, setDescription] = useState("");
  const [location, setLocation] = useState("");
  const [sessionType, setSessionType] = useState<"ST" | "OVN">("ST");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    Promise.all([api.config(), api.groups(groupToken)])
      .then(([c, g]) => {
        setConfig(c);
        setGroups(g.groups);
        setGroupId(g.current?.id ?? (g.groups.length === 1 ? g.groups[0]!.id : ""));
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load."));
  }, [groupToken]);

  const amountKobo = toKobo(amount);
  const ready = Boolean(
    me?.hasVerifiedBank &&
    groupId &&
    description.trim().length >= 3 &&
    location.trim().length >= 2 &&
    amountKobo &&
    config &&
    amountKobo >= BigInt(config.min.kobo) &&
    amountKobo <= BigInt(config.max.kobo) &&
    !config.paused,
  );

  const submit = async () => {
    if (!ready) return;
    haptic.tap();
    setSubmitting(true);
    setError(null);
    try {
      await api.createServiceOffer({ groupId, description: description.trim(), location: location.trim(), sessionType, amount });
      haptic.success();
      navigate({ name: "deals" });
    } catch (err) {
      haptic.error();
      setError(err instanceof ApiError ? err.message : "Could not post the offer.");
    } finally {
      setSubmitting(false);
    }
  };

  useMainButton({ text: "Post Service & Rate", onClick: () => void submit(), visible: true, disabled: !ready, loading: submitting });

  if (error && (!config || !groups)) return <ErrorState message={error} />;
  if (!config || !groups) return <FullScreenLoader />;

  const input = "w-full rounded-xl bg-tg-secondary-bg px-3 py-2.5 text-[15px] outline-none placeholder:text-tg-hint";
  return (
    <div className="space-y-4 px-3 pt-4">
      <header className="px-1">
        <h1 className="text-xl font-bold">Post Service & Rate</h1>
        <p className="text-xs text-tg-hint">Seller / OS listing. The first client to book it wins the slot.</p>
      </header>
      {!me?.hasVerifiedBank && (
        <div className="rounded-2xl bg-amber-500/15 px-4 py-3 text-sm text-amber-600">Set up a verified payout bank before posting an offer.</div>
      )}
      {config.paused && <div className="rounded-2xl bg-amber-500/15 px-4 py-3 text-sm text-amber-600">⏸ Escrow is paused.</div>}
      {groups.length === 0 ? (
        <p className="text-sm text-tg-hint">Open this screen from the target Telegram group.</p>
      ) : (
        <Section>
          <div className="space-y-4 px-4 py-4">
            {groups.length > 1 && (
              <label className="block space-y-1">
                <span className="text-xs text-tg-hint">Group Chat ID</span>
                <select value={groupId} onChange={(e) => setGroupId(e.target.value)} className={input}>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                </select>
              </label>
            )}
            {groups.length === 1 && <p className="text-xs text-tg-hint">Group: <b className="text-tg-text">{groups[0]!.title}</b></p>}
            <label className="block space-y-1"><span className="text-xs text-tg-hint">Service / Description</span>
              <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={1500} className={`${input} resize-none`} placeholder="Describe your service" />
            </label>
            <label className="block space-y-1"><span className="flex items-center gap-1 text-xs text-tg-hint"><MapPin className="h-3 w-3" /> Location</span>
              <input value={location} onChange={(e) => setLocation(e.target.value)} maxLength={255} className={input} placeholder="Area or venue" />
            </label>
            <div className="space-y-1"><span className="text-xs text-tg-hint">Session Type</span><div className="flex gap-1 rounded-xl bg-tg-secondary-bg p-1">
              {(["ST", "OVN"] as const).map((type) => <button key={type} onClick={() => setSessionType(type)} className={`flex-1 rounded-lg py-2 text-sm font-medium ${sessionType === type ? "bg-tg-button text-tg-button-text" : "text-tg-hint"}`}>{type === "ST" ? "ST — Short Time" : "OVN — Overnight"}</button>)}
            </div></div>
            <label className="block space-y-1"><span className="text-xs text-tg-hint">Price (₦)</span>
              <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className={input} placeholder="15000" />
            </label>
          </div>
        </Section>
      )}
      {error && <p className="px-2 text-sm text-tg-destructive">{error}</p>}
    </div>
  );
}
