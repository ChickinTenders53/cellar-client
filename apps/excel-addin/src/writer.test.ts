import test from "node:test";
import assert from "node:assert";
import { INVESTMENT_TRANSACTIONS_SHEET, INVESTMENT_TRANSACTION_COLUMNS, investmentTransactionRows, HOLDINGS_SHEET, HOLDING_COLUMNS, holdingRows, TAX_LOTS_SHEET, TAX_LOT_COLUMNS, taxLotRows, lotTerm, ACCOUNTS_SHEET, ACCOUNT_COLUMNS, BALANCE_HISTORY_COLUMNS, BALANCE_HISTORY_SHEET, TRANSACTIONS_SHEET, TRANSACTION_COLUMNS, balanceRows, dateSerial, dateTimeSerial, toMatrix, transactionRows, type Cell } from "./model.ts";
import { CHUNK_ROWS, SheetLayoutError, describeWriteFailure, upsertTable, writeFailureCopy, type ExcelContext, type SheetPlan } from "./writer.ts";

// --- A stateful fake workbook (PRI-638) ---
// Like Office.js, every op is queued and applied at sync(), in order; a failing op stops the batch there and
// the ops after it are dropped. Values must match the range's dimensions. A string starting with "=" written into
// a cell not formatted as Text becomes a formula, so T-CLIENT-2 is checked on the result, not on call order.
// rows.add inserts below the table and shifts the cells under it down. failOn(op, n) fails the nth op of that kind.

type Op = "numberFormat" | "values" | "rows.add" | "tables.add";
type Addr = [r: number, c: number, h: number, w: number];
type Table = { name: string; r: number; c: number; h: number; w: number };
type Sheet = { cells: Map<string, { v: unknown; fmt?: string; formula?: boolean }>; tables: Table[]; frozen?: number; widths: Map<number, number> };

const officeError = (code: string, errorLocation: string) =>
  Object.assign(new Error(`${code} at ${errorLocation}`), { name: "RichApi.Error", code, debugInfo: { code, errorLocation } });
const key = (r: number, c: number) => `${r},${c}`;
const grid = (h: number, w: number, f: (i: number, j: number) => unknown) => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => f(i, j)));

