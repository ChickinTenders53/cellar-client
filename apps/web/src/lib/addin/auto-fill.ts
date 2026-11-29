"use client"; // unlocks with @pane/unseal, which the T-SEAL-1 lint allows only in client modules
// Fill on open (PRI-1720 plan §3). The automatic path never enrols, never pairs and never opens a dialog: it only
// uses a token and a device key this Excel already holds, and when either is missing it writes nothing and stops
// for the session. Every case that needs the user returns a `paused` outcome for the pane to explain when it is
// next opened. It never creates a sheet and never runs on Mac.
import { ApiError, type ApiFailure, type StoredToken } from "@pane/excel-addin";
import type { Unlocked } from "@pane/unseal";
import type { AddinDeviceStore } from "./device.ts";
import { usesRawKeyStorage } from "./device.ts";
import type { FillResult } from "./fill-engine.ts";
import { AddinKeyError, unlockAddin } from "./unlock.ts";

type Unlock = Parameters<typeof unlockAddin>[0];

export type StartupBehavior = "load" | "none";

export type PauseReason =
  /** No usable token: none stored, past its 90 days, or the server said `invalid_token` (the stored token is cleared). */
  | { reason: "sign_in" }
  /** This Excel holds no device key. Enrolment starts only when the user clicks. */
  | { reason: "needs_enrol" }
  /** The device is waiting for approval; the safety code is shown when the pane opens. */
  | { reason: "pending"; deviceId: string; safetyCode: string[] }
  | { reason: "key_error"; code: AddinKeyError["code"] }
  | { reason: "api"; failure: ApiFailure };

export type AutoOutcome =
  | { kind: "skipped"; reason: "mac" | "flag_off" | "no_tables" | "no_key" }
  | ({ kind: "paused" } & PauseReason)
  | { kind: "filled"; unlocked: Unlocked; token: string; result: FillResult };

export interface AutoFillDeps {
  /** `Office.context.diagnostics.platform`. */
  platform: unknown;
  startupBehavior(): Promise<StartupBehavior>;
  hasPaneTables(): Promise<boolean>;
  loadToken(): StoredToken | null;
  clearToken(): void;
  sealed: Unlock;
  store: AddinDeviceStore;
  /** The single-flight fill, with the workbook's own account choice. */
  fill(token: string, unlocked: Unlocked): Promise<FillResult>;
}

export async function autoFill(deps: AutoFillDeps): Promise<AutoOutcome> {
  if (usesRawKeyStorage(deps.platform)) return { kind: "skipped", reason: "mac" };
  if ((await deps.startupBehavior()) !== "load") return { kind: "skipped", reason: "flag_off" };
  if (!(await deps.hasPaneTables())) return { kind: "skipped", reason: "no_tables" };
  const stored = deps.loadToken();
  if (!stored) return { kind: "paused", reason: "sign_in" };
  try {
    const key = await unlockAddin(deps.sealed, deps.store, stored.token, { enrol: false });
    if (key.kind === "no_key") return { kind: "skipped", reason: "no_key" };
    if (key.kind === "needs_enrol") return { kind: "paused", reason: "needs_enrol" };
    if (key.kind === "pending") return { kind: "paused", reason: "pending", deviceId: key.deviceId, safetyCode: key.safetyCode };
    return { kind: "filled", unlocked: key.unlocked, token: stored.token, result: await deps.fill(stored.token, key.unlocked) };
  } catch (e) {
    if (e instanceof AddinKeyError) return { kind: "paused", reason: "key_error", code: e.code };
    const failure: ApiFailure = e instanceof ApiError ? e.failure : "unavailable";
    if (failure === "invalid_token") {
      deps.clearToken();
      return { kind: "paused", reason: "sign_in" };
    }
    return { kind: "paused", reason: "api", failure };
  }
}
