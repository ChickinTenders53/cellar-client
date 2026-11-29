"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { commitFirstDevice, draftFirstDevice, type FirstDeviceDraft, type KeysDeps } from "@/lib/keys/flows";
import type { KeysState } from "@/lib/keys/api";
import { deviceLabel } from "@/lib/keys/labels";
import { keyErrorKind, keyErrorMessage, RESIDUALS } from "@/lib/keys/messages";
import { PasswordField } from "./password-field";
import { RecoveryCodeStep } from "./recovery-code-step";

/** The tenant has no key yet: make one, show the recovery code, and only then upload (design §2.3 step 1). */
export function FirstDevice({ deps, state, onDone }: { deps: KeysDeps; state: KeysState; onDone: () => void }) {
  const [draft, setDraft] = useState<FirstDeviceDraft | null>(null);
  const [saved, setSaved] = useState(false);
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setPending(true);
    setError(null);
    try {
      setDraft(await draftFirstDevice(state));
    } catch (e) {
      setError(keyErrorMessage(e));
    } finally {
      setPending(false);
    }
  }

  async function finish(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setPending(true);
    setError(null);
    try {
      await commitFirstDevice(deps, draft, password, deviceLabel(navigator.userAgent));
      setDraft(null);
      onDone();
    } catch (err) {
      setError(keyErrorMessage(err));
      // The server's version moved: drop the sealed draft (and its recovery code) and reload state for a new one.
      if (keyErrorKind(err) === "version_mismatch") {
        setDraft(null);
        setSaved(false);
        onDone();
      }
    } finally {
      setPassword("");
      setPending(false);
    }
  }

  if (!draft) {
    return (
      <section aria-labelledby="setup-h" className="mt-6 rounded-lg border border-border bg-card p-6" data-testid="setup">
        <h2 id="setup-h" className="text-xl font-medium">
          Create your encryption key
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Before Cellar imports anything from your bank, this browser makes a key that only your devices hold. Your imported
          accounts and transactions are sealed to it and opened only on your devices.{" "}
          <a href="/privacy" className="underline underline-offset-4">What this protects, and what it doesn&apos;t</a>
        </p>
        <p className="mt-2 text-sm text-muted-foreground">Here is what that does not cover:</p>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {RESIDUALS.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        {error && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
        <Button className="mt-5" onClick={start} disabled={pending}>
          {pending ? "Creating…" : "Create my key"}
        </Button>
      </section>
    );
  }

  return (
    <section aria-labelledby="setup-h" className="mt-6 rounded-lg border border-border bg-card p-6" data-testid="setup">
      <h2 id="setup-h" className="text-xl font-medium">
        {saved ? "Confirm it's you" : "Save your recovery code"}
      </h2>
      {!saved ? (
        <RecoveryCodeStep words={draft.words} continueLabel="I've saved it" onContinue={() => setSaved(true)} onCancel={() => setDraft(null)} />
      ) : (
        <form onSubmit={finish} className="mt-4 space-y-4">
          <p className="text-sm text-muted-foreground">Enter your password to save the key to your account. Your key never leaves this browser unsealed.</p>
          <PasswordField value={password} onChange={setPassword} error={error} />
          <div className="flex gap-3">
            <Button type="submit" disabled={pending || password === ""}>
              {pending ? "Saving…" : "Save key"}
            </Button>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => setSaved(false)}>
              Back
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
