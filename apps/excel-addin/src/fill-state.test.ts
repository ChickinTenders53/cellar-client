import test from "node:test";
import assert from "node:assert";
import { READY, fillLabel, fillReducer, totalUpdates, type FillEvent, type FillState } from "./fill-state.ts";

const run = (events: FillEvent[], from: FillState = READY) => events.reduce(fillReducer, from);
const counts = (added: number, updated: number, removed: number) => ({ added, updated, removed });

test("the button starts as Fill refreshed data, with no count before the click", () => {
  assert.strictEqual(fillLabel(READY), "Fill refreshed data");
});

test("X is the rows the writer inserted, changed or deleted, summed across sheets", () => {
  const s = run([{ type: "click" }, { type: "done", counts: [counts(2, 0, 0), counts(0, 3, 1), counts(0, 0, 0)] }]);
  assert.deepStrictEqual(s, { kind: "updated", count: 6 });
  assert.strictEqual(fillLabel(s), "6 updates made");
  assert.strictEqual(totalUpdates([counts(1, 0, 0)]), 1);
});

test("one update is singular", () => {
  assert.strictEqual(fillLabel(run([{ type: "click" }, { type: "done", counts: [counts(0, 0, 1)] }])), "1 update made");
});

test("a pull where the writer did nothing reads No updates available", () => {
  const s = run([{ type: "click" }, { type: "done", counts: [counts(0, 0, 0), counts(0, 0, 0)] }]);
  assert.deepStrictEqual(s, { kind: "none" });
  assert.strictEqual(fillLabel(s), "No updates available");
  assert.strictEqual(fillLabel(run([{ type: "click" }, { type: "done", counts: [] }])), "No updates available");
});

test("a second click fills again and replaces the last result; a click while filling is ignored", () => {
  const done = run([{ type: "click" }, { type: "done", counts: [counts(4, 0, 0)] }]);
  const again = run([{ type: "click" }, { type: "click" }, { type: "done", counts: [counts(0, 0, 0)] }], done);
  assert.deepStrictEqual(again, { kind: "none" });
});

test("a failed fill goes back to Fill refreshed data, never to a count; a stray result is ignored", () => {
  assert.deepStrictEqual(run([{ type: "click" }, { type: "failed" }]), READY);
  assert.deepStrictEqual(run([{ type: "done", counts: [counts(5, 0, 0)] }]), READY);
  assert.deepStrictEqual(run([{ type: "failed" }], { kind: "none" }), { kind: "none" });
});
