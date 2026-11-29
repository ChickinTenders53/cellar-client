"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { browserDeps, inspect } from "@/lib/keys/flows";
import { sharedRecordCache, type RecordSnapshot } from "@/lib/records/cache";
import { formatDay, formatMoney } from "@/lib/records/format";
import { accountLabel, balanceHistory } from "@/lib/records/history";

type View = { kind: "loading" } | { kind: "locked" } | { kind: "error" } | { kind: "open"; data: RecordSnapshot };

const W = 480;
const H = 120;

/** A line of `current` over time. Decorative to a screen reader: the table below carries the same numbers. */
function Line({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * W},${H - 8 - ((v - lo) / span) * (H - 16)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="mt-3 h-28 w-full max-w-xl text-primary" aria-hidden="true" data-testid="balance-chart">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/**
 * Balance history for one account, opened in this browser from the sealed balance snapshots. Which account
 * and when it was pulled are metadata the server sends; the amounts are inside the sealed records.
 */
export function BalanceHistory() {
  const deps = useMemo(() => browserDeps(), []);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [reload, setReload] = useState(0);
  const [picked, setPicked] = useState("");

  useEffect(() => {
    let live = true;
    setView({ kind: "loading" });
    inspect(deps)
      .then(async (s) => {
        if (s.kind !== "unlocked") return live && setView({ kind: "locked" });
        const data = await sharedRecordCache().load(s.unlocked, { force: reload > 0 });
        if (live) setView({ kind: "open", data });
      })
      .catch(() => live && setView({ kind: "error" }));
    return () => {
      live = false;
    };
  }, [deps, reload]);

  const data = view.kind === "open" ? view.data : null;
  const options = useMemo(() => {
    if (!data) return [];
    const withBalances = new Set(data.balances.map((b) => b.accountId));
    return data.accounts.filter((a) => withBalances.has(a.id)).map((a) => ({ id: a.id, label: accountLabel(a) }));
  }, [data]);
  const accountId = options.some((o) => o.id === picked) ? picked : (options[0]?.id ?? "");
  const points = useMemo(() => (data && accountId ? balanceHistory(data.balances, accountId) : []), [data, accountId]);

  return (
    <section className="mt-10" aria-labelledby="balance-history-title">
      <h2 id="balance-history-title" className="text-xl font-semibold tracking-tight">Balance history</h2>
      {view.kind === "loading" && (
        <p role="status" className="mt-3 text-sm text-muted-foreground" data-testid="history-loading">Opening your balances…</p>
      )}
      {view.kind === "locked" && (
        <p role="status" className="mt-3 text-sm" data-testid="history-locked">
          Your accounts and transactions are sealed to a key that only your devices hold, and opened here in this browser. <a href="/privacy" className="text-primary underline underline-offset-4">What this protects, and what it doesn&apos;t</a>. To see them, <a href="/keys" className="text-primary underline underline-offset-4">unlock this browser</a>.
        </p>
      )}
      {view.kind === "error" && (
        <div role="alert" className="mt-3 text-sm text-destructive" data-testid="history-error">
          <p>We couldn&apos;t load your balances. Check your connection and try again.</p>
          <Button className="mt-3" variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>Try again</Button>
        </div>
      )}
      {data && options.length === 0 && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="history-empty">No balance history yet. It builds up as your accounts sync.</p>
      )}
      {data && options.length > 0 && (
        <>
          <div className="mt-3 max-w-sm">
            <Label htmlFor="history-account">Account</Label>
            <select id="history-account" value={accountId} onChange={(e) => setPicked(e.target.value)} className="flex h-10 w-full rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {options.map((o) => (
                <option key={o.id} value={o.id}>{o.label}</option>
              ))}
            </select>
          </div>
          <Line values={points.map((p) => p.current).filter((v): v is number => v !== null)} />
          <div className="mt-3 overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm" data-testid="history-table">
              <caption className="sr-only">Balance history, newest first</caption>
              <thead className="bg-muted text-left">
                <tr>
                  <th scope="col" className="px-4 py-2 font-medium">Date</th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">Current</th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">Available</th>
                  <th scope="col" className="px-4 py-2 text-right font-medium">Change</th>
                </tr>
              </thead>
              <tbody>
                {[...points].reverse().map((p) => (
                  <tr key={p.id} className="border-t border-border">
                    <th scope="row" className="whitespace-nowrap px-4 py-2 text-left font-medium">{formatDay(p.pulledAt)}</th>
                    <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums">{formatMoney(p.current, null)}</td>
                    <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums text-muted-foreground">{formatMoney(p.available, null)}</td>
                    <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums text-muted-foreground">{p.change === null ? "—" : formatMoney(p.change, null)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
