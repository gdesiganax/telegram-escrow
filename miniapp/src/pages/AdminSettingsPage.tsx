import { useEffect, useState } from "react";
import { useApp } from "../App";
import { ApiError, api, type AdminSettings } from "../lib/api";
import { confirmDialog, haptic } from "../lib/telegram";
import { useToast } from "../components/Toast";
import { ErrorState, FullScreenLoader, Section, Spinner } from "../components/ui";

const plain = (naira: string) => naira.replace(/[₦,]/g, "").replace(/\.00$/, "");

export function AdminSettingsPage() {
  const { me } = useApp();
  const toast = useToast();
  const canSettings = me?.admin?.isOwner || me?.admin?.permissions.includes("settings");
  const canBroadcast = me?.admin?.isOwner || me?.admin?.permissions.includes("broadcast");
  const [settings, setSettings] = useState<AdminSettings | null>(null);
  const [fee, setFee] = useState("");
  const [min, setMin] = useState("");
  const [max, setMax] = useState("");
  const [lockHours, setLockHours] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.admin
      .overview()
      .then((o) => {
        setSettings(o.settings);
        setFee(o.settings.feePercent);
        setMin(plain(o.settings.min.naira));
        setMax(plain(o.settings.max.naira));
        setLockHours(String(o.settings.buyerLockHours));
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load settings."));
  }, []);

  const save = async (input: Parameters<typeof api.admin.saveSettings>[0], done: string) => {
    setSaving(true);
    try {
      const s = await api.admin.saveSettings(input);
      setSettings(s);
      haptic.success();
      toast(done);
    } catch (err) {
      haptic.error();
      toast(err instanceof ApiError ? err.message : "Could not save");
    } finally {
      setSaving(false);
    }
  };

  const send = async () => {
    if (!message.trim()) return;
    if (!(await confirmDialog("Send this announcement to every group the bot is in?"))) return;
    setSending(true);
    try {
      const r = await api.admin.broadcast(message.trim());
      haptic.success();
      toast(`Sent to ${r.ok} group(s)${r.failed ? `, ${r.failed} failed` : ""}`);
      setMessage("");
    } catch (err) {
      haptic.error();
      toast(err instanceof ApiError ? err.message : "Broadcast failed");
    } finally {
      setSending(false);
    }
  };

  if (error) return <ErrorState message={error} />;
  if (!settings) return <FullScreenLoader />;

  const input = "w-full rounded-xl bg-tg-secondary-bg px-3 py-2.5 text-sm outline-none";

  return (
    <div className="space-y-5 px-3 pt-4">
      <h1 className="px-1 text-xl font-bold">Settings</h1>

      {canSettings && (
        <>
          <Section title="Escrow status">
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div>
                <p className="text-[15px] font-medium">{settings.paused ? "⏸ Paused" : "▶️ Accepting new deals"}</p>
                <p className="text-xs text-tg-hint">Pausing blocks new deals. Existing deals can still be released or disputed.</p>
              </div>
              <button
                disabled={saving}
                onClick={() => void save({ paused: !settings.paused }, settings.paused ? "Escrow resumed" : "Escrow paused")}
                className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-semibold ${settings.paused ? "bg-tg-button text-tg-button-text" : "bg-amber-500/15 text-amber-600"}`}
              >
                {settings.paused ? "Resume" : "Pause"}
              </button>
            </div>
          </Section>

          <Section title="New member tips">
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div>
                <p className="text-[15px] font-medium">{settings.memberWelcome ? "👋 On" : "🔕 Off"}</p>
                <p className="text-xs text-tg-hint">Greet people who join a group: set payout bank, post services with a price, always use escrow.</p>
              </div>
              <button
                disabled={saving}
                onClick={() => void save({ memberWelcome: !settings.memberWelcome }, settings.memberWelcome ? "Member tips off" : "Member tips on")}
                className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-semibold ${settings.memberWelcome ? "bg-tg-secondary-bg text-tg-text" : "bg-tg-button text-tg-button-text"}`}
              >
                {settings.memberWelcome ? "Turn off" : "Turn on"}
              </button>
            </div>
          </Section>

          <Section title="Buyer protection window">
            <div className="space-y-3 px-4 py-3">
              <label className="block space-y-1">
                <span className="text-xs text-tg-hint">Hours after paying before a buyer can report a problem (cancel). 0 = no wait.</span>
                <input value={lockHours} onChange={(e) => setLockHours(e.target.value.replace(/\D/g, "").slice(0, 3))} inputMode="numeric" className={input} />
              </label>
              <button
                disabled={saving || lockHours === ""}
                onClick={() => void save({ buyerLockHours: Number(lockHours) }, "Saved")}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-tg-button py-2.5 text-sm font-semibold text-tg-button-text disabled:opacity-60"
              >
                {saving && <Spinner className="h-4 w-4" />} Save
              </button>
              <p className="text-xs text-tg-hint">Stops buyers cancelling an order that's already in progress. Sellers and admins are never locked.</p>
            </div>
          </Section>

          <Section title="Fees & limits">
            <div className="space-y-3 px-4 py-3">
              <label className="block space-y-1">
                <span className="text-xs text-tg-hint">Escrow fee (%) — applies to new deals</span>
                <input value={fee} onChange={(e) => setFee(e.target.value)} inputMode="decimal" className={input} />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block space-y-1">
                  <span className="text-xs text-tg-hint">Minimum deal (₦)</span>
                  <input value={min} onChange={(e) => setMin(e.target.value)} inputMode="decimal" className={input} />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs text-tg-hint">Maximum deal (₦)</span>
                  <input value={max} onChange={(e) => setMax(e.target.value)} inputMode="decimal" className={input} />
                </label>
              </div>
              <button
                disabled={saving}
                onClick={() => void save({ feePercent: fee.trim(), minNaira: min.trim(), maxNaira: max.trim() }, "Settings saved")}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-tg-button py-2.5 text-sm font-semibold text-tg-button-text disabled:opacity-60"
              >
                {saving && <Spinner className="h-4 w-4" />} Save
              </button>
              <p className="text-xs text-tg-hint">Remember Paystack charges you about 1.5% + ₦100 per payment (capped at ₦2,000), so keep the fee above that.</p>
            </div>
          </Section>
        </>
      )}

      {canBroadcast && (
        <Section title="Broadcast to all groups">
          <div className="space-y-3 px-4 py-3">
            <textarea value={message} onChange={(e) => setMessage(e.target.value.slice(0, 3500))} rows={4} placeholder="Announcement text" className={`${input} resize-none`} />
            <button
              disabled={sending || !message.trim()}
              onClick={() => void send()}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-tg-button py-2.5 text-sm font-semibold text-tg-button-text disabled:opacity-60"
            >
              {sending && <Spinner className="h-4 w-4" />} Send announcement
            </button>
          </div>
        </Section>
      )}
    </div>
  );
}
