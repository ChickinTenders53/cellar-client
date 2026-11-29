// Categorization and search over opened transactions. Pure, in the browser, nothing leaves the tab.
// Categories come from the user's sealed rules and are applied here, so the server never learns which
// transaction matched which rule (SECURITY.md §1: sealed records are opened only in the browser).
import { categorize, rulesFrom, type Categorized } from "@pane/categorize";
import { txDate, type Transaction, type TxStatus } from "./models.ts";

export type CategorizedTransaction = Categorized<Transaction>;

// The override-then-rules resolution lives in @pane/categorize so the Excel add-in runs the same code.
export { categorize, rulesFrom };

export interface SearchQuery {
  text: string;
  /** Inclusive YYYY-MM-DD bounds on the transaction date. */
  from?: string;
  to?: string;
  /** A category name, or "" for all, or UNCATEGORIZED. */
  category?: string;
  /** An account id, or "" for all. */
  account?: string;
  /** "pending", "posted", or "" for both. */
  status?: TxStatus | "";
}

export const UNCATEGORIZED = "\u0000uncategorized";

const fold = (s: string) => s.toLowerCase();

/** Every whitespace-separated word must appear in the merchant, description, category, amount or date. */
export function searchTransactions(rows: readonly CategorizedTransaction[], q: SearchQuery): CategorizedTransaction[] {
  const words = fold(q.text).split(/\s+/).filter((w) => w !== "");
  return rows
    .filter((t) => {
      const d = txDate(t)?.slice(0, 10) ?? null;
      if (q.from && (d === null || d < q.from)) return false;
      if (q.to && (d === null || d > q.to)) return false;
      if (q.account && t.accountId !== q.account) return false;
      if (q.status && t.status !== q.status) return false;
      if (q.category === UNCATEGORIZED && t.category !== null) return false;
      if (q.category && q.category !== UNCATEGORIZED && t.category !== q.category) return false;
      if (words.length === 0) return true;
      const hay = fold([t.merchant, t.description, t.category, t.amount === null ? null : String(t.amount), t.amount === null ? null : Math.abs(t.amount).toFixed(2), d].filter((s): s is string => s !== null).join(" "));
      return words.every((w) => hay.includes(w));
    })
    .sort((a, b) => {
      const da = txDate(a);
      const db = txDate(b);
      if (da === db) return 0;
      if (da === null) return 1;
      if (db === null) return -1;
      return da < db ? 1 : -1;
    });
}
