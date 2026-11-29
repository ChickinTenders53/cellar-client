"use client";

import { useEffect, useMemo, useState } from "react";
import { CategoryEditor } from "@/components/records/category-editor";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { browserDeps, inspect } from "@/lib/keys/flows";
import { sharedRecordCache, type RecordSnapshot } from "@/lib/records/cache";
import { formatDay, formatMoney } from "@/lib/records/format";
import { accountLabel } from "@/lib/records/history";
import { txDate } from "@/lib/records/models";
import { categorize, searchTransactions, UNCATEGORIZED, type CategorizedTransaction } from "@/lib/records/search";
import type { FetchLike } from "@/lib/records/sealed-api";
import { clearTransactionCategory, setTransactionCategory } from "@/lib/records/user-actions";
import type { SealTarget } from "@/lib/records/write-api";
import { needsReload, writeErrorKind, writeErrorMessage } from "@/lib/records/write-messages";

type View =
  | { kind: "loading" }
  | { kind: "locked" }
  | { kind: "error" }
  | { kind: "open"; data: RecordSnapshot; target: SealTarget };

const STEP = 100;
const fetchSame: FetchLike = (input, init) => fetch(input, init);
/** The value of the row's category select for "use the rules" and for "uncategorized". */
const USE_RULES = "";
const NONE = "none";

/**
 * Transactions, opened and searched in this browser. The server sends sealed rows; this component opens
 * them with the key this device holds, applies the user's category rules and filters locally. Typing in
 * the search box sends nothing anywhere.
 */
