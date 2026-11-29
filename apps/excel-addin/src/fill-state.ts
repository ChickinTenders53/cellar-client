// The fill button's states (PRI-1594): `Fill refreshed data` -> `X updates made` -> `No updates available`.
// X is what the writer reports it did in that pull: rows inserted, changed or deleted. There is no count before the
// click, so nothing here is a guess.

import type { WriteCounts } from "./writer.ts";

export type FillState = { kind: "ready" } | { kind: "filling" } | { kind: "updated"; count: number } | { kind: "none" };

export type FillEvent = { type: "click" } | { type: "done"; counts: readonly WriteCounts[] } | { type: "failed" };

/** Rows inserted, changed or deleted across every sheet written in one pull. */
export function totalUpdates(counts: readonly WriteCounts[]): number {
  return counts.reduce((n, c) => n + c.added + c.updated + c.removed, 0);
}

export const READY: FillState = { kind: "ready" };

export function fillReducer(state: FillState, event: FillEvent): FillState {
  switch (event.type) {
    case "click":
      return state.kind === "filling" ? state : { kind: "filling" };
    case "done": {
      if (state.kind !== "filling") return state;
      const count = totalUpdates(event.counts);
      return count > 0 ? { kind: "updated", count } : { kind: "none" };
    }
    case "failed":
      return state.kind === "filling" ? READY : state;
  }
}

export function fillLabel(state: FillState): string {
  switch (state.kind) {
    case "ready":
      return "Fill refreshed data";
    case "filling":
      return "Filling…";
    case "updated":
      return `${state.count} ${state.count === 1 ? "update" : "updates"} made`;
    case "none":
      return "No updates available";
  }
}
