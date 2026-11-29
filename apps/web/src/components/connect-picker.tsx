"use client";

import { useEffect, useState } from "react";
import { ConnectButton } from "@/components/connect-button";

interface Institution {
  id: string;
  name: string;
}
type State = { kind: "loading" } | { kind: "ready"; institutions: Institution[] } | { kind: "error" };

export function ConnectPicker() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    fetch("/v1/institutions", { credentials: "same-origin", signal: controller.signal })
      .then(async (res) => {
        if (res.status === 401) {
          window.location.assign("/login");
          return;
        }
        if (!res.ok) throw new Error("institutions_failed");
        const body = (await res.json()) as { institutions: Institution[] };
        setState({ kind: "ready", institutions: body.institutions });
      })
      .catch((err: unknown) => {
        if (!(err instanceof DOMException && err.name === "AbortError")) setState({ kind: "error" });
      });
    return () => controller.abort();
  }, [attempt]);

  if (state.kind === "loading") return <p role="status" className="mt-6 text-sm text-muted-foreground">Loading banks…</p>;
  if (state.kind === "error") {
    return (
      <div role="alert" className="mt-6 text-sm">
        <p className="text-destructive">We couldn&apos;t load the list of banks.</p>
        <button className="mt-2 underline underline-offset-4" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  }
  if (state.institutions.length === 0) {
    return <p className="mt-6 text-sm text-muted-foreground">No banks are available to connect yet.</p>;
  }
  return (
    <ul className="mt-6 space-y-3" aria-label="Banks">
      {state.institutions.map((i) => (
        <li key={i.id} className="flex items-center justify-between rounded-lg border border-border bg-card p-4">
          <span className="font-medium">{i.name}</span>
          <ConnectButton providerId={i.id} label="Connect" />
        </li>
      ))}
    </ul>
  );
}