export function TransactionsView() {
  const deps = useMemo(() => browserDeps(), []);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [reload, setReload] = useState(0);
  const [text, setText] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [category, setCategory] = useState("");
  const [account, setAccount] = useState("");
  const [status, setStatus] = useState<"" | "pending" | "posted">("");
  const [shown, setShown] = useState(STEP);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  /** A re-read is in flight: what is on screen may be older than what was just written, so controls wait for it. */
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => {
    setRefreshing(true);
    setReload((n) => n + 1);
  };

  useEffect(() => {
    let live = true;
    // A re-read after a write keeps the screen (and the editor's message) in place; only the first load shows the spinner.
    setView((v) => (v.kind === "open" ? v : { kind: "loading" }));
    setRefreshing(true);
    inspect(deps)
      .then(async (s) => {
        if (s.kind !== "unlocked") return live && setView({ kind: "locked" });
        const data = await sharedRecordCache().load(s.unlocked, { force: reload > 0 });
        // New rows are sealed to the server's current key version; a device that does not hold it refuses to write (write-api.ts).
        if (live) setView({ kind: "open", data, target: { unlocked: s.unlocked, tskVersion: s.state.tsk?.version ?? 0 } });
      })
      .catch(() => live && setView({ kind: "error" }))
      .finally(() => live && setRefreshing(false));
    return () => {
      live = false;
    };
  }, [deps, reload]);

  const rows = useMemo(() => (view.kind === "open" ? categorize(view.data.transactions, view.data.categories, view.data.overrides) : []), [view]);
  const names = useMemo(() => [...new Set(rows.map((r) => r.category).filter((c): c is string => c !== null))].sort(), [rows]);
  const found = useMemo(() => searchTransactions(rows, { text, from, to, category, account, status }), [rows, text, from, to, category, account, status]);

  useEffect(() => setShown(STEP), [text, from, to, category, account, status]);

  /** One explicit choice on one transaction: the only way an override is written. */
  async function choose(t: CategorizedTransaction, value: string, data: RecordSnapshot, target: SealTarget) {
    setSaving(t.id);
    setNotice(null);
    try {
      if (value === USE_RULES) await clearTransactionCategory(fetchSame, t.id);
      else await setTransactionCategory(fetchSame, target, t.id, value === NONE ? null : value, data.overrides.find((o) => o.transactionId === t.id));
      refresh();
    } catch (e) {
      setNotice(writeErrorMessage(e));
      if (needsReload(writeErrorKind(e))) refresh();
    } finally {
      setSaving(null);
    }
  }

  if (view.kind === "loading") {
    return (
      <p role="status" className="mt-6 text-sm text-muted-foreground" data-testid="transactions-loading">
        Opening your transactions…
      </p>
    );
  }
  if (view.kind === "locked") {
    return (
      <p role="status" className="mt-6 text-sm" data-testid="transactions-locked">
        Your accounts and transactions are sealed to a key that only your devices hold, and opened here in this browser. <a href="/privacy" className="text-primary underline underline-offset-4">What this protects, and what it doesn&apos;t</a>. To see them, <a href="/keys" className="text-primary underline underline-offset-4">unlock this browser</a>.
      </p>
    );
  }
  if (view.kind === "error") {
    return (
      <div role="alert" className="mt-6 text-sm text-destructive" data-testid="transactions-error">
        <p>We couldn&apos;t load your transactions. Check your connection and try again.</p>
        <Button className="mt-3" variant="outline" size="sm" onClick={() => refresh()}>
          Try again
        </Button>
      </div>
    );
  }

  const { failed, accounts, categories, overrides } = view.data;
  const choices = categories.filter((c) => c.name !== null && c.pattern !== null);
  const accountNames = new Map(accounts.map((a) => [a.id, accountLabel(a)]));
  const empty = rows.length === 0;
  return (
    <>
      {failed > 0 && (
        <p role="alert" className="mt-4 text-sm text-destructive" data-testid="transactions-open-failed">
          {failed} {failed === 1 ? "record" : "records"} could not be opened and {failed === 1 ? "is" : "are"} hidden.
        </p>
      )}
      <CategoryEditor categories={categories} overrides={overrides} target={view.target} refreshing={refreshing} onChanged={() => refresh()} />
      {notice && (
        <p role="alert" className="mt-4 text-sm text-destructive" data-testid="override-message">
          {notice}
        </p>
      )}
      {empty ? (
        <p className="mt-6 text-sm text-muted-foreground" data-testid="no-transactions">
          No transactions yet. They appear here once your first import finishes.
        </p>
      ) : (
        <>
          <form role="search" aria-label="Filter transactions" className="mt-6 grid gap-3 sm:grid-cols-4" onSubmit={(e) => e.preventDefault()}>
            <div className="sm:col-span-4">
              <Label htmlFor="tx-search">Search</Label>
              <Input id="tx-search" type="search" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} placeholder="Merchant, description, amount or category" />
            </div>
            <div>
              <Label htmlFor="tx-from">From</Label>
              <Input id="tx-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="tx-to">To</Label>
              <Input id="tx-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="tx-account">Account</Label>
              <select id="tx-account" value={account} onChange={(e) => setAccount(e.target.value)} className="flex h-10 w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <option value="">All accounts</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{accountLabel(a)}</option>
                ))}
              </select>
            </div>
            <div>
              <Label htmlFor="tx-status">Status</Label>
              <select id="tx-status" value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className="flex h-10 w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <option value="">Pending and posted</option>
                <option value="posted">Posted</option>
                <option value="pending">Pending</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="tx-category">Category</Label>
              <select id="tx-category" value={category} onChange={(e) => setCategory(e.target.value)} className="flex h-10 w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <option value="">All categories</option>
                {names.map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
                <option value={UNCATEGORIZED}>Uncategorized</option>
              </select>
            </div>
          </form>
          <p role="status" className="mt-4 text-sm text-muted-foreground" data-testid="transactions-count">
            {found.length} of {rows.length} {rows.length === 1 ? "transaction" : "transactions"}
          </p>
          {found.length === 0 ? (
            <p className="mt-3 text-sm" data-testid="no-matches">No transactions match. Clear the search to see them all.</p>
          ) : (
            <div className="mt-3 overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-sm" data-testid="transactions-table">
                <caption className="sr-only">Transactions, newest first</caption>
                <thead className="bg-muted text-left">
                  <tr>
                    <th scope="col" className="px-4 py-2 font-medium">Date</th>
                    <th scope="col" className="px-4 py-2 font-medium">Description</th>
                    <th scope="col" className="px-4 py-2 font-medium">Account</th>
                    <th scope="col" className="px-4 py-2 font-medium">Category</th>
                    <th scope="col" className="px-4 py-2 text-right font-medium">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {found.slice(0, shown).map((t) => (
                    <tr key={t.id} className="border-t border-border">
                      <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{formatDay(txDate(t))}</td>
                      <th scope="row" className="px-4 py-2 text-left font-medium">{t.merchant ?? t.description ?? "—"}
                        {t.status === "pending" && <span className="ml-2 rounded border border-border px-1.5 py-0.5 text-xs font-normal text-muted-foreground" data-testid="pending-badge">Pending</span>}
                      </th>
                      <td className="px-4 py-2 text-muted-foreground">{(t.accountId && accountNames.get(t.accountId)) || "—"}</td>
                      <td className="px-4 py-2 text-muted-foreground">
                        <select
                          aria-label={`Category for ${t.merchant ?? t.description ?? "transaction"} on ${formatDay(txDate(t))}`}
                          className="h-9 max-w-48 rounded-md border border-border bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          value={!t.overridden ? USE_RULES : t.category === null ? NONE : (overrideTarget(overrides, t.id) ?? USE_RULES)}
                          disabled={saving !== null || refreshing}
                          onChange={(e) => void choose(t, e.target.value, view.data, view.target)}
                        >
                          <option value={USE_RULES}>{t.overridden ? "Use the rules" : t.category ? `${t.category} (rule)` : "Uncategorized (rules)"}</option>
                          <option value={NONE}>Uncategorized</option>
                          {choices.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                        </select>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums">{formatMoney(t.amount, t.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {found.length > shown && (
            <Button className="mt-3" variant="outline" onClick={() => setShown((n) => n + STEP)}>
              Show more
            </Button>
          )}
        </>
      )}
      <p className="mt-6 text-sm">
        <button type="button" className="text-primary underline underline-offset-4" onClick={() => refresh()}>
          Refresh from server
        </button>
      </p>
    </>
  );
}

/** The category id an override on this transaction points at. */
function overrideTarget(overrides: RecordSnapshot["overrides"], transactionId: string): string | null {
  return overrides.find((o) => o.transactionId === transactionId)?.categoryId ?? null;
}
