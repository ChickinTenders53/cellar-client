/** Money and date display for opened records. Amounts keep the bank's sign: negative is money out. */
export function formatMoney(amount: number | null, currency: string | null): string {
  if (amount === null) return "—";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency ?? "USD" }).format(amount);
  } catch {
    // An unknown currency code: show the number rather than guess a symbol.
    return `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;
  }
}

/** YYYY-MM-DD of a bank date or timestamp, as sent; no time zone conversion that could move the day. */
export function formatDay(iso: string | null): string {
  return iso !== null && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : "—";
}
