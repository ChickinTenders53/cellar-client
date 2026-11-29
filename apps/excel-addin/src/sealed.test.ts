import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { FrameError, parseFrame, parseTombstoneFrame } from "./frame.ts";
import { createSealedClient } from "./sealed.ts";
import { type OpenedRecord, accountRecordRow, balanceRecordRow, holdingRecordRow, taxLotRecordRow, inRange, liveRecords, transactionRecordRow } from "./sealed-map.ts";
import { ACCOUNT_COLUMNS, ACCOUNTS_SHEET, BALANCE_HISTORY_COLUMNS, TRANSACTION_COLUMNS, balanceRows, joinBalances, toMatrix, transactionRows } from "./model.ts";

const ORIGIN = "https://pane.test";

function frame(rows: { seq: bigint; id: string; sealed: number[]; meta: object }[], hasMore = false, version = 2): Uint8Array<ArrayBuffer> {
  const parts: number[] = [version, hasMore ? 1 : 0, 0, 0, 0, rows.length];
  for (const r of rows) {
    const seq = new Uint8Array(8);
    new DataView(seq.buffer).setBigUint64(0, r.seq);
    const meta = new TextEncoder().encode(JSON.stringify(r.meta));
    const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    parts.push(...seq, ...r.id.replaceAll("-", "").match(/../g)!.map((h) => parseInt(h, 16)), ...u32(r.sealed.length), ...r.sealed, ...u32(meta.length), ...meta);
  }
  return new Uint8Array(parts);
}

const ID1 = "00000000-0000-4000-8000-000000000001";
const ID2 = "00000000-0000-4000-8000-000000000002";

test("parseFrame reads sealed bytes and metadata, and refuses anything that does not parse exactly", () => {
  const f = parseFrame(frame([{ seq: 7n, id: ID1, sealed: [1, 2, 3], meta: { account_id: "a1", status: "posted" } }], true));
  assert.equal(f.hasMore, true);
  assert.deepEqual(f.rows[0]!.meta, { account_id: "a1", status: "posted" });
  assert.deepEqual([...f.rows[0]!.sealed], [1, 2, 3]);
  assert.equal(f.rows[0]!.seq, "7");
  assert.equal(f.rows[0]!.id, ID1);
  const good = frame([{ seq: 1n, id: ID1, sealed: [9], meta: {} }]);
  assert.throws(() => parseFrame(frame([], false, 1)), FrameError, "v1 is refused");
  assert.throws(() => parseFrame(Uint8Array.from([...good, 0])), FrameError, "trailing byte");
  assert.throws(() => parseFrame(good.slice(0, good.length - 1)), FrameError, "short");
  assert.throws(() => parseFrame(frame([{ seq: 1n, id: ID1, sealed: [], meta: { a: { b: 1 } } }])), FrameError, "nested meta");
  assert.throws(() => parseFrame(Uint8Array.from([2, 2, 0, 0, 0, 0])), FrameError, "flag");
});

test("readSealed pages by seq, sends the token only as a bearer header, and never sends cookies", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const pages = [frame([{ seq: 1n, id: ID1, sealed: [1], meta: {} }], true), frame([{ seq: 2n, id: ID2, sealed: [2], meta: {} }])];
  const fake = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(pages[seen.length - 1]!, { status: 200 });
  }) as unknown as typeof fetch;
  const rows = await createSealedClient(ORIGIN, "0.1.0", fake).readSealed("pane_sst_x", "transactions");
  assert.deepEqual(rows.map((r) => r.seq), ["1", "2"]);
  assert.ok(seen[0]!.url.endsWith("/export/v1/sealed?table=transactions&after=0&limit=1000"));
  assert.ok(seen[1]!.url.includes("after=1&"));
  assert.equal(seen[0]!.init.credentials, "omit");
  assert.equal((seen[0]!.init.headers as Record<string, string>).authorization, "Bearer pane_sst_x");
  assert.ok(!seen[0]!.url.includes("pane_sst_x"), "no token in the URL");
});

test("readSealed maps 401/429 and refuses a cursor that does not advance", async () => {
  const status = (s: number) => (async () => new Response("{}", { status: s })) as unknown as typeof fetch;
  await assert.rejects(createSealedClient(ORIGIN, "1", status(401)).readSealed("t", "accounts"), (e: ApiError) => e.failure === "invalid_token");
  await assert.rejects(createSealedClient(ORIGIN, "1", status(429)).readSealed("t", "accounts"), (e: ApiError) => e.failure === "rate_limited");
  const stuck = (async () => new Response(frame([{ seq: 0n, id: ID1, sealed: [1], meta: {} }], true))) as unknown as typeof fetch;
  await assert.rejects(createSealedClient(ORIGIN, "1", stuck).readSealed("t", "accounts"), (e: ApiError) => e.failure === "bad_response");
  const junk = (async () => new Response(new Uint8Array([9, 9]))) as unknown as typeof fetch;
  await assert.rejects(createSealedClient(ORIGIN, "1", junk).readSealed("t", "accounts"), (e: ApiError) => e.failure === "bad_response");
});

