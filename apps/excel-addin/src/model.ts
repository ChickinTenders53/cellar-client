// The sheets Pane writes (PRI-643 layout spec): friendly headers, real dates, readable account names.
// Columns are found in the sheet by header text (D3), so a header here is also the contract with the user's workbook.

import { accountLabel, accountTypeLabel } from "./picker.ts";

export type ColumnKind = "text" | "date" | "datetime" | "money" | "quantity";

export type ApiRow = Readonly<Record<string, unknown>>;
export type Cell = string | number;

/** Accounts by ID, so transactions and balances can show a name instead of an opaque ID. */
export type AccountLookup = ReadonlyMap<string, ApiRow>;

export interface Column {
  header: string;
  kind: ColumnKind;
  /** Width in points, set when Pane creates the sheet. */
  width: number;
  /** The row's upsert key. Exactly one per sheet. */
  isKey?: boolean;
  /** Pane makes the header but writes no cells under it, so a formula the user puts there survives a refresh. */
  reserved?: boolean;
  /** If the user deletes this header, the next refresh adds it back at the table's right edge instead of refusing. */
  readd?: boolean;
  /** An earlier build's header for this column. A refresh renames it in place (same values), never adds a second column. */
  legacyHeader?: string;
  value(row: ApiRow, accounts: AccountLookup): unknown;
}

export const NUMBER_FORMATS: Record<ColumnKind, string> = {
  text: "@",
  date: "yyyy-mm-dd",
  datetime: "yyyy-mm-dd hh:mm",
  money: "$#,##0.00;-$#,##0.00",
  quantity: "#,##0.####",
};

const col = (header: string, kind: ColumnKind, width: number, value: Column["value"], isKey = false, reserved = false): Column => ({ header, kind, width, value, ...(isKey ? { isKey } : {}), ...(reserved ? { reserved } : {}) });
const field = (key: string) => (row: ApiRow) => row[key];
const accountOf = (row: ApiRow, accounts: AccountLookup) => accounts.get(String(row.accountId));

const accountName = (row: ApiRow, accounts: AccountLookup) => {
  const a = accountOf(row, accounts);
  return a ? accountLabel(a) : "";
};
const institution = (row: ApiRow, accounts: AccountLookup) => accountOf(row, accounts)?.institutionName;

export const TRANSACTION_COLUMNS: readonly Column[] = [
  col("Date", "date", 80, field("postedDate")),
  col("Description", "text", 280, field("description")),
  col("Amount", "money", 90, field("amount")),
  // Computed in the task pane from the sealed rules and overrides (PRI-1568). Never the user's own "Category" column.
  { ...col("Category Mapping", "text", 140, field("paneCategory")), readd: true, legacyHeader: "Pane category" },
  col("Account", "text", 200, accountName),
  col("Institution", "text", 140, institution),
  col("Transaction ID", "text", 110, field("id"), true),
  col("Account ID", "text", 110, field("accountId")),
];

export const ACCOUNT_COLUMNS: readonly Column[] = [
  col("Account", "text", 200, (row) => accountLabel(row)),
  col("Institution", "text", 140, field("institutionName")),
  col("Type", "text", 100, (row) => accountTypeLabel(row.accountType)),
  col("Current balance", "money", 110, field("current")),
  col("Available", "money", 100, field("available")),
  col("Last synced", "datetime", 120, field("asOf")),
  col("Account ID", "text", 110, field("id"), true),
];

/** One balance per sync per account (PRI-272). `Balance ID` is the row key a refresh upserts on. */
export const BALANCE_HISTORY_COLUMNS: readonly Column[] = [
  col("Date", "datetime", 120, field("pulledAt")),
  col("Account", "text", 200, accountName),
  col("Institution", "text", 140, institution),
  col("Balance", "money", 100, field("current")),
  col("Available", "money", 100, field("available")),
  col("Balance ID", "text", 110, field("balanceId"), true),
  col("Account ID", "text", 110, field("accountId")),
];

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Price: the reported unit price, else market value / units (marked "Derived" in Price source). Never a guess from nothing. */
export function holdingPrice(row: ApiRow): { price: number; source: "Reported" | "Derived" } | null {
  const reported = num(row.currentUnitPrice);
  if (reported !== undefined) return { price: reported, source: "Reported" };
  const mv = num(row.marketValue);
  const units = num(row.units);
  return mv !== undefined && units !== undefined && units !== 0 ? { price: mv / units, source: "Derived" } : null;
}

