import test from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS_SHEET, TRANSACTIONS_SHEET, toCsv, ExportFormatError, type SheetData } from "./index.ts";

// T-EXPORT-4's synthetic fixtures. Provider-supplied text that is a live formula in a spreadsheet.
const HOSTILE = ["=1+1", "+1", "-1+1", "@SUM(A1)", "\t=1", "\r=1", '=HYPERLINK("https://example.invalid","x")'];

function txSheet(descriptions: string[], amount = -12.5): SheetData {
  return {
    spec: TRANSACTIONS_SHEET,
    rows: descriptions.map((d, i) => ({
      id: `00000000-0000-4000-8000-00000000000${i}`,
      accountId: "00000000-0000-4000-8000-0000000000aa",
      postedDate: "2026-10-01",
      transactedDate: null,
      amount,
      currency: "USD",
      description: d,
      merchant: d,
      status: "posted",
    })),
  };
}

test("CSV: BOM, CRLF, every text field quoted, header row", () => {
  const csv = toCsv(txSheet(["Coffee"])).toString("utf8");
  assert.ok(csv.startsWith("﻿\"id\",\"accountId\""));
  const lines = csv.slice(1).split("\r\n");
  assert.equal(lines.length, 3); // header, one row, trailing empty after final CRLF
  assert.equal(lines[2], "");
  assert.match(lines[1]!, /^"00000000-0000-4000-8000-000000000000","[0-9a-f-]+","2026-10-01",,-12.5,"USD","Coffee","Coffee","posted"$/);
});

test("T-EXPORT-4 CSV: hostile text is prefixed with a quote, a negative amount is not", () => {
  const csv = toCsv(txSheet(HOSTILE)).toString("utf8");
  for (const h of HOSTILE) {
    const cell = `"'${h.replaceAll('"', '""')}"`;
    assert.ok(csv.includes(cell), `missing neutralized cell for ${JSON.stringify(h)}`);
    assert.ok(!csv.includes(`,"${h.replaceAll('"', '""')}"`), `un-prefixed cell for ${JSON.stringify(h)}`);
  }
  assert.ok(csv.includes(",-12.5,"), "negative amount stays an unquoted number");
  assert.ok(!csv.includes("'-12.5"));
});

test("CSV: embedded quotes and newlines are RFC 4180 escaped", () => {
  const csv = toCsv(txSheet(['say "hi"\nthere'])).toString("utf8");
  assert.ok(csv.includes('"say ""hi""\nthere"'));
});

test("a non-finite number or a wrong-typed cell throws a code-only error that never echoes the value", () => {
  const bad: SheetData = { spec: TRANSACTIONS_SHEET, rows: [{ amount: Number.NaN, description: "SECRET-VALUE" }] };
  for (const fn of [() => toCsv(bad)]) {
    assert.throws(fn, (e: unknown) => e instanceof ExportFormatError && e.message === "bad_number_cell" && !String(e.stack).includes("SECRET-VALUE"));
  }
  const bad2: SheetData = { spec: TRANSACTIONS_SHEET, rows: [{ amount: 1, description: 42 as unknown as string }] };
  assert.throws(() => toCsv(bad2), (e: unknown) => e instanceof ExportFormatError && e.message === "bad_text_cell");
});

test("output is deterministic for the same input", () => {
  assert.ok(toCsv(txSheet(["x"])).equals(toCsv(txSheet(["x"]))));
});
