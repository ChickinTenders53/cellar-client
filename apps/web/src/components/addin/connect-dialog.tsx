"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { FILE_COPY_NOTE, pairFailureFrom, pairFailureMessage, type PairFailure } from "@/lib/spreadsheet-messages";
import { waitForOffice } from "./office-types";

const TOKEN_DAYS = 90;

// Runs as a top-level Office dialog on our origin, where the session cookie is first-party (§20.4).
// It hands only the short-lived, single-use pairing code to the task pane, addressed to our own origin.
export function ConnectDialog() {
  const [ready, setReady] = useState<"loading" | "ok" | "unsupported">("loading");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<PairFailure | null>(null);
  const [until, setUntil] = useState("");

  useEffect(() => {
    setUntil(new Date(Date.now() + TOKEN_DAYS * 86_400_000).toLocaleDateString(undefined, { dateStyle: "long" }));
    void waitForOffice().then((office) => {
      if (!office) return setReady("unsupported");
      void office.onReady(() => setReady(office.context.requirements.isSetSupported("DialogOrigin", "1.1") ? "ok" : "unsupported"));
    });
  }, []);

  async function allow() {
    setBusy(true);
    setFailure(null);
    try {
      const res = await fetch("/v1/spreadsheet-tokens/pairing-codes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ client: "excel" }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        const kind = pairFailureFrom(res.status, body.error);
        if (kind === "signed_out") return window.location.assign("/login?next=/addin/excel/connect");
        return setFailure(kind);
      }
      const { code } = (await res.json()) as { code: string };
      window.Office!.context.ui.messageParent(code, { targetOrigin: window.location.origin });
    } catch {
      setFailure("network");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-sm space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Connect Excel to Cellar</h1>
      {ready === "unsupported" ? (
        <p role="alert" className="rounded-md border border-destructive p-3 text-sm text-destructive">
          This page works only when opened from the Cellar add-in in Excel. Close this window and use Sign in there.
        </p>
      ) : (
        <>
          <p className="text-sm">Excel on this device will be able to read your accounts, balances and transactions until {until || "90 days from now"}. It cannot change anything.</p>
          <p className="text-sm text-muted-foreground">{FILE_COPY_NOTE}</p>
          <p className="text-sm text-muted-foreground">You can revoke it any time in Cellar under Settings. To cancel, close this window.</p>
          {failure && (
            <p role="alert" className="rounded-md border border-destructive p-3 text-sm text-destructive">
              {pairFailureMessage(failure)}
            </p>
          )}
          <Button onClick={allow} disabled={busy || ready !== "ok"} className="w-full">
            {busy ? "Connecting…" : "Allow Excel to read my data"}
          </Button>
        </>
      )}
    </div>
  );
}
