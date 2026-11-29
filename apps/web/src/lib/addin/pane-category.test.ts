// The Category Mapping column's inputs (PRI-1568). Synthetic data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPaneCategory } from "./pane-category.ts";

const cat = (id: string, name: string, pattern: string, priority: number | null = null, seq = "1") => ({ id, seq, name, pattern, caseSensitive: false, priority });
const tx = (id: string, rawDescription: string | null, merchant: string | null = null) => ({ id, rawDescription, merchant });

test("a rule gives the category name; no match is blank", () => {
  const out = withPaneCategory([tx("t1", "Coffee Shop"), tx("t2", "Rent")], [cat("c1", "Dining", "coffee")], []);
  assert.deepEqual(out.map((r) => r.paneCategory), ["Dining", ""]);
});

test("one override beats a matching rule, and an override of null stops the rules", () => {
  const cats = [cat("c1", "Dining", "coffee"), cat("c2", "Work", "zzz")];
  const out = withPaneCategory([tx("t1", "Coffee Shop"), tx("t2", "Coffee Bar")], cats, [{ transactionId: "t1", categoryId: "c2" }, { transactionId: "t2", categoryId: null }]);
  assert.deepEqual(out.map((r) => r.paneCategory), ["Work", ""]);
});

test("merchant and description match as one text, and a name starting with = passes through as plain text", () => {
  const out = withPaneCategory([tx("t1", null, "Mikomo Cafe")], [cat("c1", "=SUM(A1)", "mikomo")], []);
  assert.equal(out[0]!.paneCategory, "=SUM(A1)");
});
