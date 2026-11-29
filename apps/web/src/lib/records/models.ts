"use client";
// The opened shape of each sealed table, read defensively: a field of the wrong type is null, never a guess.
// Field names are the ones the worker seals (apps/api/src/worker/upsert.ts); categories and overrides are
// the records this app seals itself (PRI-811 design memo, sections 3 and 4).
import type { Fields } from "@pane/unseal";
import type { FrameRow } from "@pane/excel-addin";

/** The plaintext metadata the server returns beside each sealed row (frame v2). */
type Meta = FrameRow["meta"];

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** Amounts are numbers on transactions and decimal strings on balances; anything else is unknown. */
export const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
};

const metaStr = (m: Meta, k: string): string | null => {
  const v = m[k];
  return typeof v === "string" && v !== "" ? v : null;
};

export type TxStatus = "pending" | "posted";

export interface Transaction {
  id: string;
  seq: string;
  /** From the frame metadata, not the sealed record. */
  accountId: string | null;
  /** From the frame metadata; null when the server sent anything but pending or posted. */
  status: TxStatus | null;
  /** The bank's own id for the transaction. */
  providerTxId: string | null;
  amount: number | null;
  currency: string | null;
  /** ISO date or timestamp as the bank sent it. */
  postedAt: string | null;
  transactedAt: string | null;
  description: string | null;
  merchant: string | null;
}

export function toTransaction(id: string, seq: string, f: Fields, meta: Meta = {}): Transaction {
  const status = metaStr(meta, "status");
  return {
    id,
    seq,
    accountId: metaStr(meta, "account_id"),
    status: status === "pending" || status === "posted" ? status : null,
    providerTxId: str(f.provider_tx_id),
    amount: num(f.amount),
    currency: str(f.currency),
    postedAt: str(f.posted_at),
    transactedAt: str(f.transacted_at),
    description: str(f.description),
    merchant: str(f.merchant),
  };
}

export interface Category {
  id: string;
  seq: string;
  name: string | null;
  pattern: string | null;
  caseSensitive: boolean;
  /** From the sealed record (the server holds no priority): higher wins. Null when the record carries none. */
  priority: number | null;
}

export function toCategory(id: string, seq: string, f: Fields): Category {
  const p = f.priority;
  return { id, seq, name: str(f.name), pattern: str(f.pattern), caseSensitive: f.case_sensitive === true, priority: typeof p === "number" && Number.isInteger(p) ? p : null };
}

/** A hand-made category for one transaction. `categoryId` null means "uncategorized, ignore the rules". */
export interface Override {
  /** The transaction id: one override per transaction, and the row id it is sealed and stored under. */
  transactionId: string;
  seq: string;
  categoryId: string | null;
}

/** Throws on a record that is neither a category id nor null, so the cache counts it as unopened instead of guessing. */
export function toOverride(transactionId: string, seq: string, f: Fields): Override {
  const c = f.category_id;
  if (c !== null && (typeof c !== "string" || c === "")) throw new Error("bad_override");
  return { transactionId, seq, categoryId: c };
}

export interface BalanceSnapshot {
  id: string;
  seq: string;
  /** From the frame metadata. */
  accountId: string | null;
  /** ISO timestamp the balance was pulled, from the frame metadata. */
  pulledAt: string | null;
  current: number | null;
  available: number | null;
}

export function toBalance(id: string, seq: string, f: Fields, meta: Meta = {}): BalanceSnapshot {
  return { id, seq, accountId: metaStr(meta, "account_id"), pulledAt: metaStr(meta, "pulled_at"), current: num(f.balance_current), available: num(f.balance_available) };
}

export interface Account {
  id: string;
  seq: string;
  name: string | null;
  mask: string | null;
  accountType: string | null;
  institution: string | null;
}

export function toAccount(id: string, seq: string, f: Fields, meta: Meta = {}): Account {
  return { id, seq, name: str(f.name), mask: str(f.mask), accountType: metaStr(meta, "account_type"), institution: metaStr(meta, "institution_name") };
}

/** The date a transaction is shown and sorted under: posted, else transacted. Null sorts last. */
export const txDate = (t: Transaction): string | null => t.postedAt ?? t.transactedAt;