test("key routes: state, enrol (409 = device_exists), grant (404 pending = null, 410 = key_gone)", async () => {
  const reply = (s: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status: s })) as unknown as typeof fetch;
  const st = await createSealedClient(ORIGIN, "1", reply(200, { tenantId: "t", tsk: { version: 1, pub: "x" }, device: null })).keyState("tok");
  assert.equal(st.tenantId, "t");
  await assert.rejects(createSealedClient(ORIGIN, "1", reply(409, {})).enrol("tok", new Uint8Array(32), "Excel"), (e: ApiError) => e.failure === "device_exists");
  assert.equal(await createSealedClient(ORIGIN, "1", reply(404, { error: "pending" })).readGrant("tok", "d"), null);
  await assert.rejects(createSealedClient(ORIGIN, "1", reply(410, { error: "revoked" })).readGrant("tok", "d"), (e: ApiError) => e.failure === "key_gone");
  const g = await createSealedClient(ORIGIN, "1", reply(200, { version: 2, grant: btoa("hi") })).readGrant("tok", "d");
  assert.equal(g!.version, 2);
});

// The same sheets as before: the matrices come out of the existing columns unchanged.
const acct = { id: "a1", fields: { name: "mikomo Personal Checking", mask: "8282", balance_current: "100.50", balance_available: "90" }, meta: { account_type: "CHECKING", connection_id: "c1", institution_name: "mikomo", balance_as_of: "2026-09-02T10:00:00Z" } };
const bal = { id: "b1", fields: { balance_current: "120.25", balance_available: "110" }, meta: { account_id: "a1", pulled_at: "2026-09-02T10:00:00Z" } };
const txn = (id: string, status: string, posted: string | null, amount: unknown = -12.5): OpenedRecord => ({ id, fields: { amount, posted_at: posted, description: "Coffee", merchant: "Cafe" }, meta: { account_id: "a1", status, category_id: null } });

test("sealed records fill the three sheets through the unchanged columns", () => {
  const accounts = [accountRecordRow(acct)];
  const balances = [balanceRecordRow(bal)];
  assert.deepEqual(toMatrix(ACCOUNT_COLUMNS, joinBalances(accounts, balances)).map((r) => r.slice(0, 5)), [["Personal Checking ••8282", "mikomo", "Checking", 120.25, 110]]);
  assert.equal(balanceRows(balances, accounts)[0]![1], "Personal Checking ••8282");
  assert.equal(balanceRows(balances, accounts)[0]![5], "b1");
  assert.equal(balanceRows(balances, accounts)[0]![6], "a1");
  const rows = transactionRows([txn("t1", "posted", "2026-09-01"), txn("t2", "pending", "2026-09-02"), txn("t3", "posted", null)].map(transactionRecordRow), accounts);
  assert.equal(rows.length, 1, "pending and undated rows are skipped, as before");
  assert.deepEqual(rows[0]!.slice(1, 6), ["Coffee", -12.5, "", "Personal Checking ••8282", "mikomo"]);
  assert.equal(rows[0]![6], "t1");
  assert.equal(TRANSACTION_COLUMNS.length + ACCOUNT_COLUMNS.length + BALANCE_HISTORY_COLUMNS.length, 22);
  assert.equal(ACCOUNTS_SHEET.sheetName, "Accounts");
});

test("a wrong-typed or missing field is blank, not a guess; description falls back to merchant", () => {
  const r = transactionRecordRow({ id: "t", fields: { amount: {}, description: 5, merchant: "Cafe", posted_at: 3 }, meta: { account_id: null, status: "posted" } });
  assert.equal(r.amount, undefined);
  assert.equal(r.description, "Cafe");
  assert.equal(r.postedDate, undefined);
  assert.equal(r.accountId, undefined);
});

