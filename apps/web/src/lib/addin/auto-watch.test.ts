"use client"; // imports fill-engine, which the T-SEAL-1 lint allows only in client modules
// Fill while open (PRI-1724): cursors, interval, backoff, stop, write-failure pause, idle gate, request budget.
// Everything runs on a fake clock; no test reads the wall clock. Synthetic keys and records only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair, sodiumReady, type Unlocked } from "@pane/unseal";
import { sealRecord, sodiumReady as sealReady } from "@pane/seal";
import { ApiError, type FrameRow, type SealedTable, type SheetPlan, type WriteCounts, type createSealedClient } from "@pane/excel-addin";
import { createCursors } from "./check-cursors.ts";
import { fillAndAdvance, runCheck, type CheckDeps, type CheckResult } from "./auto-check.ts";
import { createFillRunner, fill, type FillResult } from "./fill-engine.ts";
import { AddinKeyError } from "./unlock.ts";
import { BACKOFF_MS, CHECK_MS, JITTER_MS, classify, createAutoWatch, hhmm, pausedMessage, statusLine, type StopReason, type WatchStatus } from "./auto-watch.ts";
import { IDLE_MS, MAX_WAIT_MS, WRITE_ECHO_MS, WriteDeferred, automaticRun, createActivity, createSheetWatcher, gatedWriter, waitUntilIdle, type Preempt } from "./idle-gate.ts";

type Client = ReturnType<typeof createSealedClient>;

/** A clock that only moves when the test moves it. Timers fire in time order; `advance` lets promises settle between them. */
function fakeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const settle = async () => {
    for (let i = 0; i < 25; i++) await Promise.resolve();
  };
  return {
    now: () => now,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(h: unknown) {
      timers.delete(h as number);
    },
    sleep: (ms: number) => new Promise<void>((resolve) => void timers.set(nextId++, { at: now + ms, fn: resolve })),
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await settle();
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
      await settle();
    },
  };
}

/** A repeatable stand-in for Math.random, so a simulated hour is the same every run. */
function lcg(seed = 7) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

const TENANT = "11111111-1111-4111-8111-111111111111";
const ACCT = "a1111111-1111-4111-8111-111111111111";
const TXN_A = "b1111111-1111-4111-8111-111111111111";
const TXN_B = "b2222222-2222-4222-8222-222222222222";
const RULE = "c1111111-1111-4111-8111-111111111111";

async function world() {
  await Promise.all([sodiumReady, sealReady]);
  const tsk = generateKeyPair(1);
  const unlocked: Unlocked = { tenant: TENANT, keyring: new Map([[1, tsk]]) };
  let n = 0;
  const row = (id: string, table: string, f: Record<string, string | number | boolean | null>, meta: FrameRow["meta"] = {}, seq?: string): FrameRow => ({ id, seq: seq ?? String(++n), sealed: sealRecord({ version: 1, publicKey: tsk.publicKey }, { tenant: TENANT, table, id }, f), meta });
  const tables: Record<SealedTable, FrameRow[]> = {
    accounts: [row(ACCT, "accounts", { name: "Synthetic Checking", mask: "0001", balance_current: "100.00", balance_available: "90.00" }, { account_type: "CHECKING", connection_id: "c1", institution_name: "Synthetic Bank", balance_as_of: "2026-10-01T12:00:00.000Z" })],
    balances: [],
    transactions: [row(TXN_A, "transactions", { amount: -4.5, posted_at: "2026-09-30", transacted_at: "2026-09-30", description: "Coffee Shop", merchant: "Coffee Shop" }, { account_id: ACCT, status: "POSTED" })],
    holdings: [],
    tax_lots: [],
    categories: [row(RULE, "categories", { name: "Coffee", pattern: "coffee", case_sensitive: false, priority: 1 })],
    overrides: [],
  };
  const addTxn = () => tables.transactions.push(row(TXN_B, "transactions", { amount: -900, posted_at: "2026-09-29", transacted_at: "2026-09-29", description: "Landlord", merchant: "Landlord" }, { account_id: ACCT, status: "POSTED" }));
  const addRule = () => tables.categories.push(row("c2222222-2222-4222-8222-222222222222", "categories", { name: "Rent", pattern: "landlord", case_sensitive: false, priority: 2 }));
  return { unlocked, tables, addTxn, addRule };
}

