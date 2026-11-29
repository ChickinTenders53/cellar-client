"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { actionFailureFrom, actionFailureMessage, DELETE_POINTS, DELETE_QUEUED, type ActionFailure } from "@/lib/connection-messages";

export function DeleteAccountForm() {
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ActionFailure | null>(null);
  const [queued, setQueued] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setFailure(null);
    try {
      const res = await fetch("/v1/account/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password }),
      });
      if (res.status === 202) {
        setQueued(true);
        return;
      }
      let error: string | undefined;
      try {
        error = ((await res.json()) as { error?: string }).error;
      } catch {
        // no body
      }
      const kind = actionFailureFrom(res.status, error);
      if (kind === "signed_out") return window.location.assign("/login");
      setFailure(kind);
    } catch {
      setFailure("network");
    } finally {
      setPassword("");
      setPending(false);
    }
  }

  if (queued) {
    return (
      <p role="status" className="mt-3 text-sm" data-testid="delete-queued">
        {DELETE_QUEUED}
      </p>
    );
  }
  return (
    <form onSubmit={submit} className="mt-3 space-y-4">
      <div className="text-sm text-muted-foreground">
        <p>Deleting your account:</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          {DELETE_POINTS.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </div>
      <div>
        <Label htmlFor="delete-pw">Confirm with your Cellar password</Label>
        <Input
          id="delete-pw"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-describedby={failure ? "delete-err" : undefined}
          aria-invalid={failure ? true : undefined}
          className="mt-1 max-w-sm"
        />
      </div>
      {failure && (
        <p id="delete-err" role="alert" className="text-sm text-destructive">
          {actionFailureMessage(failure)}
        </p>
      )}
      <Button type="submit" disabled={pending || password === ""} variant="destructive">
        {pending ? "Requesting…" : "Delete my account"}
      </Button>
    </form>
  );
}
