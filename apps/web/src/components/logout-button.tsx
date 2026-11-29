"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

export function LogoutButton() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function logout() {
    setPending(true);
    setFailed(false);
    try {
      // The API's CSRF check requires a JSON content type on every POST.
      const res = await fetch("/v1/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      // 204 on success; a 401 means the session is already gone. Anything else: still signed in.
      if (res.status === 204 || res.status === 401) {
        // A real navigation: the page we leave may be a data page whose CSP allows WebAssembly (T-SEAL-14).
        window.location.assign("/login");
        return;
      }
      setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t sign you out. Try again.
        </p>
      ) : null}
      <Button variant="outline" size="sm" onClick={logout} disabled={pending}>
        {pending ? "Signing out…" : "Sign out"}
      </Button>
    </div>
  );
}