const securityId = (row: ApiRow) => {
  const id = text(row.securityId);
  return id === undefined ? "" : [text(row.securityIdType), id].filter(Boolean).join(" ");
};

/**
 * One row per position (investments research §7). Cost basis, Basis source, Gain/loss and Gain/loss % are computed
 * here from the position's tax lots (`withBasis`); a position with no usable lots leaves them blank, never zero.
 */
export const HOLDING_COLUMNS: readonly Column[] = [
  col("Account", "text", 200, accountName),
  col("Institution", "text", 140, institution),
  col("Ticker", "text", 70, field("symbol")),
  col("Name", "text", 240, (row) => text(row.holdingName) ?? text(row.description)),
  col("Security ID", "text", 150, securityId),
  col("Type", "text", 100, field("holdingType")),
  col("Shares", "quantity", 90, field("units")),
  col("Price", "money", 90, (row) => holdingPrice(row)?.price),
  col("Price source", "text", 90, (row) => holdingPrice(row)?.source),
  col("Price date", "date", 90, (row, accounts) => text(row.currentUnitPriceDate) ?? accountOf(row, accounts)?.asOf),
  col("Market value", "money", 110, field("marketValue")),
  col("Cost basis", "money", 100, (row) => num(row.costBasis)),
  col("Basis source", "text", 130, (row) => text(row.basisSource)),
  col("Gain/loss", "money", 100, (row) => num(row.gainLoss)),
  col("Gain/loss %", "text", 90, (row) => text(row.gainLossPct)),
  col("Currency", "text", 70, field("currencyCode")),
  col("As of", "datetime", 120, (row, accounts) => accountOf(row, accounts)?.asOf),
  col("Holding ID", "text", 110, field("id"), true),
  col("Account ID", "text", 110, field("accountId")),
];

/**
 * Investment Transactions (research §7): one row per investment transaction, upserted by Transaction ID, so a
 * pending-to-posted change updates in place. No Trade date or Settlement date column: Akoya does not provide them.
 */
export const INVESTMENT_TRANSACTION_COLUMNS: readonly Column[] = [
  col("Date", "date", 80, (row) => text(row.transactedDate) ?? text(row.postedDate)),
  col("Posted date", "date", 90, field("postedDate")),
  col("Type", "text", 130, field("transactionType")),
  col("Ticker", "text", 70, field("symbol")),
  col("Security ID", "text", 150, securityId),
  col("Shares", "quantity", 90, field("units")),
  col("Price", "money", 90, field("unitPrice")),
  col("Fees", "money", 80, field("fees")),
  col("Commission", "money", 90, field("commission")),
  col("Amount", "money", 100, field("amount")),
  col("Income type", "text", 110, field("incomeType")),
  col("Description", "text", 260, field("description")),
  col("Transaction ID", "text", 110, field("id"), true),
  col("Account ID", "text", 110, field("accountId")),
];

/** Shown as a note on the Date header and in the task pane, so the missing columns are explained, not blank. */
export const INVESTMENT_TRANSACTIONS_NOTE = "Akoya does not provide a trade date or a settlement date, so this sheet has neither. Date is the transaction date Akoya reports; Posted date is when it posted.";

export interface SheetSpec {
  /** A note Pane puts on the named header when it creates the sheet, where the host supports notes. */
  headerNote?: { header: string; text: string };
  /** Replaced per refresh: a row whose ID is not in the fresh set is removed (a snapshot, not a log). */
  prune?: boolean;
  sheetName: string;
  /** Prefix of the Excel table's name. A workbook needs unique table names, so a second table gets a number after it. */
  tableName: string;
  /** The prefix before the Cellar rename (PRI-1739). A table that still has it is renamed in place on refresh, keeping any number after it. */
  previousTableName: string;
  /** The table name before PRI-643. A sheet that still holds it is in the old layout (D4). */
  legacyTableName: string;
  columns: readonly Column[];
}