function fakeBook() {
  const sheets = new Map<string, Sheet>();
  const queue: { op: Op | "other"; run: () => void }[] = [];
  const counts = new Map<Op, number>();
  const writes: { op: Op; rows: number }[] = [];
  let fail: { op: Op; n: number } | null = null;
  const get = (name: string) => sheets.get(name)!;
  const tableOf = (name: string, tname: string) => get(name).tables.find((t) => t.name === tname)!;
  const read = (name: string, [r, c, h, w]: Addr) => grid(h, w, (i, j) => get(name).cells.get(key(r + i, c + j))?.v ?? "");
  const queueWrite = (op: Op, rows: number, run: () => void) => { writes.push({ op, rows }); queue.push({ op, run }); };

  // `addr` is evaluated when the op runs, so a table's range sees the table as earlier ops in the batch left it.
  const range = (name: string, addr: () => Addr): Record<string, unknown> => {
    let loaded: unknown[][] | undefined;
    const requested = new Set<string>();
    const geometry: Partial<Record<string, number>> = {};
    // Office.js throws on a scalar property that was never loaded; the fake must too, or a missing load goes unseen.
    const requireLoaded = (prop: string): number => {
      if (!requested.has(prop)) throw new Error(`PropertyNotLoaded: ${prop}`);
      return geometry[prop]!;
    };
    const rg: Record<string, unknown> = {
      get rowIndex() { return requireLoaded("rowIndex"); },
      get columnIndex() { return requireLoaded("columnIndex"); },
      get rowCount() { return requireLoaded("rowCount"); },
      get columnCount() { return requireLoaded("columnCount"); },
      set numberFormat(input: unknown) {
        const m = input as string[][];
        queueWrite("numberFormat", m.length, () => {
          const [r, c, h, w] = addr();
          if (m.length !== h || m.some((row) => row.length !== w)) throw officeError("InvalidArgument", "Range.numberFormat");
          m.forEach((row, i) => row.forEach((fmt, j) => { const k = key(r + i, c + j); get(name).cells.set(k, { v: "", ...get(name).cells.get(k), fmt }); }));
        });
      },
      set values(input: unknown) {
        const m = input as unknown[][];
        queueWrite("values", m.length, () => {
          const [r, c, h, w] = addr();
          if (m.length !== h || m.some((row) => row.length !== w)) throw officeError("InvalidArgument", "Range.values");
          m.forEach((row, i) => row.forEach((v, j) => {
            const k = key(r + i, c + j);
            const fmt = get(name).cells.get(k)?.fmt;
            get(name).cells.set(k, { v, fmt, formula: typeof v === "string" && v.startsWith("=") && fmt !== "@" });
          }));
        });
      },
      get values(): unknown { return loaded; },
      format: {
        set columnWidth(w: number) { queue.push({ op: "other", run: () => { const [, c] = addr(); get(name).widths.set(c, w); } }); },
      },
      get numberFormat(): unknown { return undefined; },
      load(props?: string) {
        const names = String(props ?? "").split(",").map((n) => n.trim());
        queue.push({ op: "other", run: () => {
          const a = addr();
          loaded = read(name, a);
          Object.assign(geometry, { rowIndex: a[0], columnIndex: a[1], rowCount: a[2], columnCount: a[3] });
          for (const n of names) requested.add(n);
        } });
      },
      getColumn: (j: number) => range(name, () => { const [r, c, h] = addr(); return [r, c + j, h, 1]; }),
      clear() { // the pre-PRI-638 writer called this; kept so the regression tests can run against it
        queue.push({ op: "other", run: () => { const [r, c, h, w] = addr(); for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) get(name).cells.delete(key(r + i, c + j)); } });
      },
    };
    return rg;
  };

  const tableProxy = (name: string, t: () => Table) => ({
    isNullObject: false,
    style: "",
    getRange: () => range(name, () => [t().r, t().c, t().h, t().w]),
    delete() { queue.push({ op: "other", run: () => { const tb = t(); get(name).tables = get(name).tables.filter((x) => x !== tb); } }); },
    getHeaderRowRange: () => range(name, () => [t().r, t().c, 1, t().w]),
    columns: {
      // A blank column at the table's right edge; cells the user has beside the table shift right, as Excel's insert does.
      add: (_i: null, _v: null, header: string) => queue.push({ op: "other", run: () => {
        const tb = t();
        const cells = get(name).cells;
        const beside = [...cells].filter(([k]) => { const [rr, cc] = k.split(",").map(Number) as [number, number]; return rr >= tb.r && rr < tb.r + tb.h && cc >= tb.c + tb.w; });
        for (const [k] of beside) cells.delete(k);
        for (const [k, v] of beside) { const [rr, cc] = k.split(",").map(Number) as [number, number]; cells.set(key(rr, cc + 1), v); }
        cells.set(key(tb.r, tb.c + tb.w), { v: header });
        tb.w += 1;
      } }),
    },
    getDataBodyRange: () => range(name, () => [t().r + 1, t().c, t().h - 1, t().w]),
    rows: {
      getItemAt: (i: number) => ({
        delete() {
          queue.push({ op: "other", run: () => {
            const tb = t();
            const cells = get(name).cells;
            const at = tb.r + 1 + i;
            const moved = [...cells].filter(([k]) => { const [rr, cc] = k.split(",").map(Number) as [number, number]; return rr >= at && cc >= tb.c && cc < tb.c + tb.w; });
            for (const [k] of moved) cells.delete(k);
            for (const [k, v] of moved) { const [rr, cc] = k.split(",").map(Number) as [number, number]; if (rr > at) cells.set(key(rr - 1, cc), v); }
            tb.h -= 1;
          } });
        },
      }),
      add: (_i: null, values: unknown[][]) => queueWrite("rows.add", values.length, () => {
        const tb = t();
        if (values.some((row) => row.length !== tb.w)) throw officeError("InvalidArgument", "TableRowCollection.add");
        const at = tb.r + tb.h;
        const cells = get(name).cells;
        const below = [...cells].filter(([k]) => { const [rr, cc] = k.split(",").map(Number) as [number, number]; return rr >= at && cc >= tb.c && cc < tb.c + tb.w; });
        for (const [k] of below) cells.delete(k);
        for (const [k, v] of below) { const [rr, cc] = k.split(",").map(Number) as [number, number]; cells.set(key(rr + values.length, cc), v); }
        values.forEach((row, i) => row.forEach((v, j) => cells.set(key(at + i, tb.c + j), { v })));
        tb.h += values.length;
      }),
    },
  });

  const sheetProxy = (name: string) => {
    const proxy = {
      isNullObject: true,
      load() { queue.push({ op: "other", run: () => { proxy.isNullObject = !sheets.has(name); } }); },
      freezePanes: { freezeRows: (n: number) => queue.push({ op: "other", run: () => { get(name).frozen = n; } }) },
      tables: {
        items: [] as unknown[],
        load() { queue.push({ op: "other", run: () => { proxy.tables.items = get(name).tables.map((tb) => Object.defineProperty(tableProxy(name, () => tb), "name", { get: () => tb.name, set: (n: string) => { if (n !== tb.name) queue.push({ op: "other", run: () => { tb.name = n; } }); } })); } }); },
        getItemOrNullObject: (tname: string) => {
          const tp = tableProxy(name, () => tableOf(name, tname));
          return Object.assign(tp, {
            isNullObject: true,
            load() { queue.push({ op: "other", run: () => { tp.isNullObject = !sheets.has(name) || !get(name).tables.some((x) => x.name === tname); } }); },
          });
        },
        add: (rg: { __addr: Addr }) => {
          const [r, c, h, w] = rg.__addr;
          const tb: Table = { name: "", r, c, h: Math.max(h, 2), w }; // a header-only range gets one blank data row
          queueWrite("tables.add", h, () => {
            if (get(name).tables.some((x) => r < x.r + x.h && x.r < r + tb.h && c < x.c + x.w && x.c < c + w)) throw officeError("InvalidOperation", "TableCollection.add");
            get(name).tables.push(tb);
          });
          return Object.defineProperty(tableProxy(name, () => tb), "name", { set: (n: string) => queue.push({ op: "other", run: () => { tb.name = n; } }) });
        },
      },
      getRangeByIndexes: (r: number, c: number, h: number, w: number) => Object.assign(range(name, () => [r, c, h, w]), { __addr: [r, c, h, w] }),
      getUsedRangeOrNullObject: () => {
        const u = { isNullObject: true, load() { queue.push({ op: "other", run: () => { u.isNullObject = ![...get(name).cells.values()].some((x) => x.v !== ""); } }); } };
        return u;
      },
    };
    return proxy;
  };

  const workbookTables = { items: [] as unknown[], load() { queue.push({ op: "other", run: () => { workbookTables.items = [...sheets.values()].flatMap((sh) => sh.tables.map((tb) => ({ name: tb.name }))); } }); } };
  const ctx = {
    workbook: { tables: workbookTables, worksheets: {
      getItemOrNullObject: sheetProxy,
      add: (name: string) => { queue.push({ op: "other", run: () => void sheets.set(name, { cells: new Map(), tables: [], widths: new Map() }) }); return sheetProxy(name); },
    } },
    async sync() {
      for (const item of queue.splice(0)) {
        if (item.op !== "other") {
          const n = (counts.get(item.op) ?? 0) + 1;
          counts.set(item.op, n);
          if (fail?.op === item.op && fail.n === n) {
            fail = null;
            throw officeError("InvalidArgument", item.op === "values" ? "Range.values" : item.op);
          }
        }
        item.run();
      }
    },
  } as unknown as ExcelContext;

  return {
    ctx,
    writes,
    failOn(op: Op, n = 1) { fail = { op, n }; counts.clear(); },
    /** The table's rows, header first: Pane columns and any user column inside the table. */
    table: (name: string, tname: string) => {
      const t = tableOf(name, tname);
      assert.ok(t, `table ${tname} is gone`);
      return read(name, [t.r, t.c, t.h, t.w]);
    },
    cell: (name: string, r: number, c: number) => get(name).cells.get(key(r, c)),
    setCell: (name: string, r: number, c: number, v: unknown) => void get(name).cells.set(key(r, c), { v }),
    addSheet: (name: string) => void sheets.set(name, { cells: new Map(), tables: [], widths: new Map() }),
    sheet: (name: string) => get(name),
    renameSheet(from: string, to: string) { sheets.set(to, get(from)); sheets.delete(from); },
    /** A table as an older Pane (or the user) left it: header row plus rows, at A1. */
    seedTable(name: string, tname: string, headers: string[], rows: unknown[][] = []) {
      this.addSheet(name);
      [headers, ...rows].forEach((row, i) => row.forEach((v, j) => get(name).cells.set(key(i, j), { v })));
      get(name).tables.push({ name: tname, r: 0, c: 0, h: Math.max(rows.length + 1, 2), w: headers.length });
    },
    /** Every table name in the workbook. */
    names(): string[] { return [...sheets.values()].flatMap((sh) => sh.tables.map((tb) => tb.name)); },
    /** A second table on a sheet that already has one, below it. */
    seedPlain(name: string, tname: string, headers: string[], atRow: number) {
      headers.forEach((v, j) => get(name).cells.set(key(atRow, j), { v }));
      get(name).tables.push({ name: tname, r: atRow, c: 0, h: 2, w: headers.length });
    },
    /** The user widens the table with a header typed beside it. */
    widen(name: string, tname: string, header: string) { const t = tableOf(name, tname); get(name).cells.set(key(t.r, t.c + t.w), { v: header }); t.w += 1; },
    /** The user sorts the table: whole rows (Pane and user cells) move together, as Excel's sort does. */
    sortBody(name: string, tname: string, cmp: (a: unknown[], b: unknown[]) => number) {
      const t = tableOf(name, tname);
      const rows = grid(t.h - 1, t.w, (i, j) => get(name).cells.get(key(t.r + 1 + i, t.c + j))) as ({ v: unknown } | undefined)[][];
      rows.sort((a, b) => cmp(a.map((x) => x?.v), b.map((x) => x?.v)));
      rows.forEach((row, i) => row.forEach((cell, j) => (cell ? get(name).cells.set(key(t.r + 1 + i, t.c + j), cell) : get(name).cells.delete(key(t.r + 1 + i, t.c + j)))));
    },
    /** The user drags one column past another: header and cells swap. */
    swapColumns(name: string, tname: string, a: number, b: number) {
      const t = tableOf(name, tname);
      for (let r = t.r; r < t.r + t.h; r++) {
        const x = get(name).cells.get(key(r, t.c + a));
        const y = get(name).cells.get(key(r, t.c + b));
        for (const [c, v] of [[a, y], [b, x]] as const) (v ? get(name).cells.set(key(r, t.c + c), v) : get(name).cells.delete(key(r, t.c + c)));
      }
    },
  };
}

