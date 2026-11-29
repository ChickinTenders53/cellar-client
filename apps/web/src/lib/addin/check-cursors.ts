// Check cursors for fill while open (PRI-1720 plan §4, PRI-1724). A check reads each sealed table after the highest seq
// this runtime has seen: 7 tables and the tombstones, 8 sequential requests, each normally an empty page. The cursors
// live in memory only; nothing is persisted. The first fill after the workbook opens is always a full read.
import type { SealedTable, createSealedClient } from "@pane/excel-addin";

type SealedClient = ReturnType<typeof createSealedClient>;

export const CHECK_ORDER = ["accounts", "balances", "transactions", "holdings", "tax_lots", "categories", "overrides", "tombstones"] as const;
export type CursorKey = (typeof CHECK_ORDER)[number];
type Seqs = Record<CursorKey, string>;

const ZERO = (): Seqs => ({ accounts: "0", balances: "0", transactions: "0", holdings: "0", tax_lots: "0", categories: "0", overrides: "0", tombstones: "0" });
const higher = (a: string, b: string) => (BigInt(b) > BigInt(a) ? b : a);

export interface Cursors {
  /** True once a fill has finished writing; until then a check has nothing to compare with and asks for a full fill. */
  ready(): boolean;
  /** Reads each table after its cursor. True as soon as any rows come back (the rest are not read: a full fill follows). */
  hasNew(sealed: SealedClient, token: string): Promise<boolean>;
  /**
   * A client that notes the highest seq each full read returned. The cursors move only on `commit()`, which the caller
   * runs after every sheet was written; a failed fill leaves them where they were, so the next check fills in full.
   */
  track(sealed: SealedClient): { client: SealedClient; commit(): void };
  /** Forget everything (sign-out, stop). */
  reset(): void;
}

export function createCursors(): Cursors {
  let seen = ZERO();
  let ready = false;
  return {
    ready: () => ready,
    async hasNew(sealed, token) {
      if (!ready) return true;
      for (const key of CHECK_ORDER) {
        const rows = key === "tombstones" ? await sealed.readTombstones(token, seen.tombstones) : await sealed.readSealed(token, key as SealedTable, seen[key]);
        if (rows.length > 0) return true;
      }
      return false;
    },
    track(sealed) {
      const observed: Partial<Seqs> = {};
      const note = (key: CursorKey, rows: readonly { seq: string }[]) => {
        for (const r of rows) observed[key] = observed[key] === undefined ? r.seq : higher(observed[key]!, r.seq);
      };
      const client: SealedClient = {
        ...sealed,
        readSealed: async (token, table, after) => {
          const rows = await sealed.readSealed(token, table, after);
          // Only a read from the start tells what the highest seq is; a partial read would leave the cursor short or wrong.
          if (after === undefined || after === "0") note(table, rows);
          return rows;
        },
        readTombstones: async (token, after) => {
          const rows = await sealed.readTombstones(token, after);
          if (after === undefined || after === "0") note("tombstones", rows);
          return rows;
        },
      };
      return {
        client,
        commit() {
          for (const key of CHECK_ORDER) if (observed[key] !== undefined) seen[key] = higher(seen[key], observed[key]!);
          ready = true;
        },
      };
    },
    reset() {
      seen = ZERO();
      ready = false;
    },
  };
}
