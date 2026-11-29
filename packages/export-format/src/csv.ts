/**
 * CSV (SECURITY.md §20.2): RFC 4180, CRLF line endings, UTF-8 with a BOM so
 * Excel detects the encoding, every text field quoted.
 *
 * Formula injection (CWE-1236): a TEXT cell that starts with `=`, `+`, `-`,
 * `@`, a tab or a carriage return gets a leading `'`. Numeric columns are
 * written as numbers and never prefixed, so a negative amount stays a number.
 * This changes the text of a merchant that really starts with `-`; that cost
 * is accepted by the design.
 */
import { cellOf, type SheetData } from "./columns.ts";

const BOM = "﻿";
const FORMULA_LEAD = /^[=+\-@\t\r]/;

export function neutralizeFormula(value: string): string {
  return FORMULA_LEAD.test(value) ? `'${value}` : value;
}

function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function toCsv(sheet: SheetData): Buffer {
  const lines: string[] = [sheet.spec.columns.map((c) => quote(c.key)).join(",")];
  for (const row of sheet.rows) {
    lines.push(
      sheet.spec.columns
        .map((col) => {
          const cell = cellOf(row, col);
          if (cell === null) return "";
          return typeof cell === "number" ? String(cell) : quote(neutralizeFormula(cell));
        })
        .join(","),
    );
  }
  return Buffer.from(BOM + lines.join("\r\n") + "\r\n", "utf8");
}