// --- fixtures: synthetic only ---
const ACCOUNTS = [
  { id: "a1", connectionId: "c1", institutionName: "Mikomo Bank", accountType: "CHECKING", name: "mikomo Personal Checking", mask: "x8282" },
  { id: "a2", connectionId: "c1", institutionName: "Mikomo Bank", accountType: "IRA", name: null, mask: null },
];
const txn = (i: number, amount = -12.5, description = `Coffee ${i}`, extra: Record<string, unknown> = {}) => ({ id: `t${String(i).padStart(4, "0")}`, accountId: "a1", postedDate: "2026-09-01", amount, description, status: "posted", ...extra });
const txPlan = (rows: Cell[][]): SheetPlan => ({ ...TRANSACTIONS_SHEET, rows });
const txns = (n: number) => transactionRows(Array.from({ length: n }, (_, i) => txn(i)), ACCOUNTS);
const H = TRANSACTION_COLUMNS.map((c) => c.header);
const col = (header: string) => H.indexOf(header);
const ID = col("Transaction ID");
const ids = (t: unknown[][]) => t.slice(1).map((r) => r[ID]);
const T = ["Transactions", "Cellar_Transactions"] as const;

test("Transactions: the headers and their order are the layout spec's", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(2)));
  assert.deepStrictEqual(book.table(...T)[0], ["Date", "Description", "Amount", "Category Mapping", "Account", "Institution", "Transaction ID", "Account ID"]);
  assert.deepStrictEqual(ACCOUNT_COLUMNS.map((c) => c.header), ["Account", "Institution", "Type", "Current balance", "Available", "Last synced", "Account ID"]);
  assert.deepStrictEqual(BALANCE_HISTORY_COLUMNS.map((c) => c.header), ["Date", "Account", "Institution", "Balance", "Available", "Balance ID", "Account ID"]);
});

test("Transactions: the date is a real date, money has a currency format, the account reads as a name", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(1)));
  const row = book.table(...T)[1]!;
  assert.strictEqual(row[col("Date")], dateSerial("2026-09-01"));
  assert.strictEqual(typeof row[col("Date")], "number");
  assert.strictEqual(dateSerial("1970-01-01"), 25569);
  assert.strictEqual(dateSerial("2000-01-01"), 36526); // no time zone shift: a calendar date stays that date
  assert.strictEqual(book.cell("Transactions", 1, col("Date"))?.fmt, "yyyy-mm-dd");
  assert.strictEqual(book.cell("Transactions", 1, col("Amount"))?.fmt, "$#,##0.00;-$#,##0.00");
  assert.strictEqual(book.cell("Transactions", 1, col("Transaction ID"))?.fmt, "@");
  assert.strictEqual(row[col("Amount")], -12.5);
  assert.strictEqual(row[col("Account")], "Personal Checking ••8282");
  assert.strictEqual(row[col("Institution")], "Mikomo Bank");
  assert.strictEqual(row[col("Account ID")], "a1");
});

test("date-times show the user's local wall-clock time, with a yyyy-mm-dd hh:mm format", async () => {
  const iso = "2026-10-01T12:30:45.000Z";
  const d = new Date(iso);
  const local = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()) / 86_400_000 + 25569;
  assert.strictEqual(dateTimeSerial(iso), local);
  assert.strictEqual(dateTimeSerial("not a date"), "");
  const book = fakeBook();
  const rows = balanceRows([{ balanceId: "b1", accountId: "a1", pulledAt: iso, current: 1520.25, available: 1500 }], ACCOUNTS);
  await upsertTable(book.ctx, { ...BALANCE_HISTORY_SHEET, rows });
  const t = book.table("Balance History", "Cellar_BalanceHistory");
  assert.deepStrictEqual(t[1], [local, "Personal Checking ••8282", "Mikomo Bank", 1520.25, 1500, "b1", "a1"]);
  assert.strictEqual(book.cell("Balance History", 1, 0)?.fmt, "yyyy-mm-dd hh:mm");
});

test("a new sheet gets a banded table, a frozen header row and widths: wide Description, narrow IDs", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(2)));
  const sheet = book.sheet("Transactions");
  assert.strictEqual(sheet.frozen, 1);
  assert.ok(sheet.widths.get(col("Description"))! > sheet.widths.get(col("Transaction ID"))! * 2);
  assert.strictEqual(sheet.widths.size, TRANSACTION_COLUMNS.length);
});

test("pending rows are skipped; a posted row appears on a later refresh under the same ID, and an earlier row is left alone", async () => {
  const book = fakeBook();
  const raw = [txn(1), txn(2, -3, "Pending coffee", { status: "pending" }), txn(3, -4, "No date", { postedDate: null })];
  const rows = transactionRows(raw, ACCOUNTS);
  assert.deepStrictEqual(rows.map((r) => r[ID]), ["t0001"]);
  await upsertTable(book.ctx, txPlan(rows));
  // t0002 posts.
  const later = transactionRows([txn(1), txn(2, -3, "Pending coffee", { status: "posted" })], ACCOUNTS);
  assert.deepStrictEqual(await upsertTable(book.ctx, txPlan(later)), { added: 1, updated: 0, removed: 0 });
  assert.deepStrictEqual(ids(book.table(...T)), ["t0001", "t0002"]);
  // t0001 turns pending again: it is not in the rows, so the sheet's row stays as it was.
  await upsertTable(book.ctx, txPlan(transactionRows([txn(1, -12.5, "x", { status: "pending" })], ACCOUNTS)));
  assert.deepStrictEqual(ids(book.table(...T)), ["t0001", "t0002"]);
});

test("Transactions: three refreshes of the same 387 rows keep the row count, the IDs and their order", async () => {
  const book = fakeBook();
  const rows = txns(387);
  for (let i = 0; i < 3; i++) await upsertTable(book.ctx, txPlan(rows));
  const t = book.table(...T);
  assert.strictEqual(t.length, 388);
  assert.deepStrictEqual(ids(t), rows.map((r) => r[ID]));
  assert.strictEqual(book.writes.filter((w) => w.op === "tables.add").length, 1, "the table is created once, never re-created");
});

test("a refresh updates rows in place, appends new IDs, deletes nothing and keeps the user's columns", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(5)));
  // The user adds a Category column inside the table (auto-expanded) and a free note two columns to the right.
  book.widen("Transactions", "Cellar_Transactions", "Category");
  const catCol = TRANSACTION_COLUMNS.length;
  book.setCell("Transactions", 3, catCol, "Groceries");
  book.setCell("Transactions", 2, catCol + 2, "check this");

  // t0002 changes, t0004 is no longer exported, t9999 is new.
  const fresh = transactionRows([txn(0), txn(1), txn(2, -99), txn(3), txn(9999)], ACCOUNTS);
  assert.deepStrictEqual(await upsertTable(book.ctx, txPlan(fresh)), { added: 1, updated: 1, removed: 0 });

  const t = book.table(...T);
  assert.deepStrictEqual(ids(t), ["t0000", "t0001", "t0002", "t0003", "t0004", "t9999"]);
  assert.strictEqual(t[3]![col("Amount")], -99);
  assert.strictEqual(t[3]![catCol], "Groceries");
  assert.strictEqual(t[6]![catCol], ""); // the appended row gets a blank category
  assert.strictEqual(book.cell("Transactions", 2, catCol + 2)?.v, "check this");
});

