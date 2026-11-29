"use client";
// Opening sealed records in the browser (user-key-design §5.1). Each record is bound to its tenant, table
// and row id inside the ciphertext, and openRecord refuses a mismatch, so the server cannot relocate or
// swap rows. A record that fails to open is counted and skipped; it never shows partial data.
import { openRecord, type Fields, type Unlocked } from "@pane/unseal";
import { fromBase64 } from "./encoding.ts";
import { num } from "../records/models.ts";

export interface SealedRow {
  id: string;
  sealed: string;
}

export interface OpenedAccount {
  name: string | null;
  mask: string | null;
  /** Latest balances as the bank last reported them; decimal strings in the record, numbers here. */
  balanceCurrent: number | null;
  balanceAvailable: number | null;
}

/** One sealed row, bound to the tenant, table and id it was fetched as. Throws UnsealError on any mismatch or tampering. */
export function openRow(unlocked: Unlocked, table: string, id: string, sealed: Uint8Array): Fields {
  return openRecord(unlocked.keyring, sealed, { tenant: unlocked.tenant, table, id });
}

export interface OpenedAccounts {
  byId: Map<string, OpenedAccount>;
  failed: number;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

export function openAccounts(unlocked: Unlocked, rows: readonly SealedRow[]): OpenedAccounts {
  const byId = new Map<string, OpenedAccount>();
  let failed = 0;
  for (const row of rows) {
    try {
      const f = openRow(unlocked, "accounts", row.id, fromBase64(row.sealed));
      byId.set(row.id, { name: str(f.name), mask: str(f.mask), balanceCurrent: num(f.balance_current), balanceAvailable: num(f.balance_available) });
    } catch {
      failed++;
    }
  }
  return { byId, failed };
}
