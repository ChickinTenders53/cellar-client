// The timer behind fill while open (PRI-1720 plan §4, PRI-1724): a check every 5 minutes with jitter, backoff after
// 429/503/network failures, an early check when the browser comes back online, and a stop on 401, key_gone or a
// tenant mismatch. It owns no data; `runCheck` does the work. Timing is injected, so tests drive a fake clock.
import { ApiError, type WriteFailure, writeFailureCopy } from "@pane/excel-addin";
import { AddinKeyError } from "./unlock.ts";
import type { CheckResult } from "./auto-check.ts";

export const CHECK_MS = 300_000;
export const JITTER_MS = 30_000;
/** After a 429, 503 or network failure: 10, then 20, then 30 minutes, the maximum. */
export const BACKOFF_MS = [600_000, 1_200_000, 1_800_000] as const;
/** This many write failures in a row with the same error code pause automatic fill for the session. */
export const WRITE_FAILURES_BEFORE_PAUSE = 3;

export interface Timers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type StopReason = "sign_in" | "key_gone" | "tenant_mismatch";

export type WatchStatus =
  | { kind: "idle" }
  | { kind: "running"; lastOkAt: number | null; offline: boolean }
  | { kind: "stopped"; reason: StopReason; lastOkAt: number | null }
  | { kind: "paused"; message: string; lastOkAt: number | null };

export interface WatchDeps {
  timers: Timers;
  /** In [0, 1); decides the jitter. */
  random(): number;
  runCheck(): Promise<CheckResult>;
  /** Subscribes to the browser's `online` event and returns the unsubscribe. */
  onOnline(cb: () => void): () => void;
  /** The session's automatic fill is over: the caller drops the opened keyring and forgets a dead device key. */
  onStop(reason: StopReason): void;
  onStatus(status: WatchStatus): void;
}

export const hhmm = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The footer line. Nothing is written into the workbook. */
export function statusLine(status: WatchStatus, format: (ms: number) => string = hhmm): string | null {
  if (status.kind === "idle") return null;
  const since = (at: number | null) => (at === null ? "Not updated yet" : `Not updated since ${format(at)}`);
  if (status.kind === "running") {
    if (status.offline) return `${since(status.lastOkAt)} (offline)`;
    return status.lastOkAt === null ? null : `Updated ${format(status.lastOkAt)}`;
  }
  return status.lastOkAt === null ? null : `Updated ${format(status.lastOkAt)}`;
}

/** What to do about a thrown error: stop for the session, or back off (offline when the network itself failed). */
export function classify(e: unknown): { stop: StopReason } | { backoff: true; offline: boolean } {
  if (e instanceof AddinKeyError) return { stop: e.code === "tenant_mismatch" ? "tenant_mismatch" : "key_gone" };
  const failure = e instanceof ApiError ? e.failure : "unavailable";
  if (failure === "invalid_token") return { stop: "sign_in" };
  if (failure === "key_gone") return { stop: "key_gone" };
  return { backoff: true, offline: failure === "network" };
}

function writeFailureKey(f: WriteFailure): string {
  return f.kind === "excel" ? `excel:${f.code}` : `layout:${f.sheetName}:${f.problem.reason}`;
}

export function pausedMessage(f: WriteFailure): string {
  if (f.kind === "layout") return `Automatic fill is paused for this session. ${writeFailureCopy(f)}`;
  return `Automatic fill is paused for this session: Excel could not write the data three times in a row (${f.code} at ${f.errorLocation}). Press Fill to try by hand.`;
}

export function createAutoWatch(deps: WatchDeps) {
  const { timers } = deps;
  let timer: unknown = null;
  let unsubscribe: (() => void) | null = null;
  let active = false;
  let checking = false;
  let backoffStep = 0;
  let offline = false;
  let lastOkAt: number | null = null;
  let streak: { key: string; n: number } | null = null;

  const publish = () => deps.onStatus({ kind: "running", lastOkAt, offline });
  const schedule = (ms: number) => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = timers.setTimeout(() => void check(), ms);
  };
  const normal = () => schedule(CHECK_MS + Math.round((deps.random() * 2 - 1) * JITTER_MS));
  const finish = (status: WatchStatus | null, stopReason?: StopReason) => {
    active = false;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    unsubscribe?.();
    unsubscribe = null;
    if (status) deps.onStatus(status);
    if (stopReason) deps.onStop(stopReason);
  };

  async function check(): Promise<void> {
    if (!active || checking) return;
    checking = true;
    timer = null;
    try {
      const r = await deps.runCheck();
      if (!active) return;
      backoffStep = 0;
      offline = false;
      if (r.kind === "write_failed") {
        const key = writeFailureKey(r.failure);
        streak = streak?.key === key ? { key, n: streak.n + 1 } : { key, n: 1 };
        if (streak.n >= WRITE_FAILURES_BEFORE_PAUSE) return finish({ kind: "paused", message: pausedMessage(r.failure), lastOkAt });
      } else {
        // A check that found nothing, or wrote everything, is an update. A deferred or held one is not: the sheets are not current.
        if (r.kind === "unchanged" || r.kind === "filled") {
          lastOkAt = timers.now();
          streak = null;
        }
      }
      publish();
      normal();
    } catch (e) {
      if (!active) return;
      const c = classify(e);
      if ("stop" in c) return finish({ kind: "stopped", reason: c.stop, lastOkAt }, c.stop);
      offline = c.offline;
      schedule(BACKOFF_MS[Math.min(backoffStep, BACKOFF_MS.length - 1)]!);
      backoffStep += 1;
      publish();
    } finally {
      checking = false;
    }
  }

  return {
    /** Starts the interval. `at` is when the fill that just succeeded finished: it is the first "Updated hh:mm". */
    start(at: number | null) {
      if (active) return;
      active = true;
      backoffStep = 0;
      offline = false;
      streak = null;
      lastOkAt = at;
      unsubscribe = deps.onOnline(() => {
        if (active && !checking) void check();
      });
      publish();
      normal();
    },
    /** A fill the user ran by hand succeeded: it counts as the latest update. */
    noteFill(at: number) {
      if (!active) return;
      lastOkAt = at;
      streak = null;
      publish();
    },
    /** The user turned automatic fill off, or signed out. No stop callback: the caller already knows. */
    stop() {
      finish(null);
    },
    isActive: () => active,
  };
}