test("D6: sort the table, add rows, refresh: no duplicates, every row keeps its own data, the user's column stays with its row", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(6)));
  book.widen("Transactions", "Cellar_Transactions", "Category");
  const cat = TRANSACTION_COLUMNS.length;
  for (let i = 1; i <= 6; i++) book.setCell("Transactions", i, cat, `cat-${i - 1}`); // cat-N belongs to t000N
  // Sort by Description, descending: a different order from the export's.
  book.sortBody("Transactions", "Cellar_Transactions", (a, b) => String(b[col("Description")]).localeCompare(String(a[col("Description")])));
  assert.deepStrictEqual(ids(book.table(...T)), ["t0005", "t0004", "t0003", "t0002", "t0001", "t0000"]);

  const fresh = transactionRows([...Array.from({ length: 6 }, (_, i) => txn(i, -100 - i)), txn(7)], ACCOUNTS);
  assert.deepStrictEqual(await upsertTable(book.ctx, txPlan(fresh)), { added: 1, updated: 6, removed: 0 });

  const t = book.table(...T);
  assert.deepStrictEqual(ids(t), ["t0005", "t0004", "t0003", "t0002", "t0001", "t0000", "t0007"], "no duplicates, same order the user left");
  for (const r of t.slice(1, 7)) {
    const n = Number(String(r[ID]).slice(1));
    assert.strictEqual(r[col("Amount")], -100 - n, "updated in the row that holds that ID");
    assert.strictEqual(r[cat], `cat-${n}`, "the user's own cell did not move or change");
  }
});

test("D6: reorder two Cellar columns, refresh: values land under their headers, and a user column between them is untouched", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(3)));
  book.widen("Transactions", "Cellar_Transactions", "Notes");
  book.setCell("Transactions", 1, TRANSACTION_COLUMNS.length, "mine");
  book.swapColumns("Transactions", "Cellar_Transactions", col("Description"), col("Account ID")); // headers move with the data
  book.swapColumns("Transactions", "Cellar_Transactions", col("Date"), TRANSACTION_COLUMNS.length); // the Notes column now leads
  const before = book.table(...T)[0] as string[];
  assert.strictEqual(before[0], "Notes");

  const fresh = transactionRows([txn(0, -1, "Changed"), txn(1), txn(2), txn(3, -5, "New")], ACCOUNTS);
  assert.deepStrictEqual(await upsertTable(book.ctx, txPlan(fresh)), { added: 1, updated: 1, removed: 0 });
  const t = book.table(...T);
  const at = (h: string) => t[0]!.indexOf(h);
  assert.deepStrictEqual(t[0], before, "headers did not move");
  assert.deepStrictEqual(t.slice(1).map((r) => r[at("Transaction ID")]), ["t0000", "t0001", "t0002", "t0003"]);
  assert.strictEqual(t[1]![at("Description")], "Changed");
  assert.strictEqual(t[4]![at("Description")], "New");
  assert.strictEqual(t[1]![at("Account ID")], "a1");
  assert.strictEqual(t[1]![at("Date")], dateSerial("2026-09-01"));
  assert.strictEqual(t[1]![at("Notes")], "mine", "the user's value stayed in its cell");
  assert.strictEqual(book.cell("Transactions", 1, at("Notes"))?.fmt, undefined);
});

test("Accounts upsert by Account ID", async () => {
  const book = fakeBook();
  const plan = (current: number): SheetPlan => ({ ...ACCOUNTS_SHEET, rows: toMatrix(ACCOUNT_COLUMNS, [{ ...ACCOUNTS[0], current, asOf: "2026-10-01T12:00:00.000Z" }, { ...ACCOUNTS[1], current: 5 }]) });
  await upsertTable(book.ctx, plan(10));
  assert.deepStrictEqual(await upsertTable(book.ctx, plan(11)), { added: 0, updated: 1, removed: 0 });
  const t = book.table("Accounts", "Cellar_Accounts");
  assert.deepStrictEqual(t.slice(1).map((r) => r[6]), ["a1", "a2"]);
  assert.strictEqual(t[1]![3], 11);
  assert.deepStrictEqual([t[1]![0], t[1]![2]], ["Personal Checking ••8282", "Checking"]);
  assert.deepStrictEqual([t[2]![0], t[2]![2]], ["IRA", "IRA"]); // no name: the type
});

test("T-CLIENT-2: provider text starting with = stays text on create, update and append; numbers stay numbers", async () => {
  const FIXTURES = ["=1+1", "+1", "-1+1", "@SUM(A1)", "\t=1", "\r=1", '=HYPERLINK("https://example.invalid","x")'];
  const book = fakeBook();
  const mk = (from: number) => transactionRows(FIXTURES.map((f, i) => txn(from + i, -12.5, f)), ACCOUNTS);
  await upsertTable(book.ctx, txPlan(mk(0)));
  await upsertTable(book.ctx, txPlan([...mk(0), ...mk(100)])); // updates 7, appends 7
  const t = book.table(...T);
  assert.deepStrictEqual(t.slice(1).map((r) => r[col("Description")]), [...FIXTURES, ...FIXTURES]);
  for (let i = 1; i < t.length; i++) {
    for (let j = 0; j < TRANSACTION_COLUMNS.length; j++) assert.ok(!book.cell("Transactions", i, j)?.formula, `row ${i} col ${j} became a formula`);
  }
  assert.strictEqual(book.cell("Transactions", 1, col("Description"))?.fmt, "@");
  assert.ok(t.slice(1).every((r) => r[col("Amount")] === -12.5));
});

test("several thousand rows are written in chunks of at most CHUNK_ROWS, on create and on append", async () => {
  const book = fakeBook();
  const rows = txns(4321);
  await upsertTable(book.ctx, txPlan(rows.slice(0, 1200)));
  await upsertTable(book.ctx, txPlan(rows));
  assert.ok(book.writes.every((w) => w.rows <= CHUNK_ROWS + 1), JSON.stringify(book.writes.filter((w) => w.rows > CHUNK_ROWS + 1))); // +1 for the header row
  assert.deepStrictEqual(ids(book.table(...T)), rows.map((r) => r[ID]));
});

test("a write that fails part-way leaves every previous row in place and gets the Excel copy, not 'Nothing was changed'", async () => {
  for (const [op, n] of [["numberFormat", 1], ["values", 1], ["values", 8], ["rows.add", 1]] as const) {
    const book = fakeBook();
    const before = txns(600);
    await upsertTable(book.ctx, txPlan(before));
    const fresh = transactionRows([...Array.from({ length: 600 }, (_, i) => txn(i, -1)), txn(5000)], ACCOUNTS);
    book.failOn(op, n);
    const err = await upsertTable(book.ctx, txPlan(fresh)).then(() => null, (e: unknown) => e);
    assert.ok(err, `${op} #${n} should fail`);
    assert.deepStrictEqual(ids(book.table(...T)).slice(0, 600), before.map((r) => r[ID]), `${op} #${n}: previous rows intact`);
    const failure = describeWriteFailure(err);
    assert.deepStrictEqual(failure, { kind: "excel", code: "InvalidArgument", errorLocation: op === "values" ? "Range.values" : op });
    const copy = writeFailureCopy(failure);
    assert.match(copy, /^Excel could not write the data \(InvalidArgument at /);
    assert.match(copy, /partly updated/);
    assert.doesNotMatch(copy, /Nothing was changed/);
    // The next refresh completes the job: the same rows, nothing duplicated.
    await upsertTable(book.ctx, txPlan(fresh));
    assert.deepStrictEqual(ids(book.table(...T)).filter((id) => id !== ""), fresh.map((r) => r[ID]));
  }
});

test("the Office error details carry the code and location only, never cell content", () => {
  const e = Object.assign(new Error("Coffee 1 =1+1"), { code: "InvalidArgument", debugInfo: { errorLocation: "Range.values", statement: "range.values = [['Coffee 1']]" } });
  const f = describeWriteFailure(e);
  assert.deepStrictEqual(f, { kind: "excel", code: "InvalidArgument", errorLocation: "Range.values" });
  assert.deepStrictEqual(describeWriteFailure(new TypeError("x")), { kind: "excel", code: "unknown", errorLocation: "unknown" });
  assert.deepStrictEqual(describeWriteFailure({ code: "Coffee shop, $4.50" }), { kind: "excel", code: "unknown", errorLocation: "unknown" });
});

test("D3: a missing Cellar header stops the sheet before any write and shows the one-line message", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(3)));
  book.setCell("Transactions", 0, col("Description"), "Memo"); // the user renamed it
  const writes = book.writes.length;
  const err = await upsertTable(book.ctx, txPlan(txns(4))).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SheetLayoutError);
  assert.strictEqual(book.writes.length, writes, "nothing written");
  assert.strictEqual(writeFailureCopy(describeWriteFailure(err)), `The Transactions sheet is missing Cellar's "Description" column. Restore it, or rename the sheet to start a fresh one.`);
});

