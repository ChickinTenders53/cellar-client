"use client";
// The client-side record cache. Opened records live in this module's memory for the life of the tab and
// nowhere else: not localStorage, sessionStorage, IndexedDB, a cookie or a URL (Frontend rule 3). A reload,
// a sign-out or a different tenant empties it. Sealed rows are fetched by `seq` so a refresh reads only what
// changed; a row that changed comes back at a new seq and replaces the old one by id.
//
// Rows deleted on the server never reappear in a seq read. A category or override deleted by a client is
// carried by a tombstone, which this cache reads and applies (a row survives unless a tombstone for its id
// has a later seq). Everything else (a disconnect) is caught by a full reload once the cache is older than
// MAX_AGE_MS and whenever the caller asks (`force`).
import type { Unlocked } from "@pane/unseal";
import { openRow } from "../keys/records.ts";
import { toAccount, toBalance, toCategory, toOverride, toTransaction, type Account, type BalanceSnapshot, type Category, type Override, type Transaction } from "./models.ts";
import { readSealed, readTombstones, TBL_CATEGORIES, TBL_OVERRIDES, type FetchLike, type SealedTable } from "./sealed-api.ts";
import type { FrameRow, Tombstone } from "@pane/excel-addin";

export const MAX_AGE_MS = 5 * 60_000;
/** The API's per-tenant limit on /v1/sealed reads in flight (apps/api/src/export/limits.ts, tenantConcurrent). */
export const MAX_CONCURRENT_READS = 2;

export interface RecordSnapshot {
  transactions: Transaction[];
  categories: Category[];
  /** One per hand-categorized transaction, keyed in the app by `transactionId`. */
  overrides: Override[];
  balances: BalanceSnapshot[];
  accounts: Account[];
  /** Rows that did not open (tampered, relocated, or sealed to a key this device does not hold). They are never shown. */
  failed: number;
}

const STORE_TABLE = { transactions: "transactions", categories: "categories", overrides: "transaction_overrides", balances: "account_balances", accounts: "accounts" } as const;

export interface RecordCache {
  load(unlocked: Unlocked, opts?: { force?: boolean }): Promise<RecordSnapshot>;
  clear(): void;
}

