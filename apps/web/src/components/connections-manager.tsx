"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/status-badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  actionFailureFrom,
  actionFailureMessage,
  connectionIsStale,
  DISCONNECT_POINTS,
  REFRESH_LIMIT_NOTE,
  refreshOutcomeMessage,
  type ActionFailure,
  type RefreshOutcome,
} from "@/lib/connection-messages";
import { formatDateTime } from "@/lib/format";
import type { Connection } from "@/lib/server-api";

export function ConnectionsManager({ connections }: { connections: Connection[] }) {
  return (
    <>
      <p className="mt-2 text-sm text-muted-foreground">{REFRESH_LIMIT_NOTE}</p>
      <ul className="mt-6 space-y-4" aria-label="Connections">
        {connections.map((c) => (
          <ConnectionRow key={c.id} connection={c} />
        ))}
      </ul>
    </>
  );
}

async function errorCode(res: Response): Promise<string | undefined> {
  try {
    return ((await res.json()) as { error?: string }).error;
  } catch {
    return undefined;
  }
}

function ConnectionRow({ connection: c }: { connection: Connection }) {
  const router = useRouter();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ActionFailure | null>(null);

  async function refresh() {
    setRefreshing(true);
    let outcome: RefreshOutcome = { kind: "failed" };
    try {
      const res = await fetch("/v1/connections/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ connectionId: c.id }),
      });
      if (res.status === 401) return window.location.assign("/login");
      if (res.status === 202) outcome = { kind: "queued" };
      else if (res.status === 429) {
        const header = Number(res.headers.get("retry-after"));
        outcome = { kind: "rate_limited", retryAfterSeconds: Number.isFinite(header) && header > 0 ? header : null };
      }
    } catch {
      // falls through to the "failed" message
    } finally {
      setRefreshMsg(refreshOutcomeMessage(outcome));
      setRefreshing(false);
    }
  }

  async function disconnect(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setFailure(null);
    try {
      const res = await fetch("/v1/connections/disconnect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ connectionId: c.id, password }),
      });
      if (res.ok) {
        router.refresh();
        return;
      }
      const kind = actionFailureFrom(res.status, await errorCode(res));
      if (kind === "signed_out") return window.location.assign("/login");
      setFailure(kind);
    } catch {
      setFailure("network");
    } finally {
      setPassword("");
      setPending(false);
    }
  }

  const id = `disc-${c.id}`;
  return (
    <li className="rounded-lg border border-border bg-card p-4" data-testid="connection">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="flex items-center gap-2 font-medium">
            {c.institution_name} <StatusBadge status={c.status} syncing={c.status === "active" && !c.last_synced_at} />
          </p>
          <p className="text-sm text-muted-foreground">
            {connectionIsStale(c, new Date()) && (
              <span data-testid="stale-note" className="font-medium text-destructive">
                Not refreshed recently ·{" "}
              </span>
            )}
            Last synced: {c.last_synced_at ? formatDateTime(c.last_synced_at) : "Not yet (importing)"}
            {c.consent_expires_at && <> · Consent expires {formatDateTime(c.consent_expires_at)}</>}
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={refresh} disabled={refreshing || c.status !== "active"}>
            {refreshing ? "Refreshing…" : "Refresh"}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setConfirming((v) => !v)} aria-expanded={confirming} aria-controls={id}>
            Disconnect
          </Button>
        </div>
      </div>
      {refreshMsg && (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {refreshMsg}
        </p>
      )}
      {confirming && (
        <form id={id} onSubmit={disconnect} className="mt-4 space-y-3 border-t border-border pt-4">
          <div className="text-sm">
            <p>Disconnecting ends Cellar&apos;s access:</p>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {DISCONNECT_POINTS.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
          <div>
            <Label htmlFor={`${id}-pw`}>Confirm with your Cellar password</Label>
            <Input
              id={`${id}-pw`}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby={failure ? `${id}-err` : undefined}
              aria-invalid={failure ? true : undefined}
              className="mt-1 max-w-sm"
            />
          </div>
          {failure && (
            <p id={`${id}-err`} role="alert" className="text-sm text-destructive">
              {actionFailureMessage(failure)}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" disabled={pending || password === ""}>
              {pending ? "Disconnecting…" : `Disconnect ${c.institution_name}`}
            </Button>
            <Button type="button" variant="ghost" onClick={() => (setConfirming(false), setFailure(null), setPassword(""))}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}
