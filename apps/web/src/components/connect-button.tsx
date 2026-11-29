"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

export function ConnectButton({ providerId, label }: { providerId: string; label: string }) {
  const [state, setState] = useState<"idle" | "pending" | "error">("idle");

  async function start() {
    setState("pending");
    try {
      const res = await fetch("/v1/akoya/link", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ providerId }),
      });
      if (!res.ok) throw new Error("link_failed");
      const { authorizeUrl } = (await res.json()) as { authorizeUrl?: unknown };
      if (typeof authorizeUrl !== "string") throw new Error("link_failed");
      // Top-level navigation to the bank's sign-in; the API's callback brings the user back to /accounts.
      window.location.assign(authorizeUrl);
    } catch {
      setState("error");
    }
  }

  return (
    <div>
      <Button onClick={start} disabled={state === "pending"}>
        {state === "pending" ? "Opening your bank…" : label}
      </Button>
      {state === "error" && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          We couldn&apos;t start the bank link. Nothing was connected. Please try again.
        </p>
      )}
    </div>
  );
}
