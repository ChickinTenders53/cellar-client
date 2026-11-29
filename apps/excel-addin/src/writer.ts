// Writes a data set into a worksheet as an Excel table, by upsert (PRI-638, PRI-643).
//
// T-CLIENT-2 / §20.9: description is provider text and may start with "=". Every text column is formatted as
// Text ("@") BEFORE any value is written, and values go in through `values`, never `formulas`.
//
// Pane's columns are found by their header text, wherever the user has put them (D3). Rows are matched on the ID
// column's value, so sorting the table or reordering its columns changes nothing about which row is which. A
// sheet without `prune` only updates and appends: a known ID is updated in place and a new ID is appended. A `prune`
// sheet (Holdings) also removes Pane rows (rows with a non-blank ID) whose ID is not in the fresh set. Only the
// cells under Pane's headers are written; a column the user adds, inside the table or beside it, is kept.
// Writes go in chunks of CHUNK_ROWS rows per sync to stay inside Excel on the web's request limits.

import { NUMBER_FORMATS, OLD_LAYOUT_HEADERS, planUpsert, type Cell, type Column, type SheetSpec } from "./model.ts";

// Minimal Excel JS surface (ExcelApi 1.4). Locally typed so tests can mock it.
export interface ExcelRange {
  numberFormat: unknown;
  values: unknown;
  rowIndex?: number;
  columnIndex?: number;
  rowCount?: number;
  columnCount?: number;
  format?: { columnWidth: number };
  load?(props: string): void;
  getColumn?(index: number): ExcelRange;
}
export interface ExcelTable {
  name: string;
  style?: string;
  getDataBodyRange?(): ExcelRange;
  getHeaderRowRange?(): ExcelRange;
  /** ExcelApi 1.4: `add(null, null, name)` appends a blank column at the right edge. */
  columns?: { add(index: number | null, values: unknown[][] | null, name: string): unknown };
  rows?: { add(index: number | null, values: unknown[][]): unknown; getItemAt?(index: number): { delete(): void } };
}
export interface ExcelTableCollection {
  items?: ExcelTable[];
  load?(props: string): void;
  add(address: ExcelRange | string, hasHeaders: boolean): ExcelTable;
}
export interface ExcelWorksheet {
  tables: ExcelTableCollection;
  /** ExcelApi 1.7: newer than the 1.4 this add-in requires, so it is used only if the host has it. */
  freezePanes?: { freezeRows(count: number): void };
  /** ExcelApi 1.18: used only if the host has it. */
  notes?: { add(cellAddress: string, content: string): unknown };
  getRangeByIndexes(row: number, col: number, rows: number, cols: number): ExcelRange;
  getUsedRangeOrNullObject(valuesOnly?: boolean): ExcelRange & { isNullObject: boolean; load(props: string): void };
}
export interface ExcelContext {
  workbook: {
    tables?: { items?: ExcelTable[]; load?(props: string): void };
    worksheets: {
      getItemOrNullObject(name: string): ExcelWorksheet & { isNullObject: boolean; load(props: string): void };
      add(name: string): ExcelWorksheet;
    };
  };
  sync(): Promise<void>;
}

export interface SheetPlan extends SheetSpec {
  rows: readonly Cell[][];
  /** Fill while open (PRI-1724): rows whose Pane cells already match are left alone, so a check that changed nothing writes nothing. */
  skipUnchanged?: boolean;
}

/** Rows per write. 500 rows of the widest table is well under Excel on the web's 5 MB request payload. */
export const CHUNK_ROWS = 500;

/** What one upsert did to the sheet: rows appended, rows whose Pane cells really differed, and rows removed. */
export interface WriteCounts {
  added: number;
  updated: number;
  removed: number;
}

export type LayoutProblem =
  | { reason: "missing"; header: string }
  /** The sheet still has the pre-PRI-643 layout (D4). */
  | { reason: "old" }
  /** The sheet holds the user's cells but no Pane table, so a table would be made over them. */
  | { reason: "occupied" };

