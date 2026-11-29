"use client"; // composes fill-engine, which opens sealed records with @pane/unseal (client modules only, T-SEAL-1)
// One automatic check (PRI-1724): ask whether anything is new, and if so run the same full `fill()` as the button.
// All network, decrypt and planning happen inside `fill()` before the writer touches Excel, and the writer is the
// idle-gated one, so a check never interrupts typing. Errors carry a code and nothing from the data.
import { ApiError, type WriteFailure } from "@pane/excel-addin";
import type { Unlocked } from "@pane/unseal";
import { AddinKeyError } from "./unlock.ts";
import type { Cursors } from "./check-cursors.ts";
import { WriteDeferred } from "./idle-gate.ts";
import type { FillResult } from "./fill-engine.ts";

export type CheckResult =
  | { kind: "unchanged" }
  | { kind: "filled"; result: Extract<FillResult, { ok: true }> }
  /** The idle gate gave up for this check. Nothing was written; the next check fills. */
  | { kind: "deferred" }
  /** The fill stopped before writing (a rule would not open, no account chosen). Not a write failure. */
  | { kind: "held"; result: Extract<FillResult, { ok: false }> }
  | { kind: "write_failed"; failure: WriteFailure; result: Extract<FillResult, { ok: false }> };

export interface CheckDeps {
  /** Whether any sealed table has rows past its cursor (8 requests at most). */
  hasNew(): Promise<boolean>;
  /** The single-flight fill in automatic mode (idle-gated writer, changed rows only). Advances the cursors itself on success. */
  fill(): Promise<FillResult>;
  token(): string | null;
  unlocked(): Unlocked | null;
}

/** Throws ApiError / AddinKeyError, which the watcher classifies. A missing token or keyring ends the session's automatic fill. */
export async function runCheck(d: CheckDeps): Promise<CheckResult> {
  if (!d.token()) throw new ApiError("invalid_token");
  if (!d.unlocked()) throw new AddinKeyError("device_lost");
  if (!(await d.hasNew())) return { kind: "unchanged" };
  let result: FillResult;
  try {
    result = await d.fill();
  } catch (e) {
    if (e instanceof WriteDeferred) return { kind: "deferred" };
    throw e;
  }
  if (result.ok) return { kind: "filled", result };
  return result.failure ? { kind: "write_failed", failure: result.failure, result } : { kind: "held", result };
}

type SealedClient = Parameters<Cursors["track"]>[0];

/** A fill that moves the cursors only after every sheet was written (`ok`). Used by the button, fill on open and the checks alike. */
export async function fillAndAdvance(cursors: Cursors, sealed: SealedClient, run: (tracked: SealedClient) => Promise<FillResult>): Promise<FillResult> {
  const tracked = cursors.track(sealed);
  const result = await run(tracked.client);
  if (result.ok) tracked.commit();
  return result;
}
