import WebApp from "@twa-dev/sdk";
import { useEffect, useRef } from "react";

export { WebApp };

/** True when running inside a Telegram client (initData present). */
export const isTelegram = (): boolean => Boolean(WebApp.initData);

export function initTelegram(): void {
  WebApp.ready();
  WebApp.expand();
  if (WebApp.isVersionAtLeast("6.1")) {
    WebApp.setHeaderColor("secondary_bg_color");
    WebApp.setBackgroundColor("secondary_bg_color");
  }
  if (WebApp.isVersionAtLeast("7.7")) WebApp.disableVerticalSwipes();
}

/**
 * Deep-link parameter: `start_param` when opened via t.me/<bot>?startapp=…,
 * or the `startapp` query parameter when opened from a web_app button URL.
 */
export function getStartParam(): string | null {
  const fromInit = WebApp.initDataUnsafe?.start_param;
  if (fromInit) return fromInit;
  const q = new URLSearchParams(window.location.search);
  return q.get("startapp") ?? q.get("tgWebAppStartParam");
}

export const haptic = {
  success: () => WebApp.HapticFeedback?.notificationOccurred("success"),
  error: () => WebApp.HapticFeedback?.notificationOccurred("error"),
  warning: () => WebApp.HapticFeedback?.notificationOccurred("warning"),
  tap: () => WebApp.HapticFeedback?.impactOccurred("light"),
  select: () => WebApp.HapticFeedback?.selectionChanged(),
};

/** showAlert inside Telegram, window.alert in a plain browser. */
export function alert(message: string): Promise<void> {
  return new Promise((resolve) => {
    if (isTelegram()) WebApp.showAlert(message, () => resolve());
    else {
      window.alert(message);
      resolve();
    }
  });
}

/** Drives Telegram's native MainButton from React state. */
export function useMainButton(opts: { text: string; onClick: () => void; visible: boolean; disabled?: boolean; loading?: boolean }): void {
  const { text, visible, disabled = false, loading = false } = opts;
  const cb = useRef(opts.onClick);
  cb.current = opts.onClick;

  useEffect(() => {
    const handler = () => {
      if (!WebApp.MainButton.isActive || WebApp.MainButton.isProgressVisible) return;
      cb.current();
    };
    WebApp.MainButton.onClick(handler);
    return () => {
      WebApp.MainButton.offClick(handler);
      WebApp.MainButton.hideProgress();
      WebApp.MainButton.hide();
    };
  }, []);

  useEffect(() => {
    const mb = WebApp.MainButton;
    const tp = WebApp.themeParams;
    mb.setParams({
      text,
      is_visible: visible,
      is_active: !disabled && !loading,
      color: disabled ? (tp.hint_color ?? "#8e8e93") : (tp.button_color ?? "#2481cc"),
      text_color: tp.button_text_color ?? "#ffffff",
    });
    if (loading) mb.showProgress(false);
    else mb.hideProgress();
  }, [text, visible, disabled, loading]);
}

/** Shows Telegram's BackButton while `onBack` is set. */
export function useBackButton(onBack: (() => void) | null): void {
  const cb = useRef(onBack);
  cb.current = onBack;
  const enabled = onBack !== null;
  useEffect(() => {
    if (!enabled) {
      WebApp.BackButton.hide();
      return;
    }
    const handler = () => cb.current?.();
    WebApp.BackButton.onClick(handler);
    WebApp.BackButton.show();
    return () => {
      WebApp.BackButton.offClick(handler);
      WebApp.BackButton.hide();
    };
  }, [enabled]);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  }
}
