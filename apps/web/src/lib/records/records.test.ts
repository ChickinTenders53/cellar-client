// The record cache, the frame parser and the search, against e2e/keys-server.mjs and the synthetic fixtures.
// Nothing here uses the wall clock: the cache takes an injected `now`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecordCache, MAX_AGE_MS, MAX_CONCURRENT_READS } from "./cache.ts";
import { FrameError, parseFrame } from "@pane/excel-addin";
import { readSealed, SealedApiError } from "./sealed-api.ts";
import { balanceHistory } from "./history.ts";
import type { Category } from "./models.ts";
import { categorize, rulesFrom, searchTransactions, UNCATEGORIZED } from "./search.ts";
import { frame } from "../../../e2e/sealed-fixtures.mjs";
import { world } from "./records-world.ts";


test("parseFrame reads a v2 frame with meta and refuses anything that is not exactly one", () => {
  const id = "b0000001-0000-4000-8000-000000000000";
  const meta = { account_id: "a0000001-0000-4000-8000-000000000000", status: "posted", category_id: null, priority: 3 };
  const ok = parseFrame(frame([{ id, seq: "18446744073709551615", sealed: Buffer.from([1, 2, 3, 4]), meta }], true));
  assert.equal(ok.hasMore, true);
  assert.deepEqual(ok.rows.map((r) => [r.id, r.seq, [...r.sealed], r.meta]), [[id, "18446744073709551615", [1, 2, 3, 4], meta]]);
  const good = frame([{ id, seq: 1, sealed: Buffer.from([9]), meta: { status: "posted" } }]);
  const metaAt = 6 + 28 + 1; // offset of meta_length in a one-record frame with one sealed byte
  const withMeta = (m: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(m.length);
    return Buffer.concat([good.subarray(0, metaAt), len, m]);
  };
  const v1 = Buffer.from(good.subarray(0, metaAt));
  v1[0] = 1;
  const overlong = Buffer.from(good);
  overlong.writeUInt32BE(good.length, metaAt); // claims more meta bytes than remain
  const cases = [
    good.subarray(0, good.length - 1),
    Buffer.concat([good, Buffer.from([0])]),
    Buffer.from([1, 0, 0, 0, 0, 0]),
    Buffer.from([3, 0, 0, 0, 0, 0]),
    Buffer.from([2, 2, 0, 0, 0, 0]),
    Buffer.alloc(3),
    v1, // a v1 frame
    good.subarray(0, metaAt + 2), // truncated meta_length
    overlong,
    withMeta(Buffer.from("not json")),
    withMeta(Buffer.from("[1,2]")),
    withMeta(Buffer.from("null")),
    withMeta(Buffer.from('{"a":{"b":1}}')),
    withMeta(Buffer.from([0xff, 0xfe])),
  ];
  for (const bad of cases) assert.throws(() => parseFrame(new Uint8Array(bad)), FrameError);
  assert.deepEqual(parseFrame(new Uint8Array(withMeta(Buffer.from("{}")))).rows[0]!.meta, {});
});

test("readSealed pages with the last seq and refuses a cursor that does not advance", async () => {
  const id = (n: number) => `b000000${n}-0000-4000-8000-000000000000`;
  const seen: string[] = [];
  const paged = async (input: string) => {
    seen.push(input);
    const after = Number(new URL(input, "http://x").searchParams.get("after"));
    return new Response(frame([{ id: id(after + 1), seq: after + 1, sealed: Buffer.from([1]) }], after < 2), { status: 200 });
  };
  const rows = await readSealed(paged, "transactions");
  assert.equal(rows.length, 3);
  assert.match(seen[1]!, /after=1&/);
  const stuck = async () => new Response(frame([{ id: id(1), seq: 1, sealed: Buffer.from([1]) }], true), { status: 200 });
  await assert.rejects(readSealed(stuck, "transactions", "1"), SealedApiError);
  await assert.rejects(readSealed(async () => new Response("{}", { status: 401 }), "transactions"), (e: SealedApiError) => e.status === 401);
});