test("inRange applies From/To and the account choice on opened rows", () => {
  const rows = ["2026-08-31", "2026-09-01", "2026-09-30", "2026-10-01"].map((d, i) => transactionRecordRow(txn(`t${i}`, "posted", `${d}T00:00:00Z`)));
  assert.deepEqual(inRange(rows, { from: "2026-09-01", to: "2026-09-30" }).map((r) => r.id), ["t1", "t2"]);
  assert.equal(inRange(rows, {}).length, 4);
  assert.equal(inRange(rows, {}, new Set(["other"])).length, 0);
  assert.equal(inRange([transactionRecordRow(txn("u", "posted", null))], { from: "2026-01-01" }).length, 0);
});

function tombFrame(rows: { seq: bigint; id: string; tbl: number }[], hasMore = false, version = 3): Uint8Array<ArrayBuffer> {
  const parts: number[] = [version, hasMore ? 1 : 0, 0, 0, 0, rows.length];
  for (const r of rows) {
    const seq = new Uint8Array(8);
    new DataView(seq.buffer).setBigUint64(0, r.seq);
    parts.push(...seq, ...r.id.replaceAll("-", "").match(/../g)!.map((h) => parseInt(h, 16)), r.tbl);
  }
  return new Uint8Array(parts);
}

test("parseTombstoneFrame reads (seq, id, tbl) and refuses a sealed frame, trailing bytes and a short body", () => {
  const f = parseTombstoneFrame(tombFrame([{ seq: 9n, id: ID1, tbl: 5 }], true));
  assert.deepEqual(f, { hasMore: true, rows: [{ seq: "9", id: ID1, tbl: 5 }] });
  assert.throws(() => parseTombstoneFrame(tombFrame([], false, 2)), FrameError);
  assert.throws(() => parseFrame(tombFrame([])), FrameError, "a sealed reader refuses a tombstone frame");
  const good = tombFrame([{ seq: 1n, id: ID1, tbl: 5 }]);
  assert.throws(() => parseTombstoneFrame(Uint8Array.from([...good, 0])), FrameError);
  assert.throws(() => parseTombstoneFrame(good.slice(0, good.length - 1)), FrameError);
});

test("readTombstones pages by seq against table=tombstones", async () => {
  const seen: string[] = [];
  const pages = [tombFrame([{ seq: 4n, id: ID1, tbl: 5 }], true), tombFrame([{ seq: 6n, id: ID2, tbl: 1 }])];
  const fake = (async (url: string) => new Response(pages[seen.push(url) - 1]!)) as unknown as typeof fetch;
  const rows = await createSealedClient(ORIGIN, "1", fake).readTombstones("tok");
  assert.deepEqual(rows.map((r) => r.seq), ["4", "6"]);
  assert.ok(seen[0]!.includes("table=tombstones&after=0"));
  assert.ok(seen[1]!.includes("after=4&"));
});

test("liveRecords: per (table, id) the highest seq wins, and only holdings tombstones count", () => {
  const rec = (id: string, seq: string) => ({ id, seq });
  const tomb = (id: string, seq: string, tbl = 5) => ({ id, seq, tbl });
  assert.deepEqual(liveRecords([rec("a", "5"), rec("b", "6")], [tomb("a", "7")], 5).map((r) => r.id), ["b"], "deleted after it was written");
  assert.deepEqual(liveRecords([rec("a", "9")], [tomb("a", "7")], 5).map((r) => r.id), ["a"], "re-created after the delete");
  assert.deepEqual(liveRecords([rec("a", "5")], [tomb("a", "7", 3)], 5).map((r) => r.id), ["a"], "another table's tombstone");
  assert.deepEqual(liveRecords([rec("a", "5"), rec("a", "8")], [tomb("a", "6")], 5), [rec("a", "8")], "newest record kept");
  assert.deepEqual(liveRecords([rec("a", "5")], [tomb("a", "5")], 5), [], "a tie goes to the tombstone");
});

test("holdingRecordRow maps sealed fields; a wrong-typed number is blank", () => {
  const r = holdingRecordRow({ id: "h1", seq: "3", fields: { symbol: "VTI", units: "10", currentUnitPrice: 250.5, marketValue: null, securityIdType: "CUSIP", securityId: "1" }, meta: { account_id: "a2" } });
  assert.deepEqual([r.id, r.accountId, r.symbol, r.units, r.currentUnitPrice, r.marketValue, r.securityIdType], ["h1", "a2", "VTI", undefined, 250.5, undefined, "CUSIP"]);
});