test("D4: the old layout writes nothing and says so; nothing is deleted", async () => {
  const oldHeaders = ["id", "accountId", "postedDate", "transactedDate", "amount", "currency", "description", "merchant", "status", "categoryId"];
  for (const tname of ["PaneTransactions", "Cellar_Transactions"]) {
    const book = fakeBook();
    book.seedTable("Transactions", tname, oldHeaders, [["t1", "a1", "2026-09-01", "2026-09-01", -1, "USD", "Coffee", "Shop", "POSTED", ""]]);
    const err = await upsertTable(book.ctx, txPlan(txns(2))).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof SheetLayoutError, tname);
    assert.strictEqual(book.writes.length, 0);
    assert.strictEqual(writeFailureCopy(describeWriteFailure(err)), "This sheet uses Cellar's old layout. Rename or delete the Transactions sheet, then refresh to create the new one.");
    assert.strictEqual(book.cell("Transactions", 1, 6)?.v, "Coffee");
  }
  // Balances: the old balanceId header.
  const book = fakeBook();
  book.seedTable("Balance History", "PaneBalanceHistory", ["balanceId", "accountId", "pulledAt", "current", "available"], [["b1", "a1", "t", 1, 1]]);
  await assert.rejects(upsertTable(book.ctx, { ...BALANCE_HISTORY_SHEET, rows: [] }), (e: unknown) => e instanceof SheetLayoutError && e.problem.reason === "old");
});

test("D4: after the old sheet is renamed, a fresh one is made; its table gets a free name", async () => {
  const book = fakeBook();
  book.seedTable("Transactions", "PaneTransactions", ["id", "postedDate"], [["t1", "2026-09-01"]]);
  book.seedTable("Old Cellar transactions", "Cellar_Transactions", ["id", "postedDate"]);
  book.renameSheet("Transactions", "Old Transactions");
  await upsertTable(book.ctx, txPlan(txns(2)));
  const t = book.table("Transactions", "Cellar_Transactions2");
  assert.deepStrictEqual(ids(t), ["t0000", "t0001"]);
  assert.deepStrictEqual(await upsertTable(book.ctx, txPlan(txns(3))), { added: 1, updated: 0, removed: 0 }, "the next refresh finds that table by prefix");
  assert.strictEqual(book.cell("Old Transactions", 1, 1)?.v, "2026-09-01");
});

test("a sheet with other data and no Cellar table is refused before any write", async () => {
  const book = fakeBook();
  book.addSheet("Accounts");
  book.setCell("Accounts", 0, 0, "my budget");
  const err = await upsertTable(book.ctx, { ...ACCOUNTS_SHEET, rows: [] }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SheetLayoutError && err.problem.reason === "occupied");
  assert.strictEqual(book.cell("Accounts", 0, 0)?.v, "my budget");
  assert.strictEqual(book.writes.length, 0);
});

test("Balance History: known Balance IDs update, new ones append, re-running adds nothing", async () => {
  const book = fakeBook();
  const plan = (rows: Cell[][]): SheetPlan => ({ ...BALANCE_HISTORY_SHEET, rows });
  const row = (id: string) => balanceRows([{ balanceId: id, accountId: "a1", pulledAt: "2026-10-01T00:00:00.000Z", current: 1, available: 1 }], ACCOUNTS)[0]!;
  assert.deepStrictEqual(await upsertTable(book.ctx, plan([row("b1"), row("b2")])), { added: 2, updated: 0, removed: 0 });
  assert.deepStrictEqual(await upsertTable(book.ctx, plan([row("b2"), row("b3")])), { added: 1, updated: 0, removed: 0 });
  assert.deepStrictEqual(await upsertTable(book.ctx, plan([row("b2"), row("b3")])), { added: 0, updated: 0, removed: 0 });
  assert.deepStrictEqual(book.table("Balance History", "Cellar_BalanceHistory").slice(1).map((r) => r[5]), ["b1", "b2", "b3"]);
});

test("an empty first refresh makes a header-only table that a later refresh fills from its blank row", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan([]));
  assert.deepStrictEqual(await upsertTable(book.ctx, txPlan(txns(2))), { added: 2, updated: 0, removed: 0 });
  assert.deepStrictEqual(ids(book.table(...T)), ["t0000", "t0001"]);
});

// --- Holdings: a snapshot sheet (investments research §7) ---
const HOLDING_H = HOLDING_COLUMNS.map((c) => c.header);
const hcol = (h: string) => HOLDING_H.indexOf(h);
const holding = (id: string, extra: Record<string, unknown> = {}) => ({ id, accountId: "a2", symbol: "VTI", holdingName: "Total Market ETF", securityId: "123456789", securityIdType: "CUSIP", holdingType: "ETF", units: 10, currentUnitPrice: 250, marketValue: 2500, currencyCode: "USD", ...extra });
const hPlan = (rows: Record<string, unknown>[]): SheetPlan => ({ ...HOLDINGS_SHEET, rows: holdingRows(rows, ACCOUNTS) });
const HT = ["Holdings", "Cellar_Holdings"] as const;

test("Holdings columns: the Holding ID is the one key; nothing is reserved now that lots fill the basis columns", () => {
  assert.deepStrictEqual(HOLDING_COLUMNS.filter((c) => c.isKey).map((c) => c.header), ["Holding ID"]);
  assert.deepStrictEqual(HOLDING_COLUMNS.filter((c) => c.reserved).map((c) => c.header), []);
});