/** The sheet is not laid out the way Pane can safely write to. Thrown before anything is written to that sheet. */
export class SheetLayoutError extends Error {
  readonly sheetName: string;
  readonly problem: LayoutProblem;
  constructor(sheetName: string, problem: LayoutProblem) {
    super(`The ${sheetName} sheet is not laid out as Cellar expects`);
    this.name = "SheetLayoutError";
    this.sheetName = sheetName;
    this.problem = problem;
  }
}

/** Whether a cell Excel returned holds what Pane is about to write. Anything it cannot tell apart counts as different. */
export function sameCell(existing: unknown, fresh: Cell): boolean {
  if (typeof existing === "number" && typeof fresh === "number") return Math.abs(existing - fresh) < 1e-9;
  return String(existing ?? "") === String(fresh);
}

/**
 * How many of these rows differ from what the sheet holds now, in Pane's columns only (the user's own columns are not
 * read). Read in the same chunks as the writes, so a large table stays inside Excel on the web's response limit.
 */
async function changedFlags(ctx: ExcelContext, sheet: ExcelWorksheet, placed: readonly Placed[], rows: readonly Cell[][], top: number, left: number): Promise<boolean[]> {
  const cols = placed.filter((p) => !p.column.reserved);
  if (rows.length === 0 || cols.length === 0) return rows.map(() => false);
  const ranges = cols.map((p) => sheet.getRangeByIndexes(top, left + p.at, rows.length, 1));
  ranges.forEach((r) => r.load!("values"));
  await ctx.sync();
  return rows.map((row, i) => cols.some((p, j) => !sameCell((ranges[j]!.values as unknown[][])[i]?.[0], row[p.field]!)));
}

async function countChanged(ctx: ExcelContext, sheet: ExcelWorksheet, placed: readonly Placed[], rows: readonly Cell[][], top: number, left: number): Promise<number> {
  return (await changedFlags(ctx, sheet, placed, rows, top, left)).filter(Boolean).length;
}

const formatFor = (c: Column) => NUMBER_FORMATS[c.kind];

/** Where one Pane column sits in the table, and its cells in the chunk being written. */
interface Placed {
  column: Column;
  /** Index among the table's columns, 0-based. */
  at: number;
  /** Index in the Pane row. */
  field: number;
}

/**
 * Formats, syncs, then writes values, so text lands in Text-formatted cells (T-CLIENT-2). Each Pane column is
 * written on its own range, so columns the user inserted between them are never touched.
 */
async function writeColumns(ctx: ExcelContext, sheet: ExcelWorksheet, placed: readonly Placed[], rows: readonly Cell[][], top: number, left: number): Promise<void> {
  placed = placed.filter((p) => !p.column.reserved);
  if (rows.length === 0 || placed.length === 0) return;
  const ranges = placed.map((p) => sheet.getRangeByIndexes(top, left + p.at, rows.length, 1));
  placed.forEach((p, i) => (ranges[i]!.numberFormat = rows.map(() => [formatFor(p.column)])));
  await ctx.sync(); // formats land before any value does
  placed.forEach((p, i) => (ranges[i]!.values = rows.map((r) => [r[p.field]])));
  await ctx.sync();
}

/** Splits sorted [index, row] pairs into runs of consecutive indexes, each at most CHUNK_ROWS long. */
function runs(updates: readonly [number, Cell[]][]): { start: number; rows: Cell[][] }[] {
  const out: { start: number; rows: Cell[][] }[] = [];
  for (const [i, row] of [...updates].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && last.start + last.rows.length === i && last.rows.length < CHUNK_ROWS) last.rows.push(row);
    else out.push({ start: i, rows: [row] });
  }
  return out;
}

/** `Cellar_Transactions`, `Cellar_Transactions2`: the prefix, then an optional number. */
const tablePrefixed = (name: string, prefix: string) => new RegExp(`^${prefix}\\d*$`).test(name);

/** The earlier-named table's new name: the Cellar prefix, the same number after it. */
const renamedTable = (plan: SheetPlan, earlierName: string) => plan.tableName + earlierName.slice(plan.previousTableName.length);

const names = (items: readonly ExcelTable[] | undefined) => (items ?? []).map((t) => t.name);

