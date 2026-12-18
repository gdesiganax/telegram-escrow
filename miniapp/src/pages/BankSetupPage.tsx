import { BadgeCheck, Building2, ChevronDown, CircleAlert, Landmark, Lock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useApp } from "../App";
import { ApiError, api, type Bank } from "../lib/api";
import { last4 } from "../lib/format";
import { WebApp, alert, haptic, isTelegram, useMainButton } from "../lib/telegram";
import { BankPicker } from "../components/BankPicker";
import { ErrorState, Spinner } from "../components/ui";

type Resolution =
  | { state: "idle" }
  | { state: "resolving" }
  | { state: "resolved"; accountName: string }
  | { state: "error"; message: string };

export function BankSetupPage() {
  const { me, setMe, goBack, launchRoute } = useApp();
  const [banks, setBanks] = useState<Bank[] | null>(null);
  const [banksError, setBanksError] = useState<string | null>(null);
  const [bank, setBank] = useState<Bank | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [accountNumber, setAccountNumber] = useState("");
  const [resolution, setResolution] = useState<Resolution>({ state: "idle" });
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const loadBanks = async () => {
    setBanksError(null);
    try {
      setBanks(await api.banks());
    } catch (err) {
      setBanksError(err instanceof ApiError ? err.message : "Could not load banks.");
    }
  };
  useEffect(() => {
    void loadBanks();
  }, []);

  // Auto-resolve as soon as a bank is chosen and 10 digits are entered.
  useEffect(() => {
    if (!bank || accountNumber.length !== 10) {
      setResolution({ state: "idle" });
      return;
    }
    const controller = new AbortController();
    setResolution({ state: "resolving" });
    const t = window.setTimeout(async () => {
      try {
        const r = await api.resolveBank(bank.code, accountNumber, controller.signal);
        setResolution({ state: "resolved", accountName: r.accountName });
        haptic.success();
        inputRef.current?.blur();
      } catch (err) {
        if (controller.signal.aborted) return;
        setResolution({ state: "error", message: err instanceof ApiError ? err.message : "Could not verify this account." });
        haptic.error();
      }
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(t);
    };
  }, [bank, accountNumber]);

  const canSave = resolution.state === "resolved" && bank !== null && !saving;

  const save = async () => {
    if (resolution.state !== "resolved" || !bank) return;
    setSaving(true);
    haptic.tap();
    try {
      const profile = await api.saveBank({ bankCode: bank.code, bankName: bank.name, accountNumber, accountName: resolution.accountName });
      haptic.success();
      setMe((prev) => (prev ? { ...prev, ...profile } : prev));
      if (launchRoute === "bank") {
        // Opened from /setbank: confirm and hand the user back to the chat.
        await alert(`Payout bank saved ✅\n${profile.bank?.accountName ?? ""}`);
        if (isTelegram()) WebApp.close();
        else goBack();
      } else {
        goBack();
      }
    } catch (err) {
      haptic.error();
      await alert(err instanceof ApiError ? err.message : "Could not save your bank. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  useMainButton({ text: "Save Payout Bank", onClick: () => void save(), visible: resolution.state === "resolved", disabled: !canSave, loading: saving });

  if (banksError && !banks) return <ErrorState message={banksError} onRetry={() => void loadBanks()} />;

  return (
    <div className="space-y-5 px-3 pt-4">
      <header className="flex items-center gap-3 px-1">
        <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-tg-button/15 text-tg-button">
          <Landmark className="h-6 w-6" />
        </span>
        <div>
          <h1 className="text-xl leading-tight font-bold">Payout Bank</h1>
          <p className="text-xs text-tg-hint">Where escrow payouts to you are sent</p>
        </div>
      </header>

      {me?.bank && (
        <div className="flex items-center gap-3 rounded-2xl bg-tg-section-bg px-4 py-3">
          <BadgeCheck className="h-5 w-5 shrink-0 text-emerald-500" />
          <div className="min-w-0 text-sm">
            <p className="text-tg-hint">Current account</p>
            <p className="truncate font-medium">
              {me.bank.bankShortName} •••• {last4(me.bank.accountNumber)} — {me.bank.accountName}
            </p>
          </div>
        </div>
      )}

      <div className="space-y-3">
        <label className="block">
          <span className="px-1 text-xs font-medium tracking-wide text-tg-subtitle uppercase">Bank</span>
          <button
            onClick={() => {
              haptic.tap();
              setPickerOpen(true);
            }}
            disabled={!banks}
            className="mt-1.5 flex w-full items-center gap-3 rounded-2xl bg-tg-section-bg px-4 py-3.5 text-left active:opacity-80 disabled:opacity-60"
          >
            <Building2 className="h-5 w-5 shrink-0 text-tg-hint" />
            <span className={`flex-1 truncate text-[15px] ${bank ? "" : "text-tg-hint"}`}>
              {bank ? bank.shortName : banks ? "Select your bank" : "Loading banks…"}
            </span>
            {banks ? <ChevronDown className="h-5 w-5 text-tg-hint" /> : <Spinner className="h-4 w-4 text-tg-hint" />}
          </button>
        </label>

        <label className="block">
          <span className="px-1 text-xs font-medium tracking-wide text-tg-subtitle uppercase">Account number (NUBAN)</span>
          <div className="mt-1.5 flex items-center gap-3 rounded-2xl bg-tg-section-bg px-4 py-3">
            <input
              ref={inputRef}
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, "").slice(0, 10))}
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              placeholder="0123456789"
              aria-label="10-digit account number"
              className="w-full bg-transparent font-mono text-lg tracking-widest outline-none placeholder:text-tg-hint/60"
            />
            <span className={`text-xs tabular-nums ${accountNumber.length === 10 ? "text-emerald-500" : "text-tg-hint"}`}>{accountNumber.length}/10</span>
          </div>
        </label>
      </div>

      {resolution.state === "resolving" && (
        <div className="flex items-center gap-3 rounded-2xl bg-tg-section-bg px-4 py-4 text-sm text-tg-hint">
          <Spinner className="h-5 w-5" /> Verifying account with {bank?.shortName}…
        </div>
      )}
      {resolution.state === "resolved" && (
        <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-4">
          <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-emerald-600 uppercase">
            <BadgeCheck className="h-4 w-4" /> Account verified
          </div>
          <p className="mt-1.5 text-lg font-bold">{resolution.accountName}</p>
          <p className="text-sm text-tg-hint">
            {bank?.name} · {accountNumber}
          </p>
        </div>
      )}
      {resolution.state === "error" && (
        <div className="flex items-start gap-2 rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-500">
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          {resolution.message}
        </div>
      )}

      <p className="flex items-start gap-2 px-1 text-xs text-tg-hint">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        The account name is verified with your bank via Paystack. Payouts only go to an account in the verified name.
      </p>

      {/* Fallback for browsers outside Telegram, where the native MainButton is not available. */}
      {!isTelegram() && resolution.state === "resolved" && (
        <button
          onClick={() => void save()}
          disabled={!canSave}
          className="w-full rounded-2xl bg-tg-button py-3.5 font-semibold text-tg-button-text disabled:opacity-60"
        >
          {saving ? "Saving…" : "Save Payout Bank"}
        </button>
      )}

      {pickerOpen && banks && (
        <BankPicker
          banks={banks}
          selectedCode={bank?.code ?? null}
          onClose={() => setPickerOpen(false)}
          onSelect={(b) => {
            setBank(b);
            setPickerOpen(false);
            if (accountNumber.length < 10) window.setTimeout(() => inputRef.current?.focus(), 100);
          }}
        />
      )}
    </div>
  );
}
