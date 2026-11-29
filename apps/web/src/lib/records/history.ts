// Balance history per account from opened balance snapshots. Pure, in the browser, in memory only.
// The account and the pull time are frame metadata; the amounts come from the opened sealed record.
import type { Account, BalanceSnapshot } from "./models.ts";

export interface HistoryPoint {
  id: string;
  /** ISO timestamp the balance was pulled. */
  pulledAt: string;
  current: number | null;
  available: number | null;
  /** Change in `current` since the previous point; null for the first or when either side is unknown. */
  change: number | null;
}

/** Snapshots of one account, oldest first. A snapshot without a pull time cannot be placed and is left out. */
export function balanceHistory(balances: readonly BalanceSnapshot[], accountId: string): HistoryPoint[] {
  const own = balances
    .filter((b): b is BalanceSnapshot & { pulledAt: string } => b.accountId === accountId && b.pulledAt !== null)
    .sort((a, z) => (a.pulledAt === z.pulledAt ? (BigInt(a.seq) < BigInt(z.seq) ? -1 : 1) : a.pulledAt < z.pulledAt ? -1 : 1));
  return own.map((b, i) => {
    const prev = own[i - 1]?.current ?? null;
    return { id: b.id, pulledAt: b.pulledAt, current: b.current, available: b.available, change: i === 0 || prev === null || b.current === null ? null : Math.round((b.current - prev) * 100) / 100 };
  });
}

/** Accounts that have at least one dated balance, with a display label that never guesses a name. */
export function accountLabel(a: Account): string {
  const name = a.name ?? a.accountType ?? "Account";
  return a.mask ? `${name} •••• ${a.mask}` : name;
}
