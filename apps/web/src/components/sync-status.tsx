"use client";

import { useEffect, useState } from "react";

const POLL_MS = 3000;
const GIVE_UP_AFTER = 40; // ~2 minutes; after that, stop polling and say so.

/**
 * Shown right after the bank callback. A connection with no `last_synced_at`
 * is still importing; poll the connections list until every connection has synced (an older, already-synced bank must not end the import of a newly linked one).
 */
export function SyncStatus() {
  const [state, setState] = useState<"syncing" | "done" | "slow">("syncing");

  useEffect(() => {
    let cancelled = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    async function tick() {
      tries += 1;
      try {
        const res = await fetch("/v1/connections", { credentials: "same-origin" });
        if (res.status === 401) {
          window.location.assign("/login");
          return;
        }
        if (res.ok) {
          const { connections } = (await res.json()) as { connections: { last_synced_at: string | null }[] };
          if (!cancelled && connections.length > 0 && connections.every((c) => c.last_synced_at)) {
            setState("done");
            // Real navigation: /accounts needs 'wasm-unsafe-eval', and CSP is per document.
            window.location.replace("/accounts");
            return;
          }
        }
      } catch {
        // transient: keep polling
      }
      if (cancelled) return;
      if (tries >= GIVE_UP_AFTER) setState("slow");
      else timer = setTimeout(tick, POLL_MS);
    }
    timer = setTimeout(tick, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  return (
    <section role="status" className="mt-6 rounded-lg border border-border bg-card p-5" data-testid="sync-status">
      <h2 className="text-lg font-medium">Connected, importing your history</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        {state === "slow"
          ? "This is taking longer than usual. You can leave this page; your history will appear here once the import finishes."
          : state === "done"
            ? "Import finished."
            : "Your bank is linked. We're importing your accounts and transactions now. This page updates by itself."}
      </p>
    </section>
  );
}
