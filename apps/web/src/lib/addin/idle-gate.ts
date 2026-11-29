// Not disrupting someone who is typing (PRI-1720 plan §4, PRI-1724). Every automatic write waits until the user has not
// changed or selected a cell on a Pane sheet for IDLE_MS, and runs with `delayForCellEdit`, so Excel holds the batch
// while a cell is in edit mode anywhere. All timing goes through an injected clock, so no test reads the wall clock.
import type { ExcelRun, WriteSheets } from "./fill-engine.ts";

export const IDLE_MS = 20_000;
/** After this long the write is put off to the next check. Nothing is dropped: the next full fill picks it up. */
export const MAX_WAIT_MS = 600_000;
/** Excel may report our own write back as a change a moment later; changes this soon after a write are not the user's. */
export const WRITE_ECHO_MS = 2_000;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** The gate gave up. It is not a failure: nothing was written, and the next check fills. */
export class WriteDeferred extends Error {
  constructor() {
    super("write_deferred");
    this.name = "WriteDeferred";
  }
}

/** The user clicked Fill. `fired()` is true from the moment of the click, so a gate that is reached later still sees it. */
export interface Preempt {
  signal: Promise<void>;
  fired(): boolean;
}

export interface Activity {
  /** The user changed or selected a cell on a Pane sheet. Ignored while, and just after, Pane's own write. */
  touch(): void;
  /** Ms since the last activity; Infinity when there has been none. */
  idleFor(): number;
  beginWrite(): void;
  endWrite(): void;
}

export function createActivity(now: () => number): Activity {
  let last: number | null = null;
  let writing = false;
  let ignoreUntil = Number.NEGATIVE_INFINITY;
  return {
    touch() {
      if (writing || now() < ignoreUntil) return;
      last = now();
    },
    idleFor: () => (last === null ? Number.POSITIVE_INFINITY : now() - last),
    beginWrite() {
      writing = true;
    },
    endWrite() {
      writing = false;
      ignoreUntil = now() + WRITE_ECHO_MS;
    },
  };
}

/** Retries every IDLE_MS until the user has been idle that long. `since` is when the wait began, for the 10-minute limit. */
export async function waitUntilIdle(clock: Clock, activity: Activity, since: number, preempt?: Preempt): Promise<"idle" | "deferred"> {
  for (;;) {
    if (preempt?.fired()) return "deferred";
    if (clock.now() - since >= MAX_WAIT_MS) return "deferred";
    if (activity.idleFor() >= IDLE_MS) return "idle";
    if (await sleepOrPreempt(clock, preempt)) return "deferred";
  }
}

/** Sleeps IDLE_MS; true when the preempt signal fired first (the user clicked Fill, which runs on its own). */
async function sleepOrPreempt(clock: Clock, preempt?: Preempt): Promise<boolean> {
  if (!preempt) return clock.sleep(IDLE_MS).then(() => false);
  return Promise.race([clock.sleep(IDLE_MS).then(() => false), preempt.signal.then(() => true)]);
}

export const isCellEditMode = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === "InvalidOperationInCellEditMode";

/** The host's `Excel.run`, which also takes run options (`delayForCellEdit`, ExcelApi 1.20's `mergeUndoGroup`). */
export type ExcelRunWithOptions = <T>(options: Record<string, unknown>, cb: (ctx: any) => Promise<T>) => Promise<T>;

/**
 * Excel.run for the automatic path: a write waits out a cell edit (`delayForCellEdit`), and where the host has
 * ExcelApi 1.20 one fill is one undo step (`mergeUndoGroup`). Neither option clears the user's undo stack.
 */
export function automaticRun(excel: { run: ExcelRunWithOptions }, opts: { mergeUndoGroup: boolean }): ExcelRun {
  const options = opts.mergeUndoGroup ? { delayForCellEdit: true, mergeUndoGroup: true } : { delayForCellEdit: true };
  return (cb) => excel.run(options, cb);
}

/**
 * Wraps a writer in the idle gate. A cell-edit-mode error is treated like activity: it waits and tries again, inside the
 * same 10-minute limit. Anything else is the writer's own failure and passes through.
 */
export function gatedWriter(write: WriteSheets, opts: { clock: Clock; activity: Activity; preempt?: Preempt }): WriteSheets {
  const { clock, activity, preempt } = opts;
  return async (plans) => {
    const since = clock.now();
    for (;;) {
      if ((await waitUntilIdle(clock, activity, since, preempt)) === "deferred") throw new WriteDeferred();
      activity.beginWrite();
      try {
        return await write(plans);
      } catch (e) {
        if (!isCellEditMode(e)) throw e;
      } finally {
        activity.endWrite();
      }
      if (await sleepOrPreempt(clock, preempt)) throw new WriteDeferred();
    }
  };
}

/**
 * Registers `onChanged` and `onSelectionChanged` (ExcelApi 1.7) on the Pane sheets that exist. Safe to call again after
 * a fill, which may have created sheets: a sheet is registered once. Hosts without the events keep only `delayForCellEdit`.
 */
export function createSheetWatcher(run: ExcelRun, activity: Activity, sheetNames: readonly string[]): () => Promise<void> {
  const done = new Set<string>();
  return async () => {
    try {
      await run(async (ctx: any) => {
        for (const name of sheetNames.filter((n) => !done.has(n))) {
          const sheet = ctx.workbook.worksheets.getItemOrNullObject(name);
          sheet.load("isNullObject");
          await ctx.sync();
          if (sheet.isNullObject || !sheet.onChanged || !sheet.onSelectionChanged) continue;
          sheet.onChanged.add(async () => activity.touch());
          sheet.onSelectionChanged.add(async () => activity.touch());
          await ctx.sync();
          done.add(name);
        }
      });
    } catch {
      // No events means no idle signal, not a failed fill: the write still waits out a cell edit.
    }
  };
}