/** A fake server: every read is logged, and `failWith` makes the next reads throw. */
function server(w: Awaited<ReturnType<typeof world>>) {
  const reads: { table: string; after: string }[] = [];
  const ctl: { failWith: unknown } = { failWith: null };
  const client = {
    readSealed: async (_t: string, table: SealedTable, after = "0") => {
      reads.push({ table, after });
      if (ctl.failWith) throw ctl.failWith;
      return w.tables[table].filter((r) => BigInt(r.seq) > BigInt(after));
    },
    readTombstones: async (_t: string, after = "0") => {
      reads.push({ table: "tombstones", after });
      if (ctl.failWith) throw ctl.failWith;
      return [];
    },
  } as unknown as Client;
  return { client, reads, ctl };
}

function writer(failWith: () => unknown = () => null) {
  const writes: SheetPlan[][] = [];
  const write = async (plans: SheetPlan[]): Promise<WriteCounts[]> => {
    const f = failWith();
    if (f) throw f;
    writes.push(plans);
    return plans.map((p) => ({ added: p.rows.length, updated: 0, removed: 0 }));
  };
  return { writes, write };
}

const officeError = (code: string, errorLocation: string) => Object.assign(new Error(code), { code, debugInfo: { code, errorLocation } });

/** The pane's wiring, minus React: tracked, automatic-mode fills and a check over a fake server. */
function pane(w: Awaited<ReturnType<typeof world>>, s: ReturnType<typeof server>, out: ReturnType<typeof writer>) {
  const cursors = createCursors();
  const run = (token: string, unlocked: Unlocked): Promise<FillResult> => fillAndAdvance(cursors, s.client, (c) => fill({ sealed: c, token, unlocked, write: out.write, skipUnchanged: true }, { previous: null, from: "", to: "" }));
  let keyring: Unlocked | null = w.unlocked;
  const deps: CheckDeps = { hasNew: () => cursors.hasNew(s.client, "tok"), fill: () => run("tok", w.unlocked), token: () => "tok", unlocked: () => keyring };
  return { cursors, run, deps, dropKeyring: () => (keyring = null) };
}

test("cursors: a check reads each table after the highest seq seen, in order, 8 requests when nothing is new", async () => {
  const w = await world();
  const s = server(w);
  const p = pane(w, s, writer());
  assert.equal(p.cursors.ready(), false);
  assert.equal(await p.cursors.hasNew(s.client, "tok"), true, "no baseline yet: ask for a full fill, read nothing");
  assert.equal(s.reads.length, 0);
  assert.equal((await p.run("tok", w.unlocked)).ok, true);
  assert.equal(p.cursors.ready(), true);
  s.reads.length = 0;
  assert.deepEqual(await runCheck(p.deps), { kind: "unchanged" });
  assert.deepEqual(s.reads.map((r) => r.table), ["accounts", "balances", "transactions", "holdings", "tax_lots", "categories", "overrides", "tombstones"]);
  assert.equal(s.reads.length, 8);
  const seq = (t: SealedTable) => w.tables[t].at(-1)?.seq ?? "0";
  assert.equal(s.reads.find((r) => r.table === "transactions")!.after, seq("transactions"));
  assert.equal(s.reads.find((r) => r.table === "categories")!.after, seq("categories"));
});

test("cursors: new rows trigger a full fill; the cursor moves only after all sheets are written", async () => {
  const w = await world();
  const s = server(w);
  let failing: unknown = null;
  const out = writer(() => failing);
  const p = pane(w, s, out);
  await p.run("tok", w.unlocked);
  w.addTxn();
  failing = officeError("InvalidArgument", "Range.values");
  const bad = await runCheck(p.deps);
  assert.equal(bad.kind, "write_failed");
  s.reads.length = 0;
  // The failed write left the cursors alone, so the same rows are still new and the next check fills again.
  failing = null;
  const again = await runCheck(p.deps);
  assert.equal(again.kind, "filled");
  assert.equal(s.reads[0]!.table, "accounts");
  const txns = out.writes.at(-1)!.find((x) => x.sheetName === "Transactions")!;
  assert.equal(txns.rows.length, 2, "a full fill: both transactions");
  s.reads.length = 0;
  assert.deepEqual(await runCheck(p.deps), { kind: "unchanged" });
  assert.equal(s.reads.find((r) => r.table === "transactions")!.after, w.tables.transactions.at(-1)!.seq, "now it has moved");
});