test("Holdings: values, derived price is marked, security ID reads CUSIP 123456789, cost basis and gain stay blank without lots", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, hPlan([holding("h1"), holding("h2", { currentUnitPrice: undefined, units: 4, marketValue: 100, symbol: undefined, holdingName: undefined, description: "Money Market", securityId: undefined })]));
  const t = book.table(...HT);
  assert.deepStrictEqual(t[0], HOLDING_H);
  const [a, b] = [t[1]!, t[2]!];
  assert.deepStrictEqual([a[hcol("Account ID")], a[hcol("Ticker")], a[hcol("Security ID")], a[hcol("Shares")], a[hcol("Price")], a[hcol("Price source")], a[hcol("Market value")]], ["a2", "VTI", "CUSIP 123456789", 10, 250, "Reported", 2500]);
  assert.deepStrictEqual([b[hcol("Name")], b[hcol("Ticker")], b[hcol("Security ID")], b[hcol("Price")], b[hcol("Price source")]], ["Money Market", "", "", 25, "Derived"]);
  for (const h of ["Cost basis", "Basis source", "Gain/loss", "Gain/loss %"]) for (const r of [a, b]) assert.strictEqual(r[hcol(h)], "", `${h} is blank, never zero`);
  assert.strictEqual(holdingRows([holding("h3", { units: 0, currentUnitPrice: undefined })], ACCOUNTS)[0]![hcol("Price")], "", "no price from 0 shares");
});

test("Holdings: a sold position disappears on the next refresh; the rest keep their rows, a user row without an ID stays", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, hPlan([holding("h1"), holding("h2"), holding("h3")]));
  book.setCell("Holdings", 4, hcol("Account"), "my note"); // a row typed under the table is outside it; the table has 3 rows
  assert.deepStrictEqual(await upsertTable(book.ctx, hPlan([holding("h1", { units: 11 }), holding("h3")])), { added: 0, updated: 1, removed: 1 });
  const t = book.table(...HT);
  assert.deepStrictEqual(t.slice(1).map((r) => r[hcol("Holding ID")]), ["h1", "h3"]);
  assert.strictEqual(t[1]![hcol("Shares")], 11);
  assert.deepStrictEqual(await upsertTable(book.ctx, hPlan([holding("h3"), holding("h4")])), { added: 1, updated: 0, removed: 1 });
  assert.deepStrictEqual(book.table(...HT).slice(1).map((r) => r[hcol("Holding ID")]), ["h3", "h4"]);
});

// --- Tax lots (PRI-654): basis and gain are computed here, from opened lots ---
const lot = (id: string, extra: Record<string, unknown> = {}) => ({ id, holdingId: "h1", originalPurchaseDate: "2024-01-15", quantity: 4, purchasedPrice: 100, costBasis: 400, currentValue: 1000, positionType: "LONG", ...extra });
const LOT_H = TAX_LOT_COLUMNS.map((c) => c.header);
const lcol = (h: string) => LOT_H.indexOf(h);
const hcells = (lots: Record<string, unknown>[], h = holding("h1")) => holdingRows([h], ACCOUNTS, lots)[0]!;

test("Holdings: cost basis is the sum of the lots, gain is market value less basis", () => {
  const r = hcells([lot("l1"), lot("l2", { costBasis: 600 })]);
  assert.deepStrictEqual([r[hcol("Cost basis")], r[hcol("Basis source")], r[hcol("Gain/loss")], r[hcol("Gain/loss %")]], [1000, "Lots", 1500, "150.00%"]);
});

test("Holdings: a missing broker basis falls back to quantity x price and says so; a lot with neither blanks the position", () => {
  const r = hcells([lot("l1", { costBasis: undefined })]);
  assert.deepStrictEqual([r[hcol("Cost basis")], r[hcol("Basis source")]], [400, "Lots (shares x price)"]);
  const bad = hcells([lot("l1"), lot("l2", { costBasis: undefined, purchasedPrice: undefined })]);
  for (const h of ["Cost basis", "Basis source", "Gain/loss", "Gain/loss %"]) assert.strictEqual(bad[hcol(h)], "", `${h} blank, never a partial sum`);
});

test("Holdings: lots of another position are ignored; zero basis gives a gain but no percentage", () => {
  assert.strictEqual(hcells([lot("l1", { holdingId: "h9" })])[hcol("Cost basis")], "");
  const z = hcells([lot("l1", { costBasis: 0 })]);
  assert.deepStrictEqual([z[hcol("Cost basis")], z[hcol("Gain/loss")], z[hcol("Gain/loss %")]], [0, 2500, ""]);
});

test("lotTerm: more than a year is Long, exactly a year is Short; no date, no term", () => {
  const today = new Date("2026-10-13T12:00:00Z");
  assert.strictEqual(lotTerm("2025-10-12", today), "Long");
  assert.strictEqual(lotTerm("2025-10-13", today), "Short");
  assert.strictEqual(lotTerm("2025-10-14", today), "Short");
  assert.strictEqual(lotTerm(undefined, today), undefined);
});

test("Tax Lots: rows join the position, the term is derived, lots replace per refresh, text stays text", async () => {
  const today = new Date("2026-10-13T12:00:00Z");
  const book = fakeBook();
  const plan = (lots: Record<string, unknown>[]): SheetPlan => ({ ...TAX_LOTS_SHEET, rows: taxLotRows(lots, [holding("h1")], ACCOUNTS, today) });
  await upsertTable(book.ctx, plan([lot("l1"), lot("l2", { originalPurchaseDate: "2026-03-01", positionType: "=1+1", costBasis: undefined })]));
  const T = ["Tax Lots", "Cellar_TaxLots"] as const;
  let t = book.table(...T);
  assert.deepStrictEqual(t[0], LOT_H);
  assert.deepStrictEqual([t[1]![lcol("Ticker")], t[1]![lcol("Term")], t[1]![lcol("Cost basis")], t[1]![lcol("Gain/loss")]], ["VTI", "Long", 400, 600]);
  assert.deepStrictEqual([t[2]![lcol("Term")], t[2]![lcol("Cost basis")], t[2]![lcol("Position type")]], ["Short", 400, "=1+1"]);
  assert.ok(!book.cell("Tax Lots", 2, lcol("Position type"))?.formula);
  assert.deepStrictEqual([t[1]![lcol("Basis source")], t[2]![lcol("Basis source")]], ["Broker", "Shares x price"]);
  await upsertTable(book.ctx, plan([lot("l3")]));
  t = book.table(...T);
  assert.deepStrictEqual(t.slice(1).map((r) => r[lcol("Lot ID")]).filter(Boolean), ["l3"]);
  assert.deepStrictEqual(taxLotRows([lot("l4", { holdingId: "gone" })], [holding("h1")], ACCOUNTS, today), [], "a lot with no position is not written");
});

test("Tax Lots: a lot with costBasis null shows the derived basis marked, and no basis source when nothing is known", () => {
  const today = new Date("2026-10-13T12:00:00Z");
  const rows = taxLotRows([lot("l1", { costBasis: null }), lot("l2", { costBasis: null, purchasedPrice: null })], [holding("h1")], ACCOUNTS, today);
  assert.deepStrictEqual([rows[0]![lcol("Cost basis")], rows[0]![lcol("Basis source")]], [400, "Shares x price"]);
  assert.deepStrictEqual([rows[1]![lcol("Cost basis")], rows[1]![lcol("Basis source")], rows[1]![lcol("Gain/loss")]], ["", "", ""]);
});

test("Holdings: provider text starting with = stays text (T-CLIENT-2)", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, hPlan([holding("h1", { symbol: "=1+1", holdingName: '=HYPERLINK("https://example.invalid","x")' })]));
  await upsertTable(book.ctx, hPlan([holding("h1", { symbol: "=1+1", holdingName: "@SUM(A1)" }), holding("h2", { symbol: "+1" })]));
  for (let i = 1; i <= 2; i++) for (let j = 0; j < HOLDING_COLUMNS.length; j++) assert.ok(!book.cell("Holdings", i, j)?.formula, `row ${i} col ${j}`);
  assert.deepStrictEqual(book.table(...HT).slice(1).map((r) => [r[hcol("Ticker")], r[hcol("Name")]]), [["=1+1", "@SUM(A1)"], ["+1", "Total Market ETF"]]);
});

