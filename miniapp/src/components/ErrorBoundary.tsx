import { Component, type ErrorInfo, type ReactNode } from "react";

/** Shows a readable message instead of a blank screen if rendering throws. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[miniapp] render error", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-tg-secondary-bg p-6 text-center text-tg-text">
        <p className="text-lg font-semibold">Something went wrong</p>
        <p className="text-sm text-tg-hint">{this.state.error.message}</p>
        <button className="rounded-xl bg-tg-button px-5 py-2.5 font-medium text-tg-button-text" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