export const ACCOUNTS_SHEET: SheetSpec = { sheetName: "Accounts", tableName: "Cellar_Accounts", previousTableName: "Pane_Accounts", legacyTableName: "PaneAccounts", columns: ACCOUNT_COLUMNS };
export const BALANCE_HISTORY_SHEET: SheetSpec = { sheetName: "Balance History", tableName: "Cellar_BalanceHistory", previousTableName: "Pane_BalanceHistory", legacyTableName: "PaneBalanceHistory", columns: BALANCE_HISTORY_COLUMNS };
export const HOLDINGS_SHEET: SheetSpec = { sheetName: "Holdings", tableName: "Cellar_Holdings", previousTableName: "Pane_Holdings", legacyTableName: "PaneHoldings", columns: HOLDING_COLUMNS, prune: true };
export const TRANSACTIONS_SHEET: SheetSpec = { sheetName: "Transactions", tableName: "Cellar_Transactions", previousTableName: "Pane_Transactions", legacyTableName: "PaneTransactions", columns: TRANSACTION_COLUMNS };
export const INVESTMENT_TRANSACTIONS_SHEET: SheetSpec = {
  sheetName: "Investment Transactions",
  tableName: "Cellar_InvestmentTransactions", previousTableName: "Pane_InvestmentTransactions",
  legacyTableName: "PaneInvestmentTransactions",
  columns: INVESTMENT_TRANSACTION_COLUMNS,
  headerNote: { header: "Date", text: INVESTMENT_TRANSACTIONS_NOTE },
};

/** Raw export keys that headed the pre-PRI-643 sheets. Their presence in a header row means the old layout (D4). */
export const OLD_LAYOUT_HEADERS: readonly string[] = ["postedDate", "balanceId", "institutionName", "accountType", "accountId", "pulledAt"];

const DAY_MS = 86_400_000;
/** Excel's serial day 0 is 1899-12-30: this is 1970-01-01. */
const EPOCH_SERIAL = 25569;

/** D5: a calendar date ("2026-09-01") as an Excel serial number, with no time zone involved. */
export function dateSerial(ymd: unknown): number | "" {
  const m = typeof ymd === "string" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd) : null;
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) / DAY_MS + EPOCH_SERIAL : "";
}

/** D5: a UTC ISO date-time as an Excel serial number showing the user's local wall-clock time. */
export function dateTimeSerial(iso: unknown): number | "" {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return "";
  const d = new Date(t);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / DAY_MS + EPOCH_SERIAL;
}

/** A text cell is always a string; money is a finite number or empty; dates are serial numbers or empty. Nothing else is written. */
export function toCell(column: Column, value: unknown): Cell {
  switch (column.kind) {
    case "money":
    case "quantity":
      return typeof value === "number" && Number.isFinite(value) ? value : "";
    case "date":
      return dateSerial(value);
    case "datetime":
      return dateTimeSerial(value);
    default:
      return typeof value === "string" ? value : value == null ? "" : String(value);
  }
}

export function toMatrix(columns: readonly Column[], rows: readonly ApiRow[], accounts: AccountLookup = new Map()): Cell[][] {
  return rows.map((row) => columns.map((c) => toCell(c, c.value(row, accounts))));
}

export function accountLookup(accounts: readonly ApiRow[]): AccountLookup {
  return new Map(accounts.map((a) => [String(a.id), a]));
}

/** Pending items are not written (layout spec): a row appears on the refresh after it posts, under the same ID. */
export function isPosted(txn: ApiRow): boolean {
  return String(txn.status ?? "").toLowerCase() === "posted" && dateSerial(txn.postedDate) !== "";
}