test("category rules: a rule found by a check triggers a full fill that recomputes Category Mapping", async () => {
  const w = await world();
  w.addTxn();
  const s = server(w);
  const out = writer();
  const p = pane(w, s, out);
  await p.run("tok", w.unlocked);
  const cat = (plans: SheetPlan[]) => {
    const t = plans.find((x) => x.sheetName === "Transactions")!;
    const at = t.columns.findIndex((c) => c.header === "Category Mapping");
    return t.rows.map((r) => r[at] ?? "").sort();
  };
  assert.deepEqual(cat(out.writes.at(-1)!), ["", "Coffee"]);
  w.addRule();
  assert.equal((await runCheck(p.deps)).kind, "filled");
  assert.deepEqual(cat(out.writes.at(-1)!), ["Coffee", "Rent"]);
});

test("a check with no change sends no write; the automatic plans ask the writer to skip unchanged rows", async () => {
  const w = await world();
  const s = server(w);
  const out = writer();
  const p = pane(w, s, out);
  await p.run("tok", w.unlocked);
  const before = out.writes.length;
  await runCheck(p.deps);
  assert.equal(out.writes.length, before);
  assert.ok(out.writes[0]!.every((x) => x.skipUnchanged === true));
});

test("a missing token or keyring ends automatic fill; an idle-gate give-up is a deferral, not a failure", async () => {
  const w = await world();
  const p = pane(w, server(w), writer());
  await assert.rejects(runCheck({ ...p.deps, token: () => null }), (e) => e instanceof ApiError && e.failure === "invalid_token");
  p.dropKeyring();
  await assert.rejects(runCheck(p.deps), (e) => e instanceof AddinKeyError);
  const d: CheckDeps = { ...p.deps, unlocked: () => w.unlocked, hasNew: async () => true, fill: async () => Promise.reject(new WriteDeferred()) };
  assert.deepEqual(await runCheck(d), { kind: "deferred" });
});

// ---- the timer ----

function watch(results: (() => Promise<CheckResult>)[] | (() => Promise<CheckResult>), random = () => 0.5) {
  const clock = fakeClock();
  const statuses: WatchStatus[] = [];
  const stops: StopReason[] = [];
  let online: (() => void) | null = null;
  let calls = 0;
  const next = Array.isArray(results) ? results : null;
  const runCheck = () => {
    calls += 1;
    return (next ? next[Math.min(calls - 1, next.length - 1)]! : (results as () => Promise<CheckResult>))();
  };
  const w = createAutoWatch({ timers: clock, random, runCheck, onOnline: (cb) => ((online = cb), () => (online = null)), onStop: (r) => stops.push(r), onStatus: (s) => statuses.push(s) });
  return { clock, w, statuses, stops, calls: () => calls, fireOnline: () => online?.(), hasOnline: () => online !== null, last: () => statuses.at(-1)! };
}
const unchanged = async (): Promise<CheckResult> => ({ kind: "unchanged" });
const failWith = (f: ApiError["failure"]) => async (): Promise<CheckResult> => {
  throw new ApiError(f);
};

test("interval: the first check is 5 minutes after start, and every 5 minutes after, with ±30 s jitter", async () => {
  const t = watch(unchanged, () => 0.5);
  t.w.start(t.clock.now());
  await t.clock.advance(CHECK_MS - 1);
  assert.equal(t.calls(), 0);
  await t.clock.advance(1);
  assert.equal(t.calls(), 1);
  await t.clock.advance(CHECK_MS);
  assert.equal(t.calls(), 2);
  const early = watch(unchanged, () => 0);
  early.w.start(null);
  await early.clock.advance(CHECK_MS - JITTER_MS - 1);
  assert.equal(early.calls(), 0);
  await early.clock.advance(1);
  assert.equal(early.calls(), 1);
  const late = watch(unchanged, () => 0.999999);
  late.w.start(null);
  await late.clock.advance(CHECK_MS + JITTER_MS - 1);
  assert.equal(late.calls(), 0, "the latest jitter is just under +30 s");
  await late.clock.advance(1);
  assert.equal(late.calls(), 1);
});