export function createRecordCache(fetchFn: FetchLike, now: () => number = () => Date.now()): RecordCache {
  let tenant: string | null = null;
  let loadedAt = 0;
  let tx = new Map<string, Transaction>();
  let cats = new Map<string, Category>();
  let ovr = new Map<string, Override>();
  let bals = new Map<string, BalanceSnapshot>();
  let accts = new Map<string, Account>();
  const cursors: Record<SealedTable, string> = { accounts: "0", transactions: "0", categories: "0", overrides: "0", balances: "0" };
  // Tombstones are read from this cursor, like every table, so a refresh fetches only the new ones. It resets with the
  // rest of the cache (forced, other tenant, or older than MAX_AGE_MS), which re-reads them all.
  let tombstoneCursor = "0";
  // Ids (table-qualified) of rows that did not open; a row that later opens leaves the set.
  const failed = new Set<string>();
  // The read in progress and what it was asked for.
  let inflight: { key: string; promise: Promise<RecordSnapshot> } | null = null;

  const reset = () => {
    tx = new Map();
    cats = new Map();
    ovr = new Map();
    tombstoneCursor = "0";
    bals = new Map();
    accts = new Map();
    for (const k of Object.keys(cursors) as SealedTable[]) cursors[k] = "0";
    failed.clear();
    tenant = null;
    loadedAt = 0;
  };

  function absorb<T>(unlocked: Unlocked, table: SealedTable, sealedTable: string, into: Map<string, T>, rows: FrameRow[], make: (id: string, seq: string, f: ReturnType<typeof openRow>, meta: FrameRow["meta"]) => T) {
    for (const r of rows) {
      try {
        into.set(r.id, make(r.id, r.seq, openRow(unlocked, sealedTable, r.id, r.sealed), r.meta));
        failed.delete(`${table}:${r.id}`);
      } catch {
        into.delete(r.id);
        failed.add(`${table}:${r.id}`);
      }
      if (BigInt(r.seq) > BigInt(cursors[table])) cursors[table] = r.seq;
    }
  }

  async function run(unlocked: Unlocked, force: boolean): Promise<RecordSnapshot> {
    if (force || tenant !== unlocked.tenant || now() - loadedAt > MAX_AGE_MS) reset();
    tenant = unlocked.tenant;
    // GET /v1/sealed allows a tenant two reads in flight (EXPORT_LIMITS.tenantConcurrent); a third is a 429. Two workers
    // share the six reads, so the load never exceeds that.
    const reads: Array<() => Promise<unknown>> = [
      () => readSealed(fetchFn, "transactions", cursors.transactions),
      () => readSealed(fetchFn, "categories", cursors.categories),
      () => readSealed(fetchFn, "overrides", cursors.overrides),
      () => readSealed(fetchFn, "balances", cursors.balances),
      () => readSealed(fetchFn, "accounts", cursors.accounts),
      () => readTombstones(fetchFn, tombstoneCursor),
    ];
    const results: unknown[] = new Array(reads.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: MAX_CONCURRENT_READS }, async () => {
        while (next < reads.length) {
          const i = next++;
          results[i] = await reads[i]!();
        }
      }),
    );
    const [t, c, o, b, a, tomb] = results as [FrameRow[], FrameRow[], FrameRow[], FrameRow[], FrameRow[], Tombstone[]];
    absorb(unlocked, "transactions", STORE_TABLE.transactions, tx, t, (id, seq, f, m) => toTransaction(id, seq, f, m));
    absorb(unlocked, "categories", STORE_TABLE.categories, cats, c, (id, seq, f) => toCategory(id, seq, f));
    absorb(unlocked, "overrides", STORE_TABLE.overrides, ovr, o, (id, seq, f) => toOverride(id, seq, f));
    absorb(unlocked, "balances", STORE_TABLE.balances, bals, b, (id, seq, f, m) => toBalance(id, seq, f, m));
    absorb(unlocked, "accounts", STORE_TABLE.accounts, accts, a, (id, seq, f, m) => toAccount(id, seq, f, m));
    // A tombstone removes the row it names unless the row was written again after it (a later seq).
    for (const d of tomb) {
      const map = d.tbl === TBL_CATEGORIES ? cats : d.tbl === TBL_OVERRIDES ? ovr : null;
      const row = map?.get(d.id);
      if (row && BigInt(row.seq) < BigInt(d.seq)) map!.delete(d.id);
      if (BigInt(d.seq) > BigInt(tombstoneCursor)) tombstoneCursor = d.seq;
    }
    loadedAt = now();
    return {
      transactions: [...tx.values()],
      categories: [...cats.values()].sort((a, z) => (BigInt(a.seq) < BigInt(z.seq) ? -1 : 1)),
      overrides: [...ovr.values()],
      balances: [...bals.values()],
      accounts: [...accts.values()],
      failed: failed.size,
    };
  }

  return {
    load(unlocked, opts = {}) {
      // One read at a time. Two components mounting together share it, but only for the same tenant and
      // only when the new call is not forced: a forced call must see the server as it is after the read
      // already in flight, so it waits for that read and then starts its own.
      const force = opts.force === true;
      const key = unlocked.tenant;
      const current = inflight;
      if (current && current.key === key && !force) return current.promise;
      const start = current ? current.promise.catch(() => undefined).then(() => run(unlocked, force)) : run(unlocked, force);
      const entry: { key: string; promise: Promise<RecordSnapshot> } = {
        key,
        promise: start.finally(() => {
          if (inflight === entry) inflight = null;
        }),
      };
      inflight = entry;
      return entry.promise;
    },
    clear: reset,
  };
}

/** The tab's cache. Browser code only; tests build their own with `createRecordCache`. */
let shared: RecordCache | null = null;
export function sharedRecordCache(): RecordCache {
  shared ??= createRecordCache((input, init) => fetch(input, init));
  return shared;
}