test("transactionRecordRow: investment keys mark an investment transaction; a plain one is not", () => {
  const inv = transactionRecordRow({ id: "t1", fields: { amount: -10, posted_at: "2026-09-02", transacted_at: "2026-09-01", transactionType: "PURCHASED", symbol: "VTI", units: 2, unitPrice: 5, fees: null, commission: 0, securityId: "1", securityIdType: "CUSIP", incomeType: null, subAccountSec: "CASH" }, meta: { account_id: "a2", status: "posted" } });
  assert.deepEqual([inv.isInvestment, inv.transactionType, inv.symbol, inv.units, inv.unitPrice, inv.fees, inv.commission, inv.incomeType, inv.transactedDate], [true, "PURCHASED", "VTI", 2, 5, undefined, 0, undefined, "2026-09-01"]);
  const plain = transactionRecordRow({ id: "t2", fields: { amount: -3, posted_at: "2026-09-02" }, meta: { account_id: "a1", status: "posted" } });
  assert.equal(plain.isInvestment, false);
});

test("taxLotRecordRow maps sealed lot fields and the holding id; a wrong-typed number is blank", () => {
  const r = taxLotRecordRow({ id: "l1", seq: "9", fields: { originalPurchaseDate: "2024-01-15", quantity: 4, purchasedPrice: "100", costBasis: null, currentValue: 1000, positionType: "LONG" }, meta: { holding_id: "h1" } });
  assert.deepStrictEqual(r, { id: "l1", holdingId: "h1", originalPurchaseDate: "2024-01-15", positionType: "LONG", quantity: 4, purchasedPrice: undefined, costBasis: undefined, currentValue: 1000 });
});

const resync = (floor: unknown) => new Response(JSON.stringify({ error: "resync_required", floor }), { status: 409 });

function scripted(responses: (() => Response)[]) {
  const seen: string[] = [];
  const fake = (async (url: string) => responses[seen.push(url) - 1]!()) as unknown as typeof fetch;
  return { seen, client: createSealedClient(ORIGIN, "1", fake) };
}

test("readTombstones: a 409 resync_required restarts once from the floor and returns only the second read", async () => {
  const { seen, client } = scripted([() => resync("50"), () => new Response(tombFrame([{ seq: 51n, id: ID1, tbl: 5 }]))]);
  const rows = await client.readTombstones("tok", "10");
  assert.deepEqual(rows.map((r) => r.seq), ["51"]);
  assert.ok(seen[0]!.includes("after=10&"));
  assert.ok(seen[1]!.includes("after=50&"));
});

test("readTombstones: a 409 on page 2 drops page 1 and restarts from the floor", async () => {
  const { seen, client } = scripted([() => new Response(tombFrame([{ seq: 4n, id: ID1, tbl: 5 }], true)), () => resync("9"), () => new Response(tombFrame([{ seq: 12n, id: ID2, tbl: 1 }]))]);
  const rows = await client.readTombstones("tok");
  assert.deepEqual(rows.map((r) => r.seq), ["12"]);
  assert.ok(seen[1]!.includes("after=4&"));
  assert.ok(seen[2]!.includes("after=9&"));
});

test("readTombstones: a second 409 is bad_response, with no third request", async () => {
  const { seen, client } = scripted([() => resync("50"), () => resync("90"), () => new Response(tombFrame([]))]);
  await assert.rejects(client.readTombstones("tok", "10"), (e: ApiError) => e.failure === "bad_response");
  assert.equal(seen.length, 2);
});

test("readTombstones: a floor that is zero, equal to the cursor, below it, non-numeric, too long, over 2^63-1 or missing, or a missing body, is bad_response", async () => {
  const bad: (() => Response)[] = [
    () => resync("0"),
    () => resync("10"),
    () => resync("9"),
    () => resync("abc"),
    () => resync("-5"),
    () => resync("1.5e3"),
    () => resync(51),
    () => resync("10000000000000000000"),
    () => resync("9223372036854775808"),
    () => new Response(JSON.stringify({ error: "resync_required" }), { status: 409 }),
    () => new Response(JSON.stringify({ error: "other", floor: "50" }), { status: 409 }),
    () => new Response("", { status: 409 }),
    () => new Response("null", { status: 409 }),
  ];
  for (const r of bad) {
    const { seen, client } = scripted([r, () => new Response(tombFrame([]))]);
    await assert.rejects(client.readTombstones("tok", "10"), (e: ApiError) => e.failure === "bad_response");
    assert.equal(seen.length, 1, "no restart");
  }
  const { client } = scripted([() => resync("9223372036854775807"), () => new Response(tombFrame([]))]);
  assert.deepEqual(await client.readTombstones("tok", "10"), [], "2^63-1 is accepted");
});

test("readSealed: a 409 on a content table is not a resync", async () => {
  const { seen, client } = scripted([() => resync("50")]);
  await assert.rejects(client.readSealed("tok", "accounts"), (e: ApiError) => e.failure === "unavailable");
  assert.equal(seen.length, 1);
});
