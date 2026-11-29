"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { loginFailureFromStatus, loginFailureMessage, type LoginFailure } from "@/lib/auth-messages";

export function LoginForm({ next }: { next: string }) {
  const [failure, setFailure] = useState<LoginFailure | null>(null);
  const [pending, setPending] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    setPending(true);
    setFailure(null);
    try {
      // Same-origin POST: the browser sets Origin, which the API's CSRF check reads.
      const res = await fetch("/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: String(form.get("email") ?? ""), password: String(form.get("password") ?? "") }),
      });
      if (res.ok) {
        // The session is an httpOnly cookie the API just set. Nothing is stored client-side.
        // Navigate for real, never client-side. The CSP is per document: the add-in pages load Office.js with
        // the request's nonce, and the data pages need 'wasm-unsafe-eval', which /login must not carry
        // (T-SEAL-14). A soft navigation would run them under /login's policy and libsodium would not start.
        return window.location.assign(next);
      }
      setFailure(loginFailureFromStatus(res.status));
      if (passwordRef.current) passwordRef.current.value = "";
      passwordRef.current?.focus();
    } catch {
      setFailure("network");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="mt-6 space-y-4" aria-describedby={failure ? "login-error" : undefined}>
      {failure && (
        <p id="login-error" role="alert" className="rounded-md border border-destructive p-3 text-sm text-destructive">
          {loginFailureMessage(failure)}
        </p>
      )}
      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" autoComplete="username" required autoFocus />
      </div>
      <div className="space-y-2">
        <Label htmlFor="password">Password</Label>
        <Input id="password" name="password" type="password" autoComplete="current-password" required ref={passwordRef} />
      </div>
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
