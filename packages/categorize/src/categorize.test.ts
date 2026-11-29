import test from "node:test";
import assert from "node:assert";
import { matchCategory, type CategoryRule } from "./index.ts";

test("matchCategory categorizes purely based on input rules", () => {
  const rules: CategoryRule[] = [
    { id: "1", category: "Groceries", pattern: "Trader Joe", priority: 10 },
    { id: "2", category: "Utilities", pattern: "Electric", priority: 5 },
    { id: "3", category: "Food & Drink", pattern: "Joe", priority: 1 },
  ];

  // Highest priority matches first
  const cat1 = matchCategory("TRADER JOE'S #123", rules);
  assert.strictEqual(cat1, "Groceries");

  const cat2 = matchCategory("City Electric Bill", rules);
  assert.strictEqual(cat2, "Utilities");

  const cat3 = matchCategory("Coffee by Joe", rules);
  assert.strictEqual(cat3, "Food & Drink");

  const catNone = matchCategory("Unknown Merchant", rules);
  assert.strictEqual(catNone, null);
});

test("categorize package exports no global mutable cache", async () => {
  const module = await import("./index.ts");
  const exportNames = Object.keys(module);
  assert.ok(!exportNames.some(name => /cache|memory|rolling/i.test(name)));
});
