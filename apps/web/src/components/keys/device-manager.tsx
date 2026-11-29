"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { DeviceInfo } from "@/lib/keys/api";
import {
  approveDevice,
  draftRecoveryCode,
  pendingDevices,
  rejectDevice,
  replaceRecoveryCode,
  revokeDevice,
  type KeysDeps,
  type KeyStatus,
  type RecoveryDraft,
} from "@/lib/keys/flows";
import { keyErrorMessage, RESIDUALS } from "@/lib/keys/messages";
import { formatDateTime } from "@/lib/format";
import { RecoveryCodeStep } from "./recovery-code-step";

type Unlocked = Extract<KeyStatus, { kind: "unlocked" }>;

export function DeviceManager({ deps, status, onChange }: { deps: KeysDeps; status: Unlocked; onChange: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [draft, setDraft] = useState<RecoveryDraft | null>(null);

  const pending = pendingDevices(status.state, status.unlocked);
  const active = status.state.devices.filter((d) => d.status === "active");

  async function act(key: string, f: () => Promise<void>, done?: string) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await f();
      if (done) setNotice(done);
      onChange();
    } catch (e) {
      setError(keyErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <section aria-labelledby="unlocked-h" className="mt-6 rounded-lg border border-border bg-card p-6" data-testid="unlocked">
        <h2 id="unlocked-h" className="text-xl font-medium">
          This browser is unlocked
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Your accounts are opened here, on this device, with a key Cellar does not hold. On Cellar's servers they stay sealed.
        </p>
      </section>

      {(error || notice) && (
        <p role={error ? "alert" : "status"} className={`mt-4 text-sm ${error ? "text-destructive" : ""}`} data-testid="keys-message">
          {error ?? notice}
        </p>
      )}

      <section aria-labelledby="approvals-h" className="mt-8">
        <h2 id="approvals-h" className="text-xl font-medium">
          Approval requests
        </h2>
        {pending.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground" data-testid="no-requests">
            No devices are waiting. When you sign in on a new browser and ask for approval, the request shows up here.
          </p>
        ) : (
          <ul className="mt-3 space-y-4">
            {pending.map((p) => (
              <li key={p.info.id} className="rounded-lg border border-border bg-card p-4" data-testid="approval-request">
                <p className="font-medium">{p.info.label ?? "New device"}</p>
                <p className="text-sm text-muted-foreground">Requested {formatDateTime(p.info.createdAt)}. Expires {formatDateTime(p.info.expiresAt)}.</p>
                <p className="mt-3 text-sm">Compare these words with the ones on the new device. Approve only if they are exactly the same.</p>
                <ol aria-label="Safety code, 8 words" data-testid="approval-code" className="mt-2 grid grid-cols-2 gap-x-6 gap-y-2 rounded-lg border border-border bg-muted p-4 font-mono text-sm sm:grid-cols-4">
                  {p.safetyCode.map((w, i) => (
                    <li key={i} className="list-inside list-decimal">
                      {w}
                    </li>
                  ))}
                </ol>
                <div className="mt-3 flex flex-wrap gap-3">
                  <Button disabled={busy !== null} onClick={() => act(p.info.id, () => approveDevice(deps, status.unlocked, status.deviceId, p), "Device approved.")}>
                    {busy === p.info.id ? "Approving…" : "They match, approve"}
                  </Button>
                  <Button variant="outline" disabled={busy !== null} onClick={() => act(p.info.id, () => rejectDevice(deps, p.info.id), "Request rejected.")}>
                    They don&apos;t match, reject
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="devices-h" className="mt-8">
        <h2 id="devices-h" className="text-xl font-medium">
          Your devices
        </h2>
        <ul className="mt-3 space-y-3" data-testid="device-list">
          {active.map((d: DeviceInfo) => {
            const here = d.id === status.deviceId;
            return (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4" data-testid="device">
                <div>
                  <p className="font-medium">
                    {d.label ?? d.client}
                    {here && <span className="ml-2 rounded bg-muted px-2 py-0.5 text-xs">This device</span>}
                  </p>
                  <p className="text-sm text-muted-foreground">Added {formatDateTime(d.approvedAt ?? d.createdAt)}</p>
                </div>
                {!here &&
                  (confirmRevoke === d.id ? (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        className="bg-destructive text-background hover:bg-destructive/90"
                        disabled={busy !== null}
                        onClick={() =>
                          act(
                            d.id,
                            async () => {
                              await revokeDevice(deps, status.unlocked, d.id);
                              setConfirmRevoke(null);
                            },
                            "Device removed. It loses access to new sessions, but a device that already copied your key keeps it. Key rotation is not in the app yet.",
                          )
                        }
                      >
                        Remove {d.label ?? "device"}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(null)}>
                        Keep
                      </Button>
                    </div>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => setConfirmRevoke(d.id)}>
                      Remove
                    </Button>
                  ))}
              </li>
            );
          })}
        </ul>
        <p className="mt-2 text-sm text-muted-foreground">Removing a device also signs you out of your other browsers.</p>
      </section>

      <section aria-labelledby="recovery-h" className="mt-8">
        <h2 id="recovery-h" className="text-xl font-medium">
          Recovery code
        </h2>
        {status.state.recovery && (
          <p className="mt-2 text-sm text-muted-foreground">You made your current code on {formatDateTime(status.state.recovery.createdAt)}. Cellar doesn&apos;t have it.</p>
        )}
        {!draft ? (
          <Button className="mt-3" variant="outline" disabled={busy !== null} onClick={async () => setDraft(await draftRecoveryCode())}>
            Make a new recovery code
          </Button>
        ) : (
          <div className="mt-3 rounded-lg border border-border bg-card p-4">
            <p className="text-sm font-medium">Your old code stops working when you continue.</p>
            <RecoveryCodeStep
              words={draft.words}
              continueLabel="I've saved it, replace the old code"
              pending={busy === "recovery"}
              onCancel={() => setDraft(null)}
              onContinue={() =>
                act(
                  "recovery",
                  async () => {
                    await replaceRecoveryCode(deps, status.unlocked, draft);
                    setDraft(null);
                  },
                  "New recovery code saved. The old one no longer works.",
                )
              }
            />
          </div>
        )}
      </section>

      <section aria-labelledby="limits-h" className="mt-8 rounded-lg border border-border p-5">
        <h2 id="limits-h" className="text-lg font-medium">
          What this does not cover
        </h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {RESIDUALS.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      </section>
    </>
  );
}
