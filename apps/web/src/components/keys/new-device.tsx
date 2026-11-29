"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { KeysState } from "@/lib/keys/api";
import { cancelEnrolment, requestEnrolment, restoreWithRecovery, startFresh, type KeysDeps } from "@/lib/keys/flows";
import { deviceLabel } from "@/lib/keys/labels";
import { keyErrorMessage, LOST_EVERYTHING, START_FRESH_EXPLAINER } from "@/lib/keys/messages";
import { PasswordField } from "./password-field";

type Mode = "choose" | "approve" | "recover" | "fresh";

/** This browser has no usable key and the account has one: ask an existing device, use the recovery code, or start fresh. */
export function NewDevice({ deps, state, onDone, onReset }: { deps: KeysDeps; state: KeysState; onDone: () => void; onReset: () => void }) {
  const [mode, setMode] = useState<Mode>("choose");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [confirmFresh, setConfirmFresh] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(f: () => Promise<void>) {
    setPending(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(keyErrorMessage(e));
    } finally {
      setPassword("");
      setPending(false);
    }
  }

  const label = () => deviceLabel(navigator.userAgent);
  const back = () => {
    setMode("choose");
    setError(null);
    setPassword("");
  };

  return (
    <section aria-labelledby="newdev-h" className="mt-6 rounded-lg border border-border bg-card p-6" data-testid="new-device">
      <h2 id="newdev-h" className="text-xl font-medium">
        Unlock your data on this browser
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        Your account has an encryption key, but this browser doesn&apos;t have access to it yet. Pick one way in.
      </p>

      {mode === "choose" && (
        <ul className="mt-4 space-y-3">
          <li>
            <Button onClick={() => setMode("approve")}>Approve from another device</Button>
            <p className="mt-1 text-sm text-muted-foreground">Open Cellar on a device you&apos;ve already set up, and approve this one there.</p>
          </li>
          <li>
            <Button variant="outline" onClick={() => setMode("recover")}>
              Use my recovery code
            </Button>
            <p className="mt-1 text-sm text-muted-foreground">Needs the 12-word code you saved when you created your key.</p>
          </li>
          <li>
            <Button variant="ghost" onClick={() => setMode("fresh")}>
              I lost my devices and my code
            </Button>
          </li>
        </ul>
      )}

      {mode === "approve" && (
        <form
          className="mt-4 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await requestEnrolment(deps, state, password, label());
              onDone();
            });
          }}
        >
          <p className="text-sm text-muted-foreground">This asks your other device for approval. You&apos;ll compare a short safety code on both screens.</p>
          <PasswordField value={password} onChange={setPassword} error={error} />
          <div className="flex gap-3">
            <Button type="submit" disabled={pending || password === ""}>
              {pending ? "Requesting…" : "Request approval"}
            </Button>
            <Button type="button" variant="ghost" onClick={back} disabled={pending}>
              Back
            </Button>
          </div>
        </form>
      )}

      {mode === "recover" && (
        <form
          className="mt-4 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await restoreWithRecovery(deps, state, password, code, label());
              setCode("");
              onDone();
            });
          }}
        >
          <div>
            <Label htmlFor="recovery-code-input">Recovery code (12 words)</Label>
            <Input
              id="recovery-code-input"
              className="mt-1"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <p className="mt-1 text-sm text-muted-foreground">Words can be separated by spaces, commas or dashes.</p>
          </div>
          <PasswordField value={password} onChange={setPassword} error={error} />
          <div className="flex gap-3">
            <Button type="submit" disabled={pending || password === "" || code.trim() === ""}>
              {pending ? "Restoring…" : "Restore access"}
            </Button>
            <Button type="button" variant="ghost" onClick={back} disabled={pending}>
              Back
            </Button>
          </div>
        </form>
      )}

      {mode === "fresh" && (
        <form
          className="mt-4 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await startFresh(deps, state, password);
              onReset();
            });
          }}
        >
          <p className="text-sm" data-testid="lost-everything">
            {LOST_EVERYTHING}
          </p>
          <p className="text-sm text-muted-foreground">{START_FRESH_EXPLAINER}</p>
          <div className="flex items-start gap-2">
            <input id="fresh-ok" type="checkbox" className="mt-1" checked={confirmFresh} onChange={(e) => setConfirmFresh(e.target.checked)} />
            <Label htmlFor="fresh-ok">I understand my old encrypted history will be removed</Label>
          </div>
          <PasswordField value={password} onChange={setPassword} error={error} />
          <div className="flex gap-3">
            <Button type="submit" disabled={pending || password === "" || !confirmFresh} className="bg-destructive text-background hover:bg-destructive/90">
              {pending ? "Working…" : "Start fresh"}
            </Button>
            <Button type="button" variant="ghost" onClick={back} disabled={pending}>
              Back
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

/** Waiting for another device to approve this one. Polls until the grant arrives, the request ends, or time runs out. */
export function PendingApproval({
  deps,
  state,
  deviceId,
  expiresAt,
  safetyCode,
  onChange,
}: {
  deps: KeysDeps;
  state: KeysState;
  deviceId: string;
  expiresAt: string;
  safetyCode: string[];
  onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = setInterval(onChange, 3000);
    return () => clearInterval(t);
  }, [onChange]);
  const expired = Date.parse(expiresAt) <= Date.now();

  return (
    <section aria-labelledby="pending-h" className="mt-6 rounded-lg border border-border bg-card p-6" data-testid="pending-approval">
      <h2 id="pending-h" className="text-xl font-medium">
        Waiting for approval
      </h2>
      <p className="mt-2 text-sm">
        On a device that&apos;s already unlocked, open Cellar&apos;s Encryption key page and find this request. Check that it shows the <strong>same safety code</strong> as below, then
        press &ldquo;They match&rdquo;. If the words differ, press &ldquo;They don&apos;t match&rdquo; instead.
      </p>
      <ol aria-label="Safety code, 8 words" data-testid="safety-code" className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 rounded-lg border border-border bg-muted p-4 font-mono text-sm sm:grid-cols-4">
        {safetyCode.map((w, i) => (
          <li key={i} className="list-inside list-decimal">
            {w}
          </li>
        ))}
      </ol>
      <p className="mt-3 text-sm text-muted-foreground" role="status">
        {expired ? "This request has expired. Start again." : "This page checks every few seconds. The request lasts 15 minutes."}
      </p>
      <Button
        className="mt-4"
        variant="outline"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await cancelEnrolment(deps, state, deviceId);
          setBusy(false);
          onChange();
        }}
      >
        {expired ? "Start again" : "Cancel request"}
      </Button>
    </section>
  );
}