/** The first free `base`, `base2`, `base3`… in this workbook (a renamed sheet keeps its table, and names are workbook-wide). */
function freeTableName(base: string, taken: readonly string[]): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}${n}`;
    if (!taken.includes(name)) return name;
  }
}

/**
 * Upserts rows into the sheet's Pane table: a row whose ID is already there is updated in place, a new ID is
 * appended, nothing is deleted and nothing is duplicated. With no table yet, it is created, styled and frozen.
 * Throws SheetLayoutError, before writing, if the sheet is in the old layout, a Pane header is missing, or the
 * sheet has no Pane table but holds other data.
 */
export async function upsertTable(ctx: ExcelContext, plan: SheetPlan): Promise<WriteCounts> {
  const { columns, rows } = plan;
  const keyField = columns.findIndex((c) => c.isKey);
  const sheetRef = ctx.workbook.worksheets.getItemOrNullObject(plan.sheetName);
  sheetRef.load("isNullObject");
  await ctx.sync();

  if (!sheetRef.isNullObject) {
    sheetRef.tables.load?.("items/name");
    await ctx.sync();
    const items = sheetRef.tables.items ?? [];
    if (items.some((t) => t.name === plan.legacyTableName)) throw new SheetLayoutError(plan.sheetName, { reason: "old" });
    // A Cellar table wins. A table that only has the earlier prefix (PRI-1739) is used too and renamed in place; if both
    // are on the sheet, the Cellar one is written and the other is left exactly as it is.
    const current = items.find((t) => tablePrefixed(t.name, plan.tableName));
    const earlier = current ? undefined : items.find((t) => tablePrefixed(t.name, plan.previousTableName));
    const found = current ?? earlier;
    if (found) return upsertInto(ctx, sheetRef, found, plan, keyField, earlier ? renamedTable(plan, earlier.name) : undefined);
  }

  let sheet: ExcelWorksheet;
  if (sheetRef.isNullObject) {
    sheet = ctx.workbook.worksheets.add(plan.sheetName);
  } else {
    // No Pane table, but the sheet is there: create the table only if the sheet is empty, never over the user's cells.
    sheet = sheetRef;
    const used = sheet.getUsedRangeOrNullObject(true);
    used.load("isNullObject");
    await ctx.sync();
    if (!used.isNullObject) throw new SheetLayoutError(plan.sheetName, { reason: "occupied" });
  }
  ctx.workbook.tables?.load?.("items/name");
  await ctx.sync();
  const tableName = freeTableName(plan.tableName, names(ctx.workbook.tables?.items));

  // The table is created with the header and the first chunk; the rest is appended chunk by chunk.
  const first = rows.slice(0, CHUNK_ROWS);
  const placed = columns.map((column, i) => ({ column, at: i, field: i }));
  const range = sheet.getRangeByIndexes(0, 0, first.length + 1, columns.length);
  // The header row is text, formatted as such before it is written.
  await writeColumns(ctx, sheet, placed.map((p) => ({ ...p, column: { ...p.column, reserved: false } })), [columns.map((c) => c.header)], 0, 0);
  await writeColumns(ctx, sheet, placed, first, 1, 0);
  const table = sheet.tables.add(range, true);
  table.name = tableName;
  table.style = "TableStyleMedium2"; // banded rows
  columns.forEach((c, i) => (sheet.getRangeByIndexes(0, i, 1, 1).format!.columnWidth = c.width));
  await ctx.sync();
  try {
    sheet.freezePanes!.freezeRows(1);
    await ctx.sync();
  } catch {
    // Hosts older than ExcelApi 1.7 have no freeze panes. A frozen header is a nicety, not worth failing the refresh.
  }
  if (plan.headerNote && sheet.notes) {
    try {
      const at = columns.findIndex((c) => c.header === plan.headerNote!.header);
      if (at >= 0) {
        sheet.notes.add(`${columnLetter(at)}1`, plan.headerNote.text);
        await ctx.sync();
      }
    } catch {
      // Hosts without notes still show the same text in the task pane.
    }
  }
  const rest = await append(ctx, sheet, table, placed, rows.slice(CHUNK_ROWS), 1 + first.length, 0, columns.length);
  return { added: first.length + rest, updated: 0, removed: 0 };
}

async function upsertInto(ctx: ExcelContext, sheet: ExcelWorksheet, table: ExcelTable, plan: SheetPlan, keyField: number, renameTo?: string): Promise<WriteCounts> {
  const { columns, rows } = plan;
  const header = table.getHeaderRowRange!();
  header.load!("values");
  const body = table.getDataBodyRange!();
  body.load!("rowIndex,columnIndex,rowCount,columnCount");
  await ctx.sync();
  const headers = ((header.values as unknown[][])[0] ?? []).map((h) => String(h ?? ""));

  // Old layout first: its raw keys are what tell it apart from a header the user merely deleted.
  if (headers.some((h) => OLD_LAYOUT_HEADERS.includes(h))) throw new SheetLayoutError(plan.sheetName, { reason: "old" });
  const placed: Placed[] = columns.map((column, field) => ({ column, at: headers.indexOf(column.header), field }));
  // A column an earlier build named differently counts as present (only when the new name is absent); it is renamed below.
  const legacy = placed.flatMap((p) => {
    const at = p.at < 0 && p.column.legacyHeader ? headers.indexOf(p.column.legacyHeader) : -1;
    return at < 0 ? [] : [{ p, at }];
  });
  // Only a `readd` header (Category Mapping) is put back; any other missing Pane header refuses, before anything is written.
  const missing = placed.find((p) => p.at < 0 && !p.column.readd && !legacy.some((l) => l.p === p));
  if (missing) throw new SheetLayoutError(plan.sheetName, { reason: "missing", header: missing.column.header });
  // The layout is accepted, so the table can take its Cellar name (Excel rewrites references inside the workbook). Done
  // before any value is written; skipped when the name is already used elsewhere (then the table keeps its own).
  if (renameTo) {
    ctx.workbook.tables?.load?.("items/name");
    await ctx.sync();
    const taken = names(ctx.workbook.tables?.items);
    if (!taken.includes(renameTo)) {
      table.name = renameTo;
      await ctx.sync();
    }
  }
  // Renamed in place: same values, no duplicate.
  for (const { p, at } of legacy) {
    sheet.getRangeByIndexes(body.rowIndex! - 1, body.columnIndex! + at, 1, 1).values = [[p.column.header]];
    p.at = at;
  }
  if (legacy.length > 0) await ctx.sync();
  let width = body.columnCount!;
  for (const p of placed.filter((x) => x.at < 0)) {
    table.columns!.add(null, null, p.column.header); // the right edge: no other column moves
    p.at = width++;
    sheet.getRangeByIndexes(body.rowIndex! - 1, body.columnIndex! + p.at, 1, 1).format!.columnWidth = p.column.width;
  }
  if (width !== body.columnCount) await ctx.sync();

  const ids = body.getColumn!(placed[keyField]!.at);
  ids.load!("values");
  await ctx.sync();
  const current = (ids.values as unknown[][]).map((r) => String(r[0] ?? ""));
  const { updates, appends } = planUpsert(current, rows, keyField);
  // A table made with a header only holds one blank row: fill it before appending below it.
  const blankFirst = current.length === 1 && current[0] === "" && appends.length > 0;
  if (blankFirst) updates.push([0, appends.shift()!]);
  const top = body.rowIndex!;
  const left = body.columnIndex!;
  // A blank first row that is filled in is an addition, not a change.
  let changed = 0;
  if (plan.skipUnchanged) {
    // Compare first, write only the rows that differ (a blank first row that is filled in always counts as written).
    const toWrite: [number, Cell[]][] = [];
    for (const run of runs(updates)) {
      const fill = blankFirst && run.start === 0;
      const flags = fill ? run.rows.map(() => true) : await changedFlags(ctx, sheet, placed, run.rows, top + run.start, left);
      run.rows.forEach((row, i) => flags[i] && toWrite.push([run.start + i, row]));
      if (!fill) changed += flags.filter(Boolean).length;
    }
    for (const run of runs(toWrite)) await writeColumns(ctx, sheet, placed, run.rows, top + run.start, left);
  } else {
    for (const run of runs(updates)) {
      if (!(blankFirst && run.start === 0)) changed += await countChanged(ctx, sheet, placed, run.rows, top + run.start, left);
      await writeColumns(ctx, sheet, placed, run.rows, top + run.start, left);
    }
  }
  const added = await append(ctx, sheet, table, placed, appends, top + body.rowCount!, left, width);
  const removed = plan.prune ? await removeStale(ctx, table, current, new Set(rows.map((r) => String(r[keyField])))) : 0;
  return { added: added + (blankFirst ? 1 : 0), updated: changed, removed };
}

/**
 * A snapshot sheet (plan.prune): removes the table rows whose ID is no longer in the fresh set, last row first so
 * the indexes stay true. A row with a blank ID is the user's own and stays. This is the only place Pane deletes.
 */
async function removeStale(ctx: ExcelContext, table: ExcelTable, current: readonly string[], fresh: ReadonlySet<string>): Promise<number> {
  const stale = current.flatMap((id, i) => (id !== "" && !fresh.has(id) ? [i] : [])).reverse();
  for (let at = 0; at < stale.length; at += CHUNK_ROWS) {
    for (const i of stale.slice(at, at + CHUNK_ROWS)) table.rows!.getItemAt!(i).delete();
    await ctx.sync();
  }
  return stale.length;
}

/**
 * Appends rows below the table's last row, CHUNK_ROWS at a time: blank table rows first (padded to the table's
 * width, so the user's own columns get a blank cell), then the Pane columns are formatted and written.
 */
async function append(ctx: ExcelContext, sheet: ExcelWorksheet, table: ExcelTable, placed: readonly Placed[], rows: readonly Cell[][], nextRow: number, left: number, tableWidth: number): Promise<number> {
  for (let at = 0; at < rows.length; at += CHUNK_ROWS) {
    const chunk = rows.slice(at, at + CHUNK_ROWS);
    table.rows!.add(null, chunk.map(() => Array.from({ length: tableWidth }, () => "")));
    await ctx.sync();
    await writeColumns(ctx, sheet, placed, chunk, nextRow + at, left);
  }
  return rows.length;
}

/** 0 -> A, 25 -> Z, 26 -> AA. */
function columnLetter(i: number): string {
  let n = i;
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** What went wrong in a workbook write. Office details are its error code and API location only, never cell content. */
export type WriteFailure = { kind: "layout"; sheetName: string; problem: LayoutProblem } | { kind: "excel"; code: string; errorLocation: string };

const SAFE = /^[A-Za-z0-9_.]{1,80}$/;

export function describeWriteFailure(e: unknown): WriteFailure {
  if (e instanceof SheetLayoutError) return { kind: "layout", sheetName: e.sheetName, problem: e.problem };
  const err = (e ?? {}) as { code?: unknown; debugInfo?: { errorLocation?: unknown } };
  const pick = (v: unknown) => (typeof v === "string" && SAFE.test(v) ? v : "unknown");
  return { kind: "excel", code: pick(err.code), errorLocation: pick(err.debugInfo?.errorLocation) };
}

/**
 * Copy for a failed workbook write. It does not say "nothing was changed": earlier writes may have landed. It shows
 * the Office code and location so the user can report them (no console logging in app code, SECURITY.md §9).
 */
export function writeFailureCopy(f: WriteFailure): string {
  if (f.kind === "layout") {
    const { problem: p, sheetName: sheet } = f;
    if (p.reason === "missing") return `The ${sheet} sheet is missing Cellar's "${p.header}" column. Restore it, or rename the sheet to start a fresh one.`;
    if (p.reason === "old") return `This sheet uses Cellar's old layout. Rename or delete the ${sheet} sheet, then refresh to create the new one.`;
    return `The ${sheet} sheet already holds data that is not a Cellar table, so Cellar left it alone. Rename or delete the sheet, then refresh to create a new one.`;
  }
  return `Excel could not write the data (${f.code} at ${f.errorLocation}). Your sheets may be partly updated; nothing was deleted. Refresh again.`;
}