test("backoff: 503, 429 and a network failure each wait 10, then 20, then 30 minutes (the maximum); success resets it", async () => {
  for (const f of ["unavailable", "rate_limited", "network"] as const) {
    const t = watch([failWith(f), failWith(f), failWith(f), failWith(f), unchanged]);
    t.w.start(null);
    await t.clock.advance(CHECK_MS);
    assert.equal(t.calls(), 1, f);
    const wait = async (ms: number, calls: number) => {
      await t.clock.advance(ms - 1);
      assert.equal(t.calls(), calls - 1, `${f}: not before ${ms}`);
      await t.clock.advance(1);
      assert.equal(t.calls(), calls, `${f}: at ${ms}`);
    };
    await wait(BACKOFF_MS[0], 2);
    await wait(BACKOFF_MS[1], 3);
    await wait(BACKOFF_MS[2], 4);
    await wait(BACKOFF_MS[2], 5);
    assert.deepEqual(BACKOFF_MS, [600_000, 1_200_000, 1_800_000]);
    await t.clock.advance(CHECK_MS);
    assert.equal(t.calls(), 6, `${f}: after a success the interval is 5 minutes again`);
  }
});

test("offline: the status says so and keeps the last good time; the online event checks early and recovers", async () => {
  const t = watch([failWith("network"), unchanged]);
  const start = t.clock.now();
  t.w.start(start);
  await t.clock.advance(CHECK_MS);
  assert.deepEqual(t.last(), { kind: "running", lastOkAt: start, offline: true });
  assert.equal(statusLine(t.last(), (ms) => `T${ms - start}`), "Not updated since T0 (offline)");
  t.fireOnline();
  await t.clock.advance(0);
  assert.equal(t.calls(), 2, "an early check, long before the 10-minute backoff");
  assert.deepEqual(t.last(), { kind: "running", lastOkAt: t.clock.now(), offline: false });
  assert.equal(statusLine(t.last(), () => "14:05"), "Updated 14:05");
  // A 503 is not "offline": the line stays on the last update.
  const s = watch([failWith("unavailable")]);
  s.w.start(1);
  await s.clock.advance(CHECK_MS);
  assert.equal(statusLine(s.last(), () => "14:05"), "Updated 14:05");
});

test("online while a check is running does not start a second one, and does nothing once stopped", async () => {
  let release!: () => void;
  const t = watch(() => new Promise<CheckResult>((r) => (release = () => r({ kind: "unchanged" }))));
  t.w.start(null);
  await t.clock.advance(CHECK_MS);
  t.fireOnline();
  await t.clock.advance(0);
  assert.equal(t.calls(), 1);
  release();
  await t.clock.advance(0);
  t.w.stop();
  assert.equal(t.hasOnline(), false, "the listener is removed");
});

test("401, key_gone and tenant_mismatch stop the interval for the session and say why", async () => {
  const cases: [() => Promise<CheckResult>, StopReason][] = [
    [failWith("invalid_token"), "sign_in"],
    [failWith("key_gone"), "key_gone"],
    [async () => Promise.reject(new AddinKeyError("tenant_mismatch")), "tenant_mismatch"],
    [async () => Promise.reject(new AddinKeyError("device_lost")), "key_gone"],
  ];
  for (const [check, reason] of cases) {
    const t = watch(check);
    t.w.start(5);
    await t.clock.advance(CHECK_MS);
    assert.deepEqual(t.stops, [reason]);
    assert.deepEqual(t.last(), { kind: "stopped", reason, lastOkAt: 5 });
    assert.equal(t.clock.pending(), 0, "no timer is left");
    assert.equal(t.hasOnline(), false);
    await t.clock.advance(CHECK_MS * 10);
    assert.equal(t.calls(), 1, "never checks again");
    t.fireOnline();
    await t.clock.advance(0);
    assert.equal(t.calls(), 1);
  }
  assert.deepEqual(classify(new ApiError("bad_response")), { backoff: true, offline: false });
});