test("Holdings: an empty snapshot clears the rows; transactions are never pruned", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, hPlan([holding("h1"), holding("h2")]));
  await upsertTable(book.ctx, hPlan([]));
  assert.ok(book.table(...HT).slice(1).every((r) => r[hcol("Holding ID")] === ""));
  await upsertTable(book.ctx, txPlan(txns(3)));
  await upsertTable(book.ctx, txPlan(txns(1)));
  assert.strictEqual(ids(book.table(...T)).length, 3);
});

// --- Investment Transactions (investments research §7) ---
const IT_H = INVESTMENT_TRANSACTION_COLUMNS.map((c) => c.header);
const itcol = (h: string) => IT_H.indexOf(h);
const itx = (id: string, extra: Record<string, unknown> = {}) => ({ id, accountId: "a2", isInvestment: true, status: "posted", transactedDate: "2026-09-01T14:00:00Z", postedDate: "2026-09-02", transactionType: "PURCHASED", symbol: "VTI", securityId: "123456789", securityIdType: "CUSIP", units: 10, unitPrice: 250, fees: 0, commission: 4.95, amount: -2504.95, description: "Buy VTI", ...extra });
const itPlan = (rows: Record<string, unknown>[]): SheetPlan => ({ ...INVESTMENT_TRANSACTIONS_SHEET, rows: investmentTransactionRows(rows, ACCOUNTS) });
const ITT = ["Investment Transactions", "Cellar_InvestmentTransactions"] as const;

test("Investment Transactions: Transaction ID is the one key, and there is no trade or settlement date column", () => {
  assert.deepStrictEqual(INVESTMENT_TRANSACTION_COLUMNS.filter((c) => c.isKey).map((c) => c.header), ["Transaction ID"]);
  assert.ok(!IT_H.some((h) => /trade|settle/i.test(h)));
  assert.match(INVESTMENT_TRANSACTIONS_SHEET.headerNote!.text, /trade date or a settlement date/);
});

test("Investment Transactions: only investment rows, values in place, Akoya's type kept, and a pending row updates when it posts", async () => {
  const book = fakeBook();
  const rows = [itx("t1"), itx("t2", { transactionType: "DIVIDEND", incomeType: "DIVIDEND", units: undefined, unitPrice: undefined, commission: undefined, amount: 12.4, status: "pending", postedDate: undefined }), { id: "d1", accountId: "a2", isInvestment: false, amount: -5, postedDate: "2026-09-01" }];
  await upsertTable(book.ctx, itPlan(rows));
  const t = book.table(...ITT);
  assert.deepStrictEqual(t[0], IT_H);
  assert.strictEqual(t.length, 3, "the deposit row is not here");
  const [a, b] = [t[1]!, t[2]!];
  assert.deepStrictEqual([a[itcol("Type")], a[itcol("Ticker")], a[itcol("Security ID")], a[itcol("Shares")], a[itcol("Price")], a[itcol("Commission")], a[itcol("Amount")]], ["PURCHASED", "VTI", "CUSIP 123456789", 10, 250, 4.95, -2504.95]);
  assert.deepStrictEqual([b[itcol("Type")], b[itcol("Income type")], b[itcol("Shares")], b[itcol("Posted date")]], ["DIVIDEND", "DIVIDEND", "", ""]);
  await upsertTable(book.ctx, itPlan([itx("t2", { transactionType: "DIVIDEND", incomeType: "DIVIDEND", units: undefined, amount: 12.4, postedDate: "2026-09-03" })]));
  const after = book.table(...ITT);
  assert.strictEqual(after.length, 3, "updated in place, not appended");
  assert.notStrictEqual(after[2]![itcol("Posted date")], "");
});

// --- Category Mapping (PRI-1568) ---
const PC = "Category Mapping";
const withCat = (n: number, cat: (i: number) => string | undefined = (i) => `Cat ${i}`) => transactionRows(Array.from({ length: n }, (_, i) => txn(i, -12.5, `Coffee ${i}`, { paneCategory: cat(i) })), ACCOUNTS);

test("Category Mapping: a new sheet puts it directly after Amount, as a Text column", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(withCat(2)));
  const t = book.table(...T);
  assert.strictEqual(t[0]![col("Amount") + 1], PC);
  assert.strictEqual(t[1]![col(PC)], "Cat 0");
  assert.strictEqual(book.cell("Transactions", 1, col(PC))?.fmt, "@");
});

test("Category Mapping: no match is blank, and a name starting with = is stored as text, not a formula", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(withCat(2, (i) => (i === 0 ? "=HYPERLINK(\"x\")" : undefined))));
  const t = book.table(...T);
  assert.strictEqual(t[1]![col(PC)], "=HYPERLINK(\"x\")");
  assert.strictEqual(book.cell("Transactions", 1, col(PC))?.formula, false);
  assert.strictEqual(t[2]![col(PC)], "");
});

test("Category Mapping: an existing table without it gets it on the right edge; user columns and values do not move", async () => {
  const book = fakeBook();
  const without = H.filter((h) => h !== PC);
  const old = transactionRows([txn(0), txn(1)], ACCOUNTS).map((r) => r.filter((_, i) => i !== col(PC)));
  book.seedTable("Transactions", "Cellar_Transactions", [...without, "Category"], old.map((r, i) => [...r, `mine-${i}`]));
  book.setCell("Transactions", 1, without.length + 2, "beside"); // a free cell next to the table
  const added = await upsertTable(book.ctx, txPlan(withCat(3)));
  assert.deepStrictEqual(added, { added: 1, updated: 2, removed: 0 });
  const t = book.table(...T);
  assert.deepStrictEqual(t[0], [...without, "Category", PC]);
  const pc = without.length + 1;
  assert.deepStrictEqual(t.slice(1).map((r) => r[pc]), ["Cat 0", "Cat 1", "Cat 2"]);
  assert.deepStrictEqual(t.slice(1, 3).map((r) => r[without.length]), ["mine-0", "mine-1"], "the user's Category column is untouched");
  assert.strictEqual(t[3]![without.length], "", "an appended row gets a blank user cell");
  assert.strictEqual(book.cell("Transactions", 1, without.length + 3)?.v, "beside");
  assert.strictEqual(book.cell("Transactions", 1, pc)?.fmt, "@");
});

test("Category Mapping: a user's own Category column beside it is never read or written", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(withCat(3)));
  book.widen("Transactions", "Cellar_Transactions", "Category");
  const user = TRANSACTION_COLUMNS.length;
  for (let i = 1; i <= 3; i++) book.setCell("Transactions", i, user, `own-${i}`);
  await upsertTable(book.ctx, txPlan(withCat(3, (i) => `New ${i}`)));
  const t = book.table(...T);
  assert.deepStrictEqual(t.slice(1).map((r) => r[user]), ["own-1", "own-2", "own-3"]);
  assert.deepStrictEqual(t.slice(1).map((r) => r[col(PC)]), ["New 0", "New 1", "New 2"], "a changed rule shows on refresh, in place");
  assert.strictEqual(t[0]![user], "Category");
});