test("readSealed retries a 429 with bounded backoff (injected sleep), honors Retry-After, never retries other errors", async () => {
  const one = () => new Response(frame([{ id: "b0000001-0000-4000-8000-000000000000", seq: 1, sealed: Buffer.from([1]) }], false), { status: 200 });
  const delays: number[] = [];
  const sleep = async (ms: number) => void delays.push(ms);
  const script = (steps: Array<() => Response>) => {
    let n = 0;
    return { fetchFn: async () => steps[n++]!(), calls: () => n };
  };
  const a = script([() => new Response("", { status: 429 }), one]);
  assert.equal((await readSealed(a.fetchFn, "transactions", "0", sleep)).length, 1);
  assert.deepEqual(delays, [250]);
  delays.length = 0;
  const b = script([() => new Response("", { status: 429, headers: { "Retry-After": "2" } }), () => new Response("", { status: 429, headers: { "Retry-After": "99" } }), one]);
  assert.equal((await readSealed(b.fetchFn, "transactions", "0", sleep)).length, 1);
  assert.deepEqual(delays, [2000, 5000]);
  const c = script([() => new Response("", { status: 429 }), () => new Response("", { status: 429 }), () => new Response("", { status: 429 }), one]);
  await assert.rejects(readSealed(c.fetchFn, "transactions", "0", sleep), (e: SealedApiError) => e.status === 429);
  assert.equal(c.calls(), 3);
  const d = script([() => new Response("", { status: 500 }), one]);
  await assert.rejects(readSealed(d.fetchFn, "transactions", "0", sleep), (e: SealedApiError) => e.status === 500);
  assert.equal(d.calls(), 1);
});

test("the cache opens transactions, categories and balances, and a refresh reads only what is newer", async () => {
  const w = await world();
  const cache = createRecordCache(w.fetchFn, () => 0);
  const first = await cache.load(w.unlocked);
  assert.equal(first.transactions.length, 4);
  assert.equal(first.categories.length, 2);
  assert.equal(first.balances.length, 2);
  assert.equal(first.accounts.length, 2);
  assert.equal(first.failed, 0);
  // Cleartext frame metadata is carried onto the opened rows.
  assert.equal(first.transactions.find((t) => t.providerTxId === "sbx-4")?.status, "pending");
  assert.equal(first.transactions.find((t) => t.providerTxId === "sbx-1")?.accountId, "a1111111-1111-4111-8111-111111111111");
  assert.equal(first.accounts.find((a) => a.name === "Sandbox Savings")?.accountType, "SAVINGS");
  assert.deepEqual(first.categories.map((c) => c.priority), [10, 20]);
  assert.equal(first.transactions.find((t) => t.amount === 2500)?.merchant, null);

  w.calls.length = 0;
  const again = await cache.load(w.unlocked);
  assert.equal(again.transactions.length, 4);
  // Each table is asked from its last seq (transactions 4, categories 102, balances 202), not from 0.
  assert.ok(w.calls.some((c) => c.includes("table=transactions&after=4&")), w.calls.join(" "));
  assert.ok(w.calls.some((c) => c.includes("table=categories&after=102&")), w.calls.join(" "));
  assert.ok(w.calls.some((c) => c.includes("table=balances&after=202&")), w.calls.join(" "));
});

test("a load never has more sealed reads in flight than the API allows a tenant (a third is a 429)", async () => {
  const w = await world();
  let inFlight = 0;
  let peak = 0;
  const limited = async (input: string, init?: RequestInit) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((r) => setImmediate(r));
      if (inFlight > MAX_CONCURRENT_READS) return new Response("{}", { status: 429 });
      return await w.fetchFn(input, init);
    } finally {
      inFlight--;
    }
  };
  const r = await createRecordCache(limited, () => 0).load(w.unlocked);
  assert.equal(r.transactions.length, 4);
  assert.equal(peak, MAX_CONCURRENT_READS);
});

