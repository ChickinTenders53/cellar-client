// Opened sealed records -> the row shapes the sheets already read (model.ts), so the writer, the columns and the
// sheet layout are unchanged (part F). A record is the opened fields (from the sealed bytes, bound to tenant, table
// and id by the opener) plus the plaintext metadata the server returned beside it. Field names are the ones the
// worker seals (apps/api/src/worker/upsert.ts). A value of the wrong type becomes undefined, never a guess.

import type { MetaValue } from "./frame.ts";
import type { ApiRow } from "./model.ts";
import type { TransactionQuery } from "./api.ts";

export interface OpenedRecord {
  /** The row uuid the record was fetched under; it is also the sheet's ID column. */
  id: string;
  /** The record's seq as a decimal string, when it was fetched with one. */
  seq?: string;
  fields: Readonly<Record<string, unknown>>;
  meta: Readonly<Record<string, MetaValue>>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
/** Amounts are numbers on transactions and decimal strings on balances. */
const num = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return undefined;
};

export function accountRecordRow(r: OpenedRecord): ApiRow {
  return {
    id: r.id,
    name: str(r.fields.name),
    mask: str(r.fields.mask),
    accountType: str(r.meta.account_type),
    connectionId: str(r.meta.connection_id),
    institutionName: str(r.meta.institution_name),
    current: num(r.fields.balance_current),
    available: num(r.fields.balance_available),
    asOf: str(r.meta.balance_as_of),
  };
}

export function balanceRecordRow(r: OpenedRecord): ApiRow {
  return {
    balanceId: r.id,
    accountId: str(r.meta.account_id),
    pulledAt: str(r.meta.pulled_at),
    current: num(r.fields.balance_current),
    available: num(r.fields.balance_available),
  };
}

export function transactionRecordRow(r: OpenedRecord): ApiRow {
  return {
    id: r.id,
    accountId: str(r.meta.account_id),
    status: str(r.meta.status),
    // The bank's posted date, else when it happened. A transaction with neither has no date and is not written.
    postedDate: str(r.fields.posted_at),
    transactedDate: str(r.fields.transacted_at),
    description: str(r.fields.description) ?? str(r.fields.merchant),
    // The two fields the categorizer matches on, as sealed (the web app matches the same text).
    merchant: str(r.fields.merchant),
    rawDescription: str(r.fields.description),
    amount: num(r.fields.amount),
    // The worker seals the ten investment keys (null when absent) on investment transactions only, so a present key marks one.
    isInvestment: "units" in r.fields,
    transactionType: str(r.fields.transactionType),
    symbol: str(r.fields.symbol),
    securityId: str(r.fields.securityId),
    securityIdType: str(r.fields.securityIdType),
    units: num(r.fields.units),
    unitPrice: num(r.fields.unitPrice),
    fees: num(r.fields.fees),
    commission: num(r.fields.commission),
    incomeType: str(r.fields.incomeType),
    subAccountSec: str(r.fields.subAccountSec),
  };
}

/**
 * The server cannot filter by date or account (it never sees them in the clear), so the From/To dates and the
 * account choice are applied here, on opened rows. Dates compare as "YYYY-MM-DD" prefixes, inclusive, like the
 * old route. A row with no date is kept only when no date bound is set.
 */
export function inRange(txns: readonly ApiRow[], q: TransactionQuery, accountIds?: ReadonlySet<string>): ApiRow[] {
  return txns.filter((t) => {
    if (accountIds && !accountIds.has(String(t.accountId))) return false;
    if (q.accountId && String(t.accountId) !== q.accountId) return false;
    if (!q.from && !q.to) return true;
    const day = typeof t.postedDate === "string" ? t.postedDate.slice(0, 10) : "";
    if (day === "") return false;
    return (!q.from || day >= q.from) && (!q.to || day <= q.to);
  });
}

const HOLDING_TEXT = ["securityId", "securityIdType", "symbol", "holdingName", "description", "holdingType", "currencyCode", "currentUnitPriceDate"] as const;

/** A position. Text stays text (T-CLIENT-2 is enforced again at write time); a number of the wrong type is blank. */
export function holdingRecordRow(r: OpenedRecord): ApiRow {
  const row: Record<string, unknown> = { id: r.id, accountId: str(r.meta.account_id) };
  for (const k of HOLDING_TEXT) row[k] = str(r.fields[k]);
  for (const k of ["units", "currentUnitPrice", "marketValue"] as const) row[k] = typeof r.fields[k] === "number" && Number.isFinite(r.fields[k]) ? r.fields[k] : undefined; // parseHolding seals numbers only
  return row;
}

/**
 * Applies records and tombstones for one table per (table, id): the highest seq wins. A record survives unless a
 * tombstone for its id carries a later seq (a row deleted and re-created has a later record, so it stays).
 */
export function liveRecords<T extends { id: string; seq?: string }>(records: readonly T[], tombstones: readonly { id: string; seq: string; tbl: number }[], tbl: number): T[] {
  const gone = new Map<string, bigint>();
  for (const t of tombstones) {
    if (t.tbl !== tbl) continue;
    const seq = BigInt(t.seq);
    if (seq > (gone.get(t.id) ?? -1n)) gone.set(t.id, seq);
  }
  const best = new Map<string, T>();
  for (const r of records) {
    const prev = best.get(r.id);
    if (!prev || BigInt(r.seq ?? "0") >= BigInt(prev.seq ?? "0")) best.set(r.id, r);
  }
  return [...best.values()].filter((r) => {
    const t = gone.get(r.id);
    return t === undefined || BigInt(r.seq ?? "0") > t;
  });
}

/** `tbl` of holdings in the tombstone frame. */
export const TOMBSTONE_TBL_HOLDINGS = 5;

/** `tbl` of tax lots in the tombstone frame. */
export const TOMBSTONE_TBL_TAX_LOTS = 6;

/** One lot. The worker seals six keys (null when the broker sent nothing); a value of the wrong type is blank. */
export function taxLotRecordRow(r: OpenedRecord): ApiRow {
  const row: Record<string, unknown> = { id: r.id, holdingId: str(r.meta.holding_id) };
  for (const k of ["originalPurchaseDate", "positionType"] as const) row[k] = str(r.fields[k]);
  for (const k of ["quantity", "purchasedPrice", "costBasis", "currentValue"] as const) row[k] = typeof r.fields[k] === "number" && Number.isFinite(r.fields[k]) ? r.fields[k] : undefined;
  return row;
}

/** `tbl` of categories in the tombstone frame. */
export const TOMBSTONE_TBL_CATEGORIES = 4;

/** `tbl` of overrides in the tombstone frame; an override's row id is its transaction id. */
export const TOMBSTONE_TBL_OVERRIDES = 7;

/** A rule row, in the shape `rulesFrom` reads (the same field names the web app opens). */
export function categoryRecordRow(r: OpenedRecord): { id: string; seq: string; name: string | null; pattern: string | null; caseSensitive: boolean; priority: number | null } {
  const p = r.fields.priority;
  return { id: r.id, seq: r.seq ?? "0", name: str(r.fields.name) ?? null, pattern: str(r.fields.pattern) ?? null, caseSensitive: r.fields.case_sensitive === true, priority: typeof p === "number" && Number.isInteger(p) ? p : null };
}

/** One hand-made category per transaction. A value that is neither a category id nor null is rejected, never guessed. */
export function overrideRecordRow(r: OpenedRecord): { transactionId: string; categoryId: string | null } | null {
  const c = r.fields.category_id;
  if (c !== null && (typeof c !== "string" || c === "")) return null;
  return { transactionId: r.id, categoryId: c };
}