test("401 through a real check: the keyring the caller drops is the only copy, and the watcher asks for it", async () => {
  const w = await world();
  const s = server(w);
  const p = pane(w, s, writer());
  await p.run("tok", w.unlocked);
  let kept: Unlocked | null = w.unlocked;
  const clock = fakeClock();
  const stops: StopReason[] = [];
  const watcher = createAutoWatch({ timers: clock, random: () => 0.5, runCheck: () => runCheck({ ...p.deps, unlocked: () => kept }), onOnline: () => () => undefined, onStop: (r) => ((kept = null), stops.push(r)), onStatus: () => undefined });
  watcher.start(clock.now());
  s.ctl.failWith = new ApiError("invalid_token");
  await clock.advance(CHECK_MS);
  assert.deepEqual(stops, ["sign_in"]);
  assert.equal(kept, null, "the opened keyring was dropped");
});

test("three identical write failures pause automatic fill; a different code or a success starts the count again", async () => {
  const failed = (code: string): (() => Promise<CheckResult>) => async () => ({
    kind: "write_failed",
    failure: { kind: "excel", code, errorLocation: "Range.values" },
    result: { ok: false, notice: "x", accounts: [], selected: new Set() },
  });
  const t = watch([failed("A"), failed("A"), failed("B"), failed("B"), unchanged, failed("B"), failed("B"), failed("B")]);
  t.w.start(null);
  for (let i = 0; i < 7; i++) await t.clock.advance(CHECK_MS);
  assert.equal(t.calls(), 7);
  assert.equal(t.last().kind, "running", "never three in a row of one code until now");
  await t.clock.advance(CHECK_MS);
  assert.equal(t.calls(), 8);
  const paused = t.last();
  assert.equal(paused.kind, "paused");
  assert.match((paused as { message: string }).message, /paused for this session.*\(B at Range\.values\)/);
  await t.clock.advance(CHECK_MS * 5);
  assert.equal(t.calls(), 8, "paused for the session");
  assert.equal(t.stops.length, 0, "a pause keeps the keyring: the user can still fill by hand");
  // The message carries the code and API location only.
  assert.doesNotMatch(pausedMessage({ kind: "excel", code: "X", errorLocation: "Y" }), /Coffee|Landlord/);
});

test("deferred and held checks leave the last update time alone", async () => {
  const t = watch([async () => ({ kind: "deferred" })]);
  t.w.start(42);
  await t.clock.advance(CHECK_MS);
  assert.deepEqual(t.last(), { kind: "running", lastOkAt: 42, offline: false });
});

test("status line: Updated hh:mm, nothing before the first update, and 'Not updated yet' when offline from the start", () => {
  const at = new Date(2026, 10, 11, 14, 5).getTime();
  assert.equal(hhmm(at), "14:05");
  assert.equal(hhmm(new Date(2026, 10, 11, 9, 7).getTime()), "09:07");
  assert.equal(statusLine({ kind: "running", lastOkAt: at, offline: false }), "Updated 14:05");
  assert.equal(statusLine({ kind: "running", lastOkAt: at, offline: true }), "Not updated since 14:05 (offline)");
  assert.equal(statusLine({ kind: "running", lastOkAt: null, offline: true }), "Not updated yet (offline)");
  assert.equal(statusLine({ kind: "running", lastOkAt: null, offline: false }), null);
  assert.equal(statusLine({ kind: "idle" }), null);
});

test("budget: a simulated hour at the 5-minute interval issues at most 100 requests", async () => {
  const w = await world();
  const s = server(w);
  const p = pane(w, s, writer());
  await p.run("tok", w.unlocked);
  s.reads.length = 0;
  const clock = fakeClock();
  const watcher = createAutoWatch({ timers: clock, random: lcg(), runCheck: () => runCheck(p.deps), onOnline: () => () => undefined, onStop: () => undefined, onStatus: () => undefined });
  watcher.start(clock.now());
  await clock.advance(3_600_000);
  assert.ok(s.reads.length >= 8 * 11 && s.reads.length <= 100, `requests in an hour: ${s.reads.length}`);
  assert.equal(s.reads.length % 8, 0);
});

// ---- the idle gate ----

