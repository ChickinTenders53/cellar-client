"use client"; // opens sealed records with @pane/unseal, which the T-SEAL-1 lint allows only in client modules
// The Fill pipeline (moved out of the task pane's `refresh()`, PRI-1722; the logic is unchanged). The Fill button and
// fill on open both call `fill()`, so there is one read, open and write path. One fill runs at a time (`singleFlight`).
// Nothing here logs or returns cell content: errors carry the Office code and API location only.
import type { Preempt } from "./idle-gate.ts";
import {
  ACCOUNT_COLUMNS,
  ACCOUNTS_SHEET,
  BALANCE_HISTORY_SHEET,
  HOLDINGS_SHEET,
  INVESTMENT_TRANSACTIONS_SHEET,
  TAX_LOTS_SHEET,
  TOMBSTONE_TBL_CATEGORIES,
  TOMBSTONE_TBL_HOLDINGS,
  TOMBSTONE_TBL_OVERRIDES,
  TOMBSTONE_TBL_TAX_LOTS,
  TRANSACTIONS_SHEET,
  accountRecordRow,
  balanceRecordRow,
  balanceRows,
  buildTransactionQuery,
  categoryRecordRow,
  describeWriteFailure,
  historyFor,
  holdingRecordRow,
  holdingRows,
  inRange,
  investmentTransactionRows,
  joinBalances,
  liveRecords,
  overrideRecordRow,
  reconcileSelection,
  taxLotRecordRow,
  taxLotRows,
  toMatrix,
  transactionRecordRow,
  transactionRows,
  upsertTable,
  writeFailureCopy,
  type ApiRow,
  type ExcelContext,
  type SheetPlan,
  type StoredSelection,
  type WriteCounts,
  type WriteFailure,
  type createSealedClient,
} from "@pane/excel-addin";
import type { Unlocked } from "@pane/unseal";
import { withPaneCategory } from "./pane-category.ts";
import { readOpened } from "./unlock.ts";
import { WriteDeferred } from "./idle-gate.ts";

type SealedClient = ReturnType<typeof createSealedClient>;

/** `Excel.run`, as the task pane has it. */
export type ExcelRun = <T>(cb: (ctx: ExcelContext) => Promise<T>) => Promise<T>;

/** Writes the planned sheets in order inside one Excel run. */
export type WriteSheets = (plans: SheetPlan[]) => Promise<WriteCounts[]>;

export const writeWith =
  (run: ExcelRun): WriteSheets =>
  (plans) =>
    run(async (ctx) => {
      const counts: WriteCounts[] = [];
      for (const plan of plans) counts.push(await upsertTable(ctx, plan));
      return counts;
    });

const ALL_SHEETS = [ACCOUNTS_SHEET, BALANCE_HISTORY_SHEET, TRANSACTIONS_SHEET, INVESTMENT_TRANSACTIONS_SHEET, HOLDINGS_SHEET, TAX_LOTS_SHEET];

/** The Pane sheets' names, for the idle gate's change and selection events. */
export const PANE_SHEET_NAMES: readonly string[] = ALL_SHEETS.map((x) => x.sheetName);

/** Whether the workbook still has any Pane table. Read only: it never creates a sheet. */
export async function hasPaneTables(run: ExcelRun): Promise<boolean> {
  return run(async (ctx) => {
    const tables = ctx.workbook.tables;
    if (!tables) return false;
    tables.load?.("items/name");
    await ctx.sync();
    const names = (tables.items ?? []).map((t) => t.name);
    // Both prefixes: a workbook last refreshed before the Cellar rename (PRI-1739) still has Pane_* tables until its next refresh renames them.
    return ALL_SHEETS.some((s) => names.some((n) => n === s.legacyTableName || [s.tableName, s.previousTableName].some((prefix) => new RegExp(`^${prefix}\\d*$`).test(n))));
  });
}