export function transactionRows(txns: readonly ApiRow[], accounts: readonly ApiRow[]): Cell[][] {
  return toMatrix(TRANSACTION_COLUMNS, txns.filter(isPosted), accountLookup(accounts));
}

/** Investment transactions in any status: the row key is stable, so a pending row is updated when it posts. */
export function investmentTransactionRows(txns: readonly ApiRow[], accounts: readonly ApiRow[]): Cell[][] {
  return toMatrix(INVESTMENT_TRANSACTION_COLUMNS, txns.filter((t) => t.isInvestment === true), accountLookup(accounts));
}

export function holdingRows(holdings: readonly ApiRow[], accounts: readonly ApiRow[], lots: readonly ApiRow[] = []): Cell[][] {
  return toMatrix(HOLDING_COLUMNS, withBasis(holdings, lots), accountLookup(accounts));
}

/** A lot's basis: the broker's cost basis, else quantity x purchase price (marked), else unknown. */
export function lotBasis(lot: ApiRow): { value: number; derived: boolean } | null {
  const reported = num(lot.costBasis);
  if (reported !== undefined) return { value: reported, derived: false };
  const q = num(lot.quantity);
  const p = num(lot.purchasedPrice);
  return q !== undefined && p !== undefined ? { value: q * p, derived: true } : null;
}

/**
 * Computed client-side (the server cannot read lots). Lots first; if any one lot has no basis the position gets no
 * basis at all, since a partial sum would read as a real figure. Akoya's holding carries no purchase price, so
 * there is no units x price fallback at position level: no lots means blank. Gain/loss is market value less basis.
 */
export function withBasis(holdings: readonly ApiRow[], lots: readonly ApiRow[]): ApiRow[] {
  const byHolding = new Map<string, ApiRow[]>();
  for (const l of lots) byHolding.set(String(l.holdingId), [...(byHolding.get(String(l.holdingId)) ?? []), l]);
  return holdings.map((h) => {
    const mine = byHolding.get(String(h.id)) ?? [];
    const bases = mine.map(lotBasis);
    if (mine.length === 0 || bases.some((b) => b === null)) return h;
    const basis = bases.reduce((a, b) => a + b!.value, 0);
    const out: Record<string, unknown> = { ...h, costBasis: basis, basisSource: bases.some((b) => b!.derived) ? "Lots (shares x price)" : "Lots" };
    const mv = num(h.marketValue) ?? (holdingPrice(h) && num(h.units) !== undefined ? holdingPrice(h)!.price * num(h.units)! : undefined);
    if (mv !== undefined) {
      out.gainLoss = mv - basis;
      if (basis !== 0) out.gainLossPct = `${(((mv - basis) / Math.abs(basis)) * 100).toFixed(2)}%`;
    }
    return out;
  });
}

/** Long when held more than one year (calendar), else Short. Derived from the purchase date, not from the broker. */
export function lotTerm(purchaseDate: unknown, today: Date = new Date()): "Long" | "Short" | undefined {
  const m = typeof purchaseDate === "string" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(purchaseDate) : null;
  if (!m) return undefined;
  const anniversary = Date.UTC(+m[1]! + 1, +m[2]! - 1, +m[3]!);
  return Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) > anniversary ? "Long" : "Short";
}

export const TAX_LOTS_NOTE = "Term is derived from the purchase date (held more than one year is Long), not from the broker. Cost basis comes from the broker; when it is missing, Cellar shows quantity x purchase price instead and says so in Basis source.";

