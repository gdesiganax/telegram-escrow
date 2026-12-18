/** Money and text helpers. All money is handled as BigInt kobo (1 NGN = 100 kobo). */

export function nairaToKobo(input: string): bigint | null {
  const cleaned = input.replace(/[₦,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, frac = ""] = cleaned.split(".");
  return BigInt(whole!) * 100n + BigInt(frac.padEnd(2, "0"));
}

export function formatNaira(kobo: bigint | number): string {
  const k = BigInt(kobo);
  const neg = k < 0n;
  const abs = neg ? -k : k;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (abs % 100n).toString().padStart(2, "0");
  return `${neg ? "-" : ""}₦${whole}.${frac}`;
}

/** Percent string like "2.5" → basis points (250). Returns null if invalid. */
export function percentToBps(input: string): number | null {
  if (!/^\d+(\.\d{1,2})?$/.test(input.trim())) return null;
  const bps = Math.round(parseFloat(input) * 100);
  return bps >= 0 && bps <= 5000 ? bps : null;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function userLabel(username: string | null | undefined, tgId: bigint | number, firstName?: string | null): string {
  const name = username ? `@${escapeHtml(username)}` : escapeHtml(firstName ?? "user");
  return `${name} (<code>${tgId.toString()}</code>)`;
}

export function maskAccount(acct: string | null | undefined): string {
  if (!acct) return "—";
  return acct.length > 4 ? `******${acct.slice(-4)}` : acct;
}

export function formatDate(d: Date | null | undefined): string {
  if (!d) return "—";
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** JSON-safe conversion (BigInt → string) for Prisma Json columns and logs. */
export function toJsonSafe(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}
