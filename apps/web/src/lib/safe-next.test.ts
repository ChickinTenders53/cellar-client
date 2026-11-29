import test from "node:test";
import assert from "node:assert";
import { safeNext } from "./safe-next.ts";

test("only the fixed allowlist is a valid next", () => {
  assert.strictEqual(safeNext("/addin/excel/connect"), "/addin/excel/connect");
  for (const bad of ["https://evil.example", "//evil.example", "/addin/excel/connect/", "/addin/excel/connect?x=1", "/addin/excel/connect/../../x", "/accounts", "", undefined, null, ["/addin/excel/connect"], "\\\\evil"]) {
    assert.strictEqual(safeNext(bad), null, String(bad));
  }
});
