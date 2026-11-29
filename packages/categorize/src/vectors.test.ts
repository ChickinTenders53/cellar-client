import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { categorize, type CategoryDef, type CategoryOverride } from "./index.ts";

interface VectorCase {
  name: string;
  categories: CategoryDef[];
  overrides: CategoryOverride[];
  transactions: { id: string; merchant: string | null; description: string | null }[];
  expected: { id: string; category: string | null; overridden: boolean }[];
}

const dir = new URL("../vectors/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));

test("there are vector files", () => assert.ok(files.length > 0));

for (const file of files) {
  const { cases } = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as { cases: VectorCase[] };
  for (const c of cases) {
    test(`${file}: ${c.name}`, () => {
      const out = categorize(c.transactions, c.categories, c.overrides).map((r) => ({ id: r.id, category: r.category, overridden: r.overridden }));
      assert.deepEqual(out, c.expected);
    });
  }
}