test("idle gate: activity in the last 20 s postpones the write by 20 s at a time", async () => {
  const clock = fakeClock();
  const activity = createActivity(clock.now);
  const out = writer();
  const write = gatedWriter(out.write, { clock, activity });
  activity.touch();
  const p = write([]);
  await clock.advance(IDLE_MS - 1);
  assert.equal(out.writes.length, 0, "still inside the 20 s");
  activity.touch(); // typing again, 19 s in
  await clock.advance(IDLE_MS - 1 + 1);
  assert.equal(out.writes.length, 0, "the touch moved the window");
  await clock.advance(IDLE_MS);
  await p;
  assert.equal(out.writes.length, 1);
  assert.equal(createActivity(() => 0).idleFor(), Number.POSITIVE_INFINITY);
});

test("idle gate: a selection or change is the same signal; no activity at all writes at once", async () => {
  const clock = fakeClock();
  const out = writer();
  await gatedWriter(out.write, { clock, activity: createActivity(clock.now) })([]);
  assert.equal(out.writes.length, 1);
  assert.equal(clock.pending(), 0, "no waiting");
});

test("idle gate: after 10 minutes of waiting the write is deferred to the next check", async () => {
  const clock = fakeClock();
  const activity = createActivity(clock.now);
  const out = writer();
  activity.touch();
  const p = gatedWriter(out.write, { clock, activity })([]);
  const outcome = p.then(() => "wrote", (e) => (e instanceof WriteDeferred ? "deferred" : "other"));
  for (let waited = 0; waited < MAX_WAIT_MS; waited += IDLE_MS / 2) {
    activity.touch(); // the user never stops
    await clock.advance(IDLE_MS / 2);
  }
  assert.equal(await outcome, "deferred");
  assert.equal(out.writes.length, 0);
  assert.equal(await waitUntilIdle(clock, createActivity(clock.now), clock.now() - MAX_WAIT_MS), "deferred");
});

test("edit mode: InvalidOperationInCellEditMode is retried like activity, then written", async () => {
  const clock = fakeClock();
  const activity = createActivity(clock.now);
  let tries = 0;
  const out = writer(() => (++tries <= 2 ? officeError("InvalidOperationInCellEditMode", "Range.values") : null));
  const p = gatedWriter(out.write, { clock, activity })([]);
  await clock.advance(IDLE_MS * 3);
  await p;
  assert.equal(tries, 3);
  assert.equal(out.writes.length, 1);
  // Any other Office error is the writer's failure and passes through at once.
  const bad = gatedWriter(writer(() => officeError("InvalidArgument", "Range.values")).write, { clock, activity });
  await assert.rejects(bad([]), (e) => (e as { code?: string }).code === "InvalidArgument");
});

test("edit mode that never ends is deferred inside the same 10 minutes", async () => {
  const clock = fakeClock();
  const out = writer(() => officeError("InvalidOperationInCellEditMode", "Range.values"));
  const outcome = gatedWriter(out.write, { clock, activity: createActivity(clock.now) })([]).then(() => "wrote", (e) => (e instanceof WriteDeferred ? "deferred" : "other"));
  await clock.advance(MAX_WAIT_MS + IDLE_MS);
  assert.equal(await outcome, "deferred");
});

test("our own write is not the user's activity (the event Excel sends back is ignored for 2 s)", () => {
  let t = 0;
  const activity = createActivity(() => t);
  activity.beginWrite();
  activity.touch();
  assert.equal(activity.idleFor(), Number.POSITIVE_INFINITY);
  activity.endWrite();
  t += WRITE_ECHO_MS - 1;
  activity.touch();
  assert.equal(activity.idleFor(), Number.POSITIVE_INFINITY, "the echo");
  t += 1;
  activity.touch();
  assert.equal(activity.idleFor(), 0, "a real edit after the echo window");
});

test("automatic runs pass delayForCellEdit: true, and mergeUndoGroup only where ExcelApi 1.20 exists", async () => {
  const seen: Record<string, unknown>[] = [];
  const excel = { run: async (options: Record<string, unknown>, cb: (c: unknown) => Promise<unknown>) => (seen.push(options), cb({})) };
  await automaticRun(excel as never, { mergeUndoGroup: false })(async () => 1);
  await automaticRun(excel as never, { mergeUndoGroup: true })(async () => 1);
  assert.deepEqual(seen, [{ delayForCellEdit: true }, { delayForCellEdit: true, mergeUndoGroup: true }]);
});