/** One row per lot (research §7). Lots are replaced per refresh, so the sheet is a snapshot. */
export const TAX_LOT_COLUMNS: readonly Column[] = [
  col("Account", "text", 200, accountName),
  col("Ticker", "text", 70, field("symbol")),
  col("Name", "text", 220, field("holdingName")),
  col("Purchase date", "date", 100, field("originalPurchaseDate")),
  col("Term", "text", 60, field("term")),
  col("Quantity", "quantity", 90, field("quantity")),
  col("Purchase price", "money", 100, field("purchasedPrice")),
  col("Cost basis", "money", 100, (row) => lotBasis(row)?.value),
  col("Basis source", "text", 120, (row) => {
    const b = lotBasis(row);
    return b ? (b.derived ? "Shares x price" : "Broker") : undefined;
  }),
  col("Current value", "money", 110, field("currentValue")),
  col("Gain/loss", "money", 100, (row) => {
    const b = lotBasis(row);
    const v = num(row.currentValue);
    return b && v !== undefined ? v - b.value : undefined;
  }),
  col("Position type", "text", 100, field("positionType")),
  col("Lot ID", "text", 110, field("id"), true),
  col("Holding ID", "text", 110, field("holdingId")),
  col("Account ID", "text", 110, field("accountId")),
];

export const TAX_LOTS_SHEET: SheetSpec = {
  sheetName: "Tax Lots",
  tableName: "Cellar_TaxLots", previousTableName: "Pane_TaxLots",
  legacyTableName: "PaneTaxLots",
  columns: TAX_LOT_COLUMNS,
  prune: true,
  headerNote: { header: "Term", text: TAX_LOTS_NOTE },
};

/** Lots joined to their position for the account, ticker and name. A lot whose position is not among `holdings` is dropped. */
export function taxLotRows(lots: readonly ApiRow[], holdings: readonly ApiRow[], accounts: readonly ApiRow[], today: Date = new Date()): Cell[][] {
  const byId = new Map(holdings.map((h) => [String(h.id), h]));
  const joined = lots.flatMap((l) => {
    const h = byId.get(String(l.holdingId));
    return h ? [{ ...l, accountId: h.accountId, symbol: h.symbol, holdingName: text(h.holdingName) ?? text(h.description), term: lotTerm(l.originalPurchaseDate, today) }] : [];
  });
  return toMatrix(TAX_LOT_COLUMNS, joined, accountLookup(accounts));
}

export function balanceRows(balances: readonly ApiRow[], accounts: readonly ApiRow[]): Cell[][] {
  return toMatrix(BALANCE_HISTORY_COLUMNS, balances, accountLookup(accounts));
}

/** Accounts joined with their latest balance. The balances route is history: several rows per account. */
export function joinBalances(accounts: readonly ApiRow[], balances: readonly ApiRow[]): ApiRow[] {
  const latest = new Map<string, ApiRow>();
  for (const b of balances) {
    const key = String(b.accountId);
    const prev = latest.get(key);
    if (!prev || String(b.pulledAt ?? "") >= String(prev.pulledAt ?? "")) latest.set(key, b);
  }
  return accounts.map((a) => {
    const b = latest.get(String(a.id));
    return { ...a, current: b?.current, available: b?.available, asOf: b?.pulledAt };
  });
}

/** Balance history rows for the chosen accounts only. */
export function historyFor(accounts: readonly ApiRow[], balances: readonly ApiRow[]): ApiRow[] {
  const ids = new Set(accounts.map((a) => String(a.id)));
  return balances.filter((b) => ids.has(String(b.accountId)));
}

/**
 * Splits fresh rows against the IDs already in the sheet: rows whose ID is present are updated in place,
 * the rest are appended. A row is never added twice, in the sheet or within `rows` (the last one wins).
 */
export function planUpsert(existingIds: readonly string[], rows: readonly Cell[][], keyIndex = 0): { updates: [number, Cell[]][]; appends: Cell[][] } {
  const at = new Map<string, number>();
  existingIds.forEach((id, i) => {
    if (id !== "" && !at.has(id)) at.set(id, i);
  });
  const updates = new Map<number, Cell[]>();
  const appends: Cell[][] = [];
  const appendAt = new Map<string, number>();
  for (const row of rows) {
    const id = String(row[keyIndex]);
    const hit = at.get(id);
    if (hit !== undefined) updates.set(hit, row);
    else if (appendAt.has(id)) appends[appendAt.get(id)!] = row;
    else {
      appendAt.set(id, appends.length);
      appends.push(row);
    }
  }
  return { updates: [...updates.entries()], appends };
}
