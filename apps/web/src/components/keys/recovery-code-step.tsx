"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * Shows a recovery code once and does not continue until the user types the last word back (design §2.3
 * step 1). Nothing has been uploaded yet when this is on screen, so abandoning it leaves no half-made key.
 */
export function RecoveryCodeStep({
  words,
  continueLabel,
  pending,
  onContinue,
  onCancel,
}: {
  words: readonly string[];
  continueLabel: string;
  pending?: boolean;
  onContinue: () => void;
  onCancel?: () => void;
}) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const last = words[words.length - 1] ?? "";
  const ok = typed.trim().toLowerCase() === last;
  return (
    <div className="mt-4 space-y-4" data-testid="recovery-code-step">
      <p className="text-sm">
        This is your recovery code. It is the only way back in if you lose every device. Cellar does not have it and cannot
        recover it for you. Write it down or print it, and keep it somewhere safe and private.
      </p>
      <ol
        aria-label="Recovery code, 12 words"
        data-testid="recovery-code"
        className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-lg border border-border bg-muted p-4 font-mono text-sm sm:grid-cols-3"
      >
        {words.map((w, i) => (
          <li key={i} className="list-inside list-decimal">
            {w}
          </li>
        ))}
      </ol>
      <div>
        <Label htmlFor={id}>Type word {words.length} to confirm you saved the code</Label>
        <Input
          id={id}
          className="mt-1 max-w-xs"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap gap-3">
        <Button type="button" variant="outline" onClick={() => window.print()}>
          Print
        </Button>
        <Button type="button" disabled={!ok || pending} onClick={onContinue}>
          {pending ? "Working…" : continueLabel}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