test("sheet watcher: registers onChanged and onSelectionChanged once per existing Cellar sheet; a missing sheet is picked up next time", async () => {
  const handlers: Record<string, (() => Promise<void>)[]> = {};
  const exists = new Set(["Transactions"]);
  const ctx = {
    sync: async () => undefined,
    workbook: {
      worksheets: {
        getItemOrNullObject: (name: string) => ({
          isNullObject: !exists.has(name),
          load: () => undefined,
          onChanged: { add: (h: () => Promise<void>) => (handlers[`${name}:changed`] ??= []).push(h) },
          onSelectionChanged: { add: (h: () => Promise<void>) => (handlers[`${name}:selection`] ??= []).push(h) },
        }),
      },
    },
  };
  const clock = fakeClock();
  const activity = createActivity(clock.now);
  const watchSheets = createSheetWatcher((cb) => cb(ctx as never), activity, ["Transactions", "Accounts"]);
  await watchSheets();
  await watchSheets();
  assert.deepEqual(Object.keys(handlers).sort(), ["Transactions:changed", "Transactions:selection"]);
  assert.equal(handlers["Transactions:changed"]!.length, 1, "not registered twice");
  exists.add("Accounts");
  await watchSheets();
  assert.equal(Object.keys(handlers).length, 4);
  await handlers["Accounts:selection"]![0]!();
  assert.equal(activity.idleFor(), 0);
  // A host that throws (no events) is not a failed fill.
  await createSheetWatcher(async () => Promise.reject(new Error("x")), activity, ["Transactions"])();
});

// ---- a Fill click while an automatic run waits in the gate (CTO review of PR #325) ----

test("fill click: preempts a gated automatic run, writes with its own arguments, and does not wait 20 s", async () => {
  const clock = fakeClock();
  const activity = createActivity(clock.now);
  const seen: string[] = [];
  const out = writer();
  const runner = createFillRunner(async (preempt: Preempt | undefined, from: string) => {
    const write = preempt ? gatedWriter(out.write, { clock, activity, preempt }) : out.write;
    await write([]);
    seen.push(from);
    return from;
  });
  activity.touch(); // recent activity: the automatic run waits in the gate
  const auto = runner.auto("").then(() => "wrote", (e) => (e instanceof WriteDeferred ? "deferred" : "other"));
  await clock.advance(IDLE_MS / 2);
  assert.equal(out.writes.length, 0, "the automatic run is waiting");
  const manual = runner.manual("2026-01-01");
  assert.equal(await auto, "deferred");
  assert.equal(await manual, "2026-01-01");
  assert.deepEqual(seen, ["2026-01-01"], "only the click wrote, with its own arguments");
  assert.equal(out.writes.length, 1);
  assert.equal(clock.now(), 1_000_000 + IDLE_MS / 2, "no further wait");
});

test("fill click: an automatic call while a click runs joins it; two clicks join each other", async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const runner = createFillRunner(async (_p: Preempt | undefined, n: number) => {
    calls++;
    await gate;
    return n;
  });
  const a = runner.manual(1);
  const b = runner.auto(2);
  const c = runner.manual(3);
  release();
  assert.deepEqual(await Promise.all([a, b, c]), [1, 1, 1]);
  assert.equal(calls, 1);
});

test("fill click: a click before the run reaches the gate preempts it even when the user is idle", async () => {
  const clock = fakeClock();
  const activity = createActivity(clock.now); // no activity: the gate would say idle
  const seen: string[] = [];
  const out = writer();
  let network!: () => void;
  const pending = new Promise<void>((r) => (network = r));
  const runner = createFillRunner(async (preempt: Preempt | undefined, from: string) => {
    if (preempt) await pending;
    const write = preempt ? gatedWriter(out.write, { clock, activity, preempt }) : out.write;
    await write([]);
    seen.push(from);
    return from;
  });
  const auto = runner.auto("").then(() => "wrote", (e) => (e instanceof WriteDeferred ? "deferred" : "other"));
  const manual = runner.manual("2026-01-01");
  network();
  assert.equal(await auto, "deferred");
  assert.equal(await manual, "2026-01-01");
  assert.deepEqual(seen, ["2026-01-01"]);
  assert.equal(out.writes.length, 1);
});