/** Accounts and balances, fetched sealed and opened here. A record that does not open is counted, never shown. */
export async function loadSealedAccounts(sealed: SealedClient, token: string, unlocked: Unlocked) {
  const [a, b] = [await readOpened(sealed, token, unlocked, "accounts"), await readOpened(sealed, token, unlocked, "balances")];
  return { accounts: a.records.map(accountRecordRow), balances: b.records.map(balanceRecordRow), failed: a.failed + b.failed };
}

export interface FillDeps {
  sealed: SealedClient;
  token: string;
  unlocked: Unlocked;
  write: WriteSheets;
  /** The automatic path (PRI-1724): rows that already match are not written, so a fill that changed nothing writes nothing. */
  skipUnchanged?: boolean;
}

export interface FillQuery {
  /** The account choice as last saved (the pane's, or the workbook's); accounts never seen before are ticked. */
  previous: StoredSelection | null;
  /** Optional dates, `yyyy-mm-dd`, blank for none. */
  from: string;
  to: string;
}

interface Fresh {
  accounts: ApiRow[];
  selected: Set<string>;
}

/** `failure` is set when the write itself failed (Office code and location, or a layout refusal), never for a stop before the write. */
export type FillResult = (Fresh & { ok: true; counts: WriteCounts[]; skipped: number }) | (Fresh & { ok: false; notice: string; failure?: WriteFailure });

/** Throws ApiError / AddinKeyError from the reads, before anything is written. Everything after the reads returns a result. */
export async function fill(deps: FillDeps, query: FillQuery): Promise<FillResult> {
  const { sealed, token, unlocked, write, skipUnchanged } = deps;
  const plan = <T extends SheetPlan>(p: T): T => (skipUnchanged ? { ...p, skipUnchanged: true } : p);
  const fresh = await loadSealedAccounts(sealed, token, unlocked);
  const freshIds = fresh.accounts.map((a) => String(a.id));
  const nowSelected = reconcileSelection(query.previous, freshIds);
  const base: Fresh = { accounts: fresh.accounts, selected: nowSelected };
  const stop = (notice: string): FillResult => ({ ...base, ok: false, notice });
  if (nowSelected.size === 0) return stop("Choose at least one account.");
  const chosen = fresh.accounts.filter((a) => nowSelected.has(String(a.id)));
  // The server cannot filter by date or account (it never sees them in the clear), so it is done here on opened rows.
  const t = await readOpened(sealed, token, unlocked, "transactions");
  const txns = inRange(t.records.map(transactionRecordRow), buildTransactionQuery(query.from, query.to), new Set(chosen.map((a) => String(a.id))));
  const accountRows = toMatrix(ACCOUNT_COLUMNS, joinBalances(chosen, fresh.balances));
  // Names and institutions come from the full account list, so a row never loses its account to the selection.
  // Rules and overrides open like the other tables. If any record fails to open, the column would be wrong
  // (an override missing shows the rule's category), so nothing is written this time.
  const tombstones = await sealed.readTombstones(token);
  const c = await readOpened(sealed, token, unlocked, "categories");
  const o = await readOpened(sealed, token, unlocked, "overrides");
  const overrides = liveRecords(o.records, tombstones, TOMBSTONE_TBL_OVERRIDES).map(overrideRecordRow);
  if (c.failed > 0 || o.failed > 0 || overrides.includes(null)) return stop("Some category rules or overrides could not be opened, so nothing was written. Refresh again; if it keeps happening, check Categories in Cellar.");
  const categories = liveRecords(c.records, tombstones, TOMBSTONE_TBL_CATEGORIES).map(categoryRecordRow);
  const txnRows = transactionRows(withPaneCategory(txns, categories, overrides.flatMap((x) => (x ? [x] : []))), fresh.accounts);
  const investmentRows = investmentTransactionRows(txns, fresh.accounts);
  const historyRows = balanceRows(historyFor(chosen, fresh.balances), fresh.accounts);
  // Holdings are a snapshot: records and tombstones are applied per id, the highest seq winning. If any holding
  // failed to open, its row cannot be told from a sold one, so nothing is removed this time. Pruning follows the
  // account selection (intended): the sheet is a snapshot of the selected accounts, so deselecting one removes its rows.
  const h = await readOpened(sealed, token, unlocked, "holdings");
  const chosenIds = new Set(chosen.map((a) => String(a.id)));
  const held = liveRecords(h.records, tombstones, TOMBSTONE_TBL_HOLDINGS).map(holdingRecordRow).filter((r) => chosenIds.has(String(r.accountId)));
  // Lots are read the same way. A lot that failed to open leaves its position's basis unknown, so basis is only computed
  // when every lot opened; otherwise the basis columns are blank this time and nothing is pruned from Tax Lots.
  const l = await readOpened(sealed, token, unlocked, "tax_lots");
  const heldIds = new Set(held.map((r) => String(r.id)));
  const lots = liveRecords(l.records, tombstones, TOMBSTONE_TBL_TAX_LOTS).map(taxLotRecordRow).filter((r) => heldIds.has(String(r.holdingId)));
  const holdingCells = holdingRows(held, joinBalances(fresh.accounts, fresh.balances), l.failed === 0 ? lots : []);
  const lotCells = taxLotRows(lots, held, joinBalances(fresh.accounts, fresh.balances));
  const skipped = fresh.failed + t.failed + h.failed + l.failed;
  try {
    // Every sheet is upserted by its ID column, found by header: every sheet except Holdings only updates and appends, and a column the user added is kept (PRI-638).
    const counts = await write([
      plan({ ...ACCOUNTS_SHEET, rows: accountRows }),
      plan({ ...BALANCE_HISTORY_SHEET, rows: historyRows }),
      plan({ ...TRANSACTIONS_SHEET, rows: txnRows }),
      plan({ ...INVESTMENT_TRANSACTIONS_SHEET, rows: investmentRows }),
      plan({ ...HOLDINGS_SHEET, prune: h.failed === 0, rows: holdingCells }),
      plan({ ...TAX_LOTS_SHEET, prune: h.failed === 0 && l.failed === 0, rows: lotCells }),
    ]);
    return { ...base, ok: true, counts, skipped };
  } catch (e) {
    // The idle gate gave up (PRI-1724): nothing was written and the next check tries again, so it is not a failure.
    if (e instanceof WriteDeferred) throw e;
    // The copy carries the Office code and API location only, never cell content.
    const failure = describeWriteFailure(e);
    return { ...base, ok: false, notice: writeFailureCopy(failure), failure };
  }
}