test("the cache starts over when forced, when it is old, and for a different tenant", async () => {
  const w = await world();
  let clock = 1_000;
  const cache = createRecordCache(w.fetchFn, () => clock);
  await cache.load(w.unlocked);
  w.calls.length = 0;
  await cache.load(w.unlocked, { force: true });
  assert.ok(w.calls.every((c) => c.includes("after=0&")), "force re-reads from the start");
  w.calls.length = 0;
  clock += MAX_AGE_MS + 1;
  await cache.load(w.unlocked);
  assert.ok(w.calls.every((c) => c.includes("after=0&")), "an old cache re-reads from the start");
  w.calls.length = 0;
  await cache.load({ ...w.unlocked, tenant: "22222222-2222-4222-8222-222222222222" }).catch(() => undefined);
  assert.ok(w.calls.every((c) => c.includes("after=0&")), "another tenant never sees this one's cache");
});

test("a row sealed to another row id is counted and hidden, never shown half-open", async () => {
  const w = await world({ tamper: true });
  const r = await createRecordCache(w.fetchFn).load(w.unlocked);
  assert.equal(r.failed, 4, "one row per table was relocated");
  assert.equal(r.transactions.length, 3);
  assert.ok(!r.transactions.some((t) => t.providerTxId === "sbx-1"));
});

test("a failed non-forced refresh keeps what was loaded; a failed forced load empties it and the next read starts from 0", async () => {
  const w = await world({ failAfter: 6 });
  const cache = createRecordCache(w.fetchFn, () => 0);
  assert.equal((await cache.load(w.unlocked)).transactions.length, 4);
  await assert.rejects(cache.load(w.unlocked), SealedApiError);
  w.fail.after = undefined;
  w.calls.length = 0;
  assert.equal((await cache.load(w.unlocked)).transactions.length, 4);
  assert.ok(w.calls.some((c) => c.includes("table=transactions&after=4&")), "kept its cursor: " + w.calls.join(" "));

  w.fail.after = 0;
  await assert.rejects(cache.load(w.unlocked, { force: true }), SealedApiError);
  w.fail.after = undefined;
  w.calls.length = 0;
  assert.equal((await cache.load(w.unlocked)).transactions.length, 4);
  assert.ok(w.calls.every((c) => c.includes("after=0&")), "failed closed, then re-read from the start: " + w.calls.join(" "));
});

test("a forced load started while a read is in flight runs its own read afterwards, and another tenant never shares one", async () => {
  const w = await world();
  const cache = createRecordCache(w.fetchFn, () => 0);
  const first = cache.load(w.unlocked);
  const plain = cache.load(w.unlocked);
  const forced = cache.load(w.unlocked, { force: true });
  await first;
  assert.equal(await plain, await first, "a plain call shares the read in flight");
  const snap = await forced;
  assert.notEqual(snap, await first, "the forced call has its own snapshot");
  assert.equal(snap.transactions.length, 4);
  assert.equal(w.calls.length, 12, "one read of five tables and the tombstones for the first call, and a second for the forced call: " + w.calls.join(" "));
  assert.ok(w.calls.every((c) => c.includes("after=0&")), "forced read starts from 0: " + w.calls.join(" "));

  const other = { ...w.unlocked, tenant: "22222222-2222-4222-8222-222222222222" };
  const a = cache.load(w.unlocked, { force: true });
  const b = cache.load(other);
  const mine = await a;
  const theirs = await b;
  assert.notEqual(theirs, mine, "a different tenant does not receive this tenant's snapshot");
  assert.equal(theirs.transactions.length, 0, "rows sealed to another tenant do not open");
});