test("Category Mapping: deleted by the user, it is re-added on the next refresh; other missing headers still refuse", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(withCat(2)));
  book.setCell("Transactions", 0, col(PC), "Renamed by user"); // gone as far as Pane can tell
  await upsertTable(book.ctx, txPlan(withCat(2)));
  const t = book.table(...T);
  assert.strictEqual(t[0]![TRANSACTION_COLUMNS.length], PC);
  assert.deepStrictEqual(t.slice(1).map((r) => r[TRANSACTION_COLUMNS.length]), ["Cat 0", "Cat 1"]);
  assert.strictEqual(t[0]![col(PC)], "Renamed by user", "no other column moved");

  book.setCell("Transactions", 0, col("Description"), "Memo");
  const writes = book.writes.length;
  const err = await upsertTable(book.ctx, txPlan(withCat(2))).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SheetLayoutError);
  assert.strictEqual(book.writes.length, writes, "nothing written");
});

test("Category Mapping: a 'Pane category' column from an earlier build is renamed in place, no duplicate", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(withCat(2)));
  book.setCell("Transactions", 0, col(PC), "Pane category");
  book.setCell("Transactions", 1, col(PC), "Old 0");
  await upsertTable(book.ctx, txPlan(withCat(2)));
  const t = book.table(...T);
  assert.strictEqual(t[0]!.length, TRANSACTION_COLUMNS.length, "no extra column");
  assert.strictEqual(t[0]![col(PC)], PC);
  assert.deepStrictEqual(t.slice(1).map((r) => r[col(PC)]), ["Cat 0", "Cat 1"]);
});

test("Category Mapping: a refresh that refuses does not rename the earlier 'Pane category' header", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(withCat(2)));
  book.setCell("Transactions", 0, col(PC), "Pane category");
  book.setCell("Transactions", 0, col("Description"), "Memo");
  const writes = book.writes.length;
  const err = await upsertTable(book.ctx, txPlan(withCat(2))).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SheetLayoutError);
  assert.strictEqual(book.writes.length, writes, "nothing written");
  assert.strictEqual(book.table(...T)[0]![col(PC)], "Pane category");
});

test("counts: an unchanged re-run reports nothing, a changed row counts once, a new row and a sold row count", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, hPlan([holding("h1"), holding("h2")]));
  assert.deepStrictEqual(await upsertTable(book.ctx, hPlan([holding("h1"), holding("h2")])), { added: 0, updated: 0, removed: 0 });
  assert.deepStrictEqual(await upsertTable(book.ctx, hPlan([holding("h1", { units: 9 }), holding("h3")])), { added: 1, updated: 1, removed: 1 });
});

// PRI-1724: the automatic path writes nothing when nothing changed, and only the rows that differ otherwise.
test("skipUnchanged: an identical refill sends no write, and a changed row is the only one written", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(3)));
  book.writes.length = 0;
  const same = await upsertTable(book.ctx, { ...txPlan(txns(3)), skipUnchanged: true });
  assert.deepStrictEqual(same, { added: 0, updated: 0, removed: 0 });
  assert.deepStrictEqual(book.writes, [], "no values or formats were written");
  const rows = transactionRows([txn(0), txn(1, -99), txn(2), txn(3)], ACCOUNTS);
  const out = await upsertTable(book.ctx, { ...txPlan(rows), skipUnchanged: true });
  assert.deepStrictEqual(out, { added: 1, updated: 1, removed: 0 });
  assert.strictEqual(book.table(...T)[2]![col("Amount")], -99);
  assert.strictEqual(book.table(...T).length, 5);
});

// ---- PRI-1739: tables named Pane_* by an earlier build are renamed in place to Cellar_* -------------------------------

const tableNames = (book: ReturnType<typeof fakeBook>) => book.names();

test("PRI-1739: a Pane_Transactions workbook refreshes cleanly and ends up as Cellar_Transactions, user data intact", async () => {
  const book = fakeBook();
  const headers = H.map((h) => (h === "Category Mapping" ? "Pane category" : h));
  const userCol = headers.length;
  const rows = txns(2).map((r, i) => [...r.map((v) => v), `note ${i}`]);
  book.seedTable("Transactions", "Pane_Transactions", [...headers, "Notes"], rows.map((r, i) => (i === 0 ? r.map((v, j) => (j === col("Category Mapping") ? "Old cat" : v)) : r)));
  const writesBefore = book.writes.length;
  const counts = await upsertTable(book.ctx, txPlan(txns(3)));
  assert.deepStrictEqual(counts, { added: 1, updated: 1, removed: 0 }, "one new row added, the row with the stale category updated, no duplicates");
  assert.ok(book.writes.length > writesBefore);
  assert.deepStrictEqual(tableNames(book), ["Cellar_Transactions"]);
  const t = book.table("Transactions", "Cellar_Transactions");
  assert.strictEqual(t[0]![col("Category Mapping")], "Category Mapping", "legacy header renamed too");
  assert.strictEqual(t[0]![userCol], "Notes", "the user's column is still there");
  assert.deepStrictEqual(ids(t), ["t0000", "t0001", "t0002"]);
  assert.deepStrictEqual([t[1]![userCol], t[2]![userCol]], ["note 0", "note 1"], "user cells stay on their rows");
});

test("PRI-1739: the number after the old name is kept (Pane_Accounts2 becomes Cellar_Accounts2)", async () => {
  const book = fakeBook();
  const headers = ACCOUNT_COLUMNS.map((c) => c.header);
  book.seedTable("Accounts", "Pane_Accounts2", headers, []);
  await upsertTable(book.ctx, { ...ACCOUNTS_SHEET, rows: [] });
  assert.deepStrictEqual(tableNames(book), ["Cellar_Accounts2"]);
});

test("PRI-1739: with Pane_X and Cellar_X both on the sheet, the Cellar one is written and nothing is renamed or refused", async () => {
  const book = fakeBook();
  await upsertTable(book.ctx, txPlan(txns(2)));
  book.seedPlain("Transactions", "Pane_Transactions", ["a", "b"], 12);
  assert.deepStrictEqual(tableNames(book).sort(), ["Cellar_Transactions", "Pane_Transactions"]);
  await upsertTable(book.ctx, txPlan(txns(3)));
  assert.deepStrictEqual(tableNames(book).sort(), ["Cellar_Transactions", "Pane_Transactions"]);
  assert.deepStrictEqual(ids(book.table("Transactions", "Cellar_Transactions")), ["t0000", "t0001", "t0002"]);
});

test("PRI-1739: a refresh that refuses does not rename the Pane_ table", async () => {
  const book = fakeBook();
  book.seedTable("Transactions", "Pane_Transactions", H.filter((h) => h !== "Description"), []);
  const err = await upsertTable(book.ctx, txPlan(txns(2))).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SheetLayoutError);
  assert.deepStrictEqual(tableNames(book), ["Pane_Transactions"]);
});

test("PRI-1739: the old-layout table name (PaneTransactions) is still refused, not renamed", async () => {
  const book = fakeBook();
  book.seedTable("Transactions", "PaneTransactions", H, []);
  await assert.rejects(upsertTable(book.ctx, txPlan(txns(1))), (e: unknown) => e instanceof SheetLayoutError && e.problem.reason === "old");
  assert.deepStrictEqual(tableNames(book), ["PaneTransactions"]);
});

test("PRI-1739: a Cellar_ name already used on another sheet is not taken over; the table keeps its Pane_ name", async () => {
  const book = fakeBook();
  book.seedTable("Elsewhere", "Cellar_Transactions", ["x"], []);
  book.seedTable("Transactions", "Pane_Transactions", H, []);
  await upsertTable(book.ctx, txPlan(txns(1)));
  assert.deepStrictEqual(tableNames(book).sort(), ["Cellar_Transactions", "Pane_Transactions"]);
});
