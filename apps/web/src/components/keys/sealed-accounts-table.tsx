"use client";

import { useEffect, useMemo, useState } from "react";
import { browserDeps, inspect } from "@/lib/keys/flows";
import { openAccounts, type OpenedAccounts } from "@/lib/keys/records";
import { formatDateTime } from "@/lib/format";
import { formatMoney } from "@/lib/records/format";

export interface AccountRowProps {
  id: string;
  connectionId: string;
  accountType: string;
  sealed: string;
}

export interface ConnectionRowProps {
  id: string;
  institution_name: string;
  last_synced_at: string | null;
}

type View = { kind: "loading" } | { kind: "locked" } | { kind: "error" } | { kind: "open"; opened: OpenedAccounts };

/**
 * The accounts table. Name and last 4 are inside each sealed record, so they are opened here in the
 * browser; the bank, type and sync status are metadata the server shows as before. If this browser
 * is not unlocked, the metadata columns still render and the sealed ones say why they are empty.
 */
export function SealedAccountsTable({ accounts, connections }: { accounts: AccountRowProps[]; connections: ConnectionRowProps[] }) {
  const deps = useMemo(() => browserDeps(), []);
  const [view, setView] = useState<View>({ kind: "loading" });

  useEffect(() => {
    let live = true;
    inspect(deps)
      .then((s) => {
        if (!live) return;
        setView(s.kind === "unlocked" ? { kind: "open", opened: openAccounts(s.unlocked, accounts) } : { kind: "locked" });
      })
      .catch(() => live && setView({ kind: "error" }));
    return () => {
      live = false;
    };
  }, [deps, accounts]);

  const opened = view.kind === "open" ? view.opened : null;
  return (
    <>
      {view.kind === "locked" && (
        <p role="status" className="mt-3 text-sm" data-testid="accounts-locked">
          Your accounts and transactions are sealed to a key that only your devices hold, and opened here in this browser. <a href="/privacy" className="text-primary underline underline-offset-4">What this protects, and what it doesn&apos;t</a>. To see them, <a href="/keys" className="text-primary underline underline-offset-4">unlock this browser</a>.
        </p>
      )}
      {view.kind === "error" && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          We couldn&apos;t check this browser&apos;s key. Refresh the page to try again.
        </p>
      )}
      {opened && opened.failed > 0 && (
        <p role="alert" className="mt-3 text-sm text-destructive" data-testid="accounts-open-failed">
          {opened.failed} {opened.failed === 1 ? "account" : "accounts"} could not be opened and {opened.failed === 1 ? "is" : "are"} hidden.
        </p>
      )}
      <div className="mt-3 overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-sm" data-testid="accounts-table">
          <caption className="sr-only">Linked accounts</caption>
          <thead className="bg-muted text-left">
            <tr>
              <th scope="col" className="px-4 py-2 font-medium">Account</th>
              <th scope="col" className="px-4 py-2 font-medium">Bank</th>
              <th scope="col" className="px-4 py-2 font-medium">Type</th>
              <th scope="col" className="px-4 py-2 font-medium">Last 4</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">Balance</th>
              <th scope="col" className="px-4 py-2 font-medium">Sync status</th>
              <th scope="col" className="px-4 py-2 font-medium">Last sync</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => {
              const conn = connections.find((c) => c.id === a.connectionId);
              const rec = opened?.byId.get(a.id);
              if (opened && !rec) return null; // failed to open: counted above, never shown half-open
              return (
                <tr key={a.id} className="border-t border-border">
                  <th scope="row" className="px-4 py-2 text-left font-medium">
                    {rec ? (rec.name ?? a.accountType) : <span className="text-muted-foreground">{view.kind === "loading" ? "Opening…" : "Sealed"}</span>}
                  </th>
                  <td className="px-4 py-2 text-muted-foreground">{conn?.institution_name ?? "—"}</td>
                  <td className="px-4 py-2 text-muted-foreground">{a.accountType}</td>
                  <td className="px-4 py-2 text-muted-foreground">{rec?.mask ? `•••• ${rec.mask}` : "—"}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-right tabular-nums" data-testid="account-balance">{rec ? formatMoney(rec.balanceCurrent, null) : "—"}</td>
                  <td className="px-4 py-2 text-muted-foreground">{conn?.last_synced_at ? "Synced" : "Importing your history…"}</td>
                  <td className="px-4 py-2 text-muted-foreground">{formatDateTime(conn?.last_synced_at ?? null)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