test("categorize applies the user's rules, earlier rules winning, and search filters in the browser", async () => {
  const w = await world();
  const data = await createRecordCache(w.fetchFn).load(w.unlocked);
  const rows = categorize(data.transactions, data.categories);
  const cat = (needle: string) => rows.find((t) => `${t.merchant} ${t.description}`.includes(needle))?.category;
  assert.equal(cat("FARMERS MARKET"), "Groceries");
  assert.equal(cat("BLUE BOTTLE"), "Coffee");
  assert.equal(cat("PAYROLL"), null);

  const find = (q: Parameters<typeof searchTransactions>[1]) => searchTransactions(rows, q).map((t) => t.amount);
  assert.deepEqual(find({ text: "" }), [2500, -4.75, -54.2, -12.5], "newest first");
  assert.deepEqual(find({ text: "coffee" }), [-4.75]);
  assert.deepEqual(find({ text: "BLUE bottle" }), [-4.75], "case-insensitive, all words");
  assert.deepEqual(find({ text: "54.20" }), [-54.2], "by amount");
  assert.deepEqual(find({ text: "market coffee" }), [], "every word must match");
  assert.deepEqual(find({ text: "", from: "2026-10-03", to: "2026-10-04" }), [-4.75], "inclusive date bounds");
  assert.deepEqual(find({ text: "", category: "Groceries" }), [-54.2]);
  assert.deepEqual(find({ text: "", category: UNCATEGORIZED }), [2500, -12.5]);
});

test("filters by account and by pending or posted", async () => {
  const w = await world();
  const data = await createRecordCache(w.fetchFn).load(w.unlocked);
  const rows = categorize(data.transactions, data.categories);
  const find = (q: Parameters<typeof searchTransactions>[1]) => searchTransactions(rows, q).map((t) => t.amount);
  const savings = data.accounts.find((a) => a.name === "Sandbox Savings")!.id;
  assert.deepEqual(find({ text: "", account: savings }), [-4.75, -12.5]);
  assert.deepEqual(find({ text: "", status: "pending" }), [-12.5]);
  assert.deepEqual(find({ text: "", status: "posted" }), [2500, -4.75, -54.2]);
  assert.deepEqual(find({ text: "", account: savings, status: "posted" }), [-4.75]);
  assert.deepEqual(find({ text: "", account: "nope" }), []);
});

test("balance history is per account, oldest first, with the change since the last pull", async () => {
  const w = await world();
  const data = await createRecordCache(w.fetchFn).load(w.unlocked);
  const checking = data.accounts.find((a) => a.name === "Sandbox Checking")!.id;
  const h = balanceHistory(data.balances, checking);
  assert.deepEqual(h.map((p) => [p.pulledAt.slice(0, 10), p.current, p.change]), [["2026-10-03", 1490, null], ["2026-10-05", 1520.25, 30.25]]);
  assert.deepEqual(balanceHistory(data.balances, data.accounts.find((a) => a.name === "Sandbox Savings")!.id), []);
});

test("categories rank by the real priority, ties by seq, instead of seq alone", () => {
  const cat = (id: string, seq: string, name: string, priority: number | null): Category => ({ id, seq, name, pattern: "shop", caseSensitive: false, priority });
  const tx = { id: "t", seq: "1", accountId: null, status: null, providerTxId: null, amount: -1, currency: null, postedAt: null, transactedAt: null, description: "corner shop", merchant: null };
  const name = (cs: Category[]) => categorize([tx], cs)[0]!.category;
  assert.equal(name([cat("a", "1", "Low", 10), cat("b", "2", "High", 20)]), "High", "later seq, higher priority wins");
  assert.equal(name([cat("a", "1", "First", 5), cat("b", "2", "Second", 5)]), "First", "a tie keeps seq order");
  assert.equal(name([cat("a", "1", "NoPriority", null), cat("b", "2", "Ranked", 1)]), "Ranked");
  assert.deepEqual(rulesFrom([cat("a", "1", "Low", 10), cat("b", "2", "High", 20)]).map((r) => r.priority), [20, 10]);
});