/** One call at a time: a call made while one is running gets the running call's result instead of starting another. */
export function singleFlight<A extends unknown[], T>(fn: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  let running: Promise<T> | null = null;
  return (...args) => {
    if (running) return running;
    const p = fn(...args).finally(() => {
      running = null;
    });
    running = p;
    return p;
  };
}

/**
 * The Fill button and the 5-minute check share one lane, one fill at a time (PRI-1724). A click never joins an automatic
 * run: that run may be waiting for the user to be idle, with the check's arguments. The click preempts it (its gate
 * defers at once), waits for it to end, then runs with its own arguments. An automatic call made while anything is
 * running joins that run.
 */
export function createFillRunner<A extends unknown[], T>(run: (preempt: Preempt | undefined, ...args: A) => Promise<T>) {
  let cur: { p: Promise<T>; auto: boolean; stop: () => void } | null = null;
  const start = (auto: boolean, args: A) => {
    let stop = () => {};
    let fired = false;
    const preempt: Preempt | undefined = auto
      ? { signal: new Promise<void>((r) => (stop = () => ((fired = true), r()))), fired: () => fired }
      : undefined;
    const p: Promise<T> = run(preempt, ...args).finally(() => {
      if (cur?.p === p) cur = null;
    });
    cur = { p, auto, stop };
    return p;
  };
  return {
    auto: (...args: A): Promise<T> => (cur ? cur.p : start(true, args)),
    async manual(...args: A): Promise<T> {
      for (;;) {
        if (!cur) return start(false, args);
        if (!cur.auto) return cur.p;
        cur.stop();
        await cur.p.catch(() => {});
      }
    },
  };
}
