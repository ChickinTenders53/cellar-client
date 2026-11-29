/**
 * The closed column sets of the export (SECURITY.md §20.2). Adding a column
 * is a change to what leaves Pane and gets §20's review: this file is the one
 * place the sets are written down, and `apps/api` builds its rows from them.
 *
 * `notes` and the provider's identifiers (`provider_tx_id_enc`,
 * `provider_account_id_enc`) are deliberately not here (data minimization).
 */

export type ColumnType = "text" | "number";

export interface Column {
  readonly key: string;
  readonly type: ColumnType;
}

export type SheetName = "Accounts" | "Balances" | "Transactions";

export interface SheetSpec {
  readonly name: SheetName;
  readonly columns: readonly Column[];
}

const text = (key: string): Column => ({ key, type: "text" });
const number = (key: string): Column => ({ key, type: "number" });

export const ACCOUNTS_SHEET: SheetSpec = {
  name: "Accounts",
  columns: [text("id"), text("connectionId"), text("institutionName"), text("accountType"), text("status"), text("name"), text("mask")],
};

export const BALANCES_SHEET: SheetSpec = {
  name: "Balances",
  // One row per sync per account (PRI-272): `balanceId` is the stable row key a
  // spreadsheet upserts on, `pulledAt` an ISO-8601 UTC timestamp.
  columns: [text("balanceId"), text("accountId"), text("pulledAt"), number("current"), number("available")],
};

export const TRANSACTIONS_SHEET: SheetSpec = {
  name: "Transactions",
  columns: [
    text("id"),
    text("accountId"),
    text("postedDate"),
    text("transactedDate"),
    number("amount"),
    text("currency"),
    text("description"),
    text("merchant"),
    text("status"),
  ],
};

export const SHEETS: readonly SheetSpec[] = [ACCOUNTS_SHEET, BALANCES_SHEET, TRANSACTIONS_SHEET];

/** One cell: text, a finite number, or empty. */
export type Cell = string | number | null;

/** One sheet's rows, each row an object keyed by the sheet's column keys. */
export interface SheetData {
  readonly spec: SheetSpec;
  readonly rows: readonly Readonly<Record<string, Cell>>[];
}

export class ExportFormatError extends Error {
  constructor(code: string) {
    // Code only: a cell value must never appear in an error message.
    super(code);
    this.name = "ExportFormatError";
  }
}

/** Reads one cell, enforcing the column type. Throws a code-only error, never echoing the value. */
export function cellOf(row: Readonly<Record<string, Cell>>, col: Column): Cell {
  const v = row[col.key] ?? null;
  if (v === null) return null;
  if (col.type === "number") {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new ExportFormatError("bad_number_cell");
    return v;
  }
  if (typeof v !== "string") throw new ExportFormatError("bad_text_cell");
  return v;
}
