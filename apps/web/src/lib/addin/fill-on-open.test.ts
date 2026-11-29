"use client"; // client-side code under test: the T-SEAL-1 lint allows @pane/unseal only in client modules
// Fill on open (PRI-1722): the automatic path against a fake sealed client and a fake Excel writer.
// Synthetic keys and records only. No test reads the wall clock: expiry checks pass explicit timestamps.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { generateKeyPair, sealOwnGrant, sodiumReady, type Unlocked } from "@pane/unseal";
import { sealRecord, sodiumReady as sealReady } from "@pane/seal";
import { ApiError, toStored, type ExcelContext, type FrameRow, type KeyState, type SealedTable, type SheetPlan, type WriteCounts, type createSealedClient } from "@pane/excel-addin";
import { memoryKv } from "../keys/device-store.ts";
import { wrappedStore, type AddinDeviceStore } from "./device.ts";
import { autoFill, type AutoFillDeps } from "./auto-fill.ts";
import { fill, hasPaneTables, singleFlight, type ExcelRun } from "./fill-engine.ts";
import { EXPIRY_WARNING_DAYS, expiryWarning, readStartupBehavior, writeStartupBehavior } from "./startup-flag.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const TOKEN = "pane_sst_synthetic";
const ACCT = "a1111111-1111-4111-8111-111111111111";
const TXN_COFFEE = "b1111111-1111-4111-8111-111111111111";
const TXN_RENT = "b2222222-2222-4222-8222-222222222222";
const RULE = "c1111111-1111-4111-8111-111111111111";
type Client = ReturnType<typeof createSealedClient>;

/** A tenant with one account, two transactions and one category rule ("Coffee"), all sealed to a synthetic key. */
async function world() {
  await Promise.all([sodiumReady, sealReady]); // @pane/seal and @pane/unseal each initialise their own libsodium
  const tsk = generateKeyPair(1);
  const unlocked: Unlocked = { tenant: TENANT, keyring: new Map([[1, tsk]]) };
  const seal = (table: string, id: string, f: Record<string, string | number | boolean | null>) => sealRecord({ version: 1, publicKey: tsk.publicKey }, { tenant: TENANT, table, id }, f);
  const row = (id: string, table: string, f: Record<string, string | number | boolean | null>, meta: FrameRow["meta"] = {}): FrameRow => ({ id, seq: "1", sealed: seal(table, id, f), meta });
  const tables: Record<SealedTable, FrameRow[]> = {
    accounts: [row(ACCT, "accounts", { name: "Synthetic Checking", mask: "0001", balance_current: "100.00", balance_available: "90.00" }, { account_type: "CHECKING", connection_id: "c1", institution_name: "Synthetic Bank", balance_as_of: "2026-10-01T12:00:00.000Z" })],
    balances: [row("d1111111-1111-4111-8111-111111111111", "account_balances", { balance_current: "100.00", balance_available: "90.00" }, { account_id: ACCT, pulled_at: "2026-10-01T12:00:00.000Z" })],
    transactions: [
      row(TXN_COFFEE, "transactions", { amount: -4.5, posted_at: "2026-09-30", transacted_at: "2026-09-30", description: "Coffee Shop", merchant: "Coffee Shop" }, { account_id: ACCT, status: "POSTED" }),
      row(TXN_RENT, "transactions", { amount: -900, posted_at: "2026-09-29", transacted_at: "2026-09-29", description: "Landlord", merchant: "Landlord" }, { account_id: ACCT, status: "POSTED" }),
    ],
    holdings: [],
    tax_lots: [],
    categories: [row(RULE, "categories", { name: "Coffee", pattern: "coffee", case_sensitive: false, priority: 1 })],
    overrides: [],
  };
  return { tsk, unlocked, tables };
}

function server(w: Awaited<ReturnType<typeof world>>, initial: Partial<KeyState> = {}) {
  const state: KeyState = { tenantId: TENANT, tsk: { version: 1, pub: "x" }, device: null, ...initial };
  const calls: string[] = [];
  let grant: { version: number; grant: Uint8Array } | null = null;
  const client = {
    keyState: async () => (calls.push("keyState"), state),
    enrol: async () => {
      calls.push("POST /export/v1/keys/devices");
      throw new Error("the automatic path must never enrol");
    },
    readGrant: async () => grant,
    readSealed: async (_t: string, table: SealedTable) => (calls.push(`read:${table}`), w.tables[table]),
    readTombstones: async () => (calls.push("read:tombstones"), []),
  } as unknown as Client;
  return { state, calls, client, approve: (g: Uint8Array) => ((grant = { version: 1, grant: g }), (state.device = { id: "dev-1", status: "active" })) };
}

/** A device this Excel already holds and the owner already approved. */
async function enrolledDevice(w: Awaited<ReturnType<typeof world>>, s: ReturnType<typeof server>): Promise<AddinDeviceStore> {
  const store = wrappedStore(memoryKv());
  const device = generateKeyPair();
  await store.save(TENANT, device, "dev-1");
  s.approve(sealOwnGrant({ tenant: TENANT, keyring: w.unlocked.keyring }, { ...device, version: 0 }));
  return store;
}

function writer() {
  const writes: SheetPlan[][] = [];
  const write = async (plans: SheetPlan[]): Promise<WriteCounts[]> => {
    writes.push(plans);
    return plans.map((p) => ({ added: p.rows.length, updated: 0, removed: 0 }));
  };
  return { writes, write };
}

const NO_SELECTION = null;

function deps(w: Awaited<ReturnType<typeof world>>, s: ReturnType<typeof server>, store: AddinDeviceStore, over: Partial<AutoFillDeps> = {}) {
  const out = writer();
  const base: AutoFillDeps = {
    platform: "PC",
    startupBehavior: async () => "load",
    hasPaneTables: async () => true,
    loadToken: () => ({ token: TOKEN, expiresAt: "2099-01-01T00:00:00Z" }),
    clearToken: () => void (cleared.n += 1),
    sealed: s.client,
    store,
    fill: (token, unlocked) => fill({ sealed: s.client, token, unlocked, write: out.write }, { previous: NO_SELECTION, from: "", to: "" }),
  };
  const cleared = { n: 0 };
  return { ...out, cleared, deps: { ...base, ...over } };
}

test("startup with a stored token and an active device writes the rows with no click", async () => {
  const w = await world();
  const s = server(w);
  const d = deps(w, s, await enrolledDevice(w, s));
  const out = await autoFill(d.deps);
  assert.equal(out.kind, "filled");
  assert.equal(d.writes.length, 1);
  const txns = d.writes[0]!.find((p) => p.sheetName === "Transactions")!;
  assert.equal(txns.rows.length, 2);
  assert.ok(!s.calls.includes("POST /export/v1/keys/devices"));
});

test("the automatic path never enrols, pairs or opens a dialog", async () => {
  const w = await world();
  // No device key on this Excel and no live device: the manual pane would enrol here. The automatic path stops.
  const s = server(w);
  const d = deps(w, s, wrappedStore(memoryKv()));
  const out = await autoFill(d.deps);
  assert.deepEqual(out, { kind: "paused", reason: "needs_enrol" });
  assert.equal(d.writes.length, 0);
  assert.ok(!s.calls.includes("POST /export/v1/keys/devices"), "enrol was not called");
  // A live device whose key this Excel lost: the same, with the existing explanation.
  const lost = server(w, { device: { id: "dev-9", status: "active" } });
  const out2 = await autoFill(deps(w, lost, wrappedStore(memoryKv())).deps);
  assert.deepEqual(out2, { kind: "paused", reason: "key_error", code: "device_lost" });
  // Nothing in the automatic path can reach the dialog or the enrol route: pinned in source as well.
  for (const f of ["auto-fill.ts", "fill-engine.ts", "startup-flag.ts"]) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), "utf8"), /displayDialogAsync|\.enrol\(|client\.exchange|saveToken/, f);
  assert.match(readFileSync(new URL("auto-fill.ts", import.meta.url), "utf8"), /enrol: false/);
});

test("a pending device is explained, not re-requested", async () => {
  const w = await world();
  const s = server(w, { device: { id: "dev-1", status: "pending" } });
  const store = wrappedStore(memoryKv());
  await store.save(TENANT, generateKeyPair(), "dev-1");
  const out = await autoFill(deps(w, s, store).deps);
  assert.equal(out.kind === "paused" && out.reason, "pending");
  assert.ok(!s.calls.includes("POST /export/v1/keys/devices"));
});

test("no Cellar tables at open: nothing is written, nothing is read, no sheet is created", async () => {
  const w = await world();
  const s = server(w);
  const d = deps(w, s, await enrolledDevice(w, s), { hasPaneTables: async () => false });
  assert.deepEqual(await autoFill(d.deps), { kind: "skipped", reason: "no_tables" });
  assert.equal(d.writes.length, 0);
  assert.deepEqual(s.calls, []);
});

test("Mac (and a host that names no platform): nothing runs even with the flag set", async () => {
  const w = await world();
  for (const platform of ["Mac", undefined]) {
    const s = server(w);
    const d = deps(w, s, await enrolledDevice(w, s), { platform });
    assert.deepEqual(await autoFill(d.deps), { kind: "skipped", reason: "mac" });
    assert.equal(d.writes.length, 0);
    assert.deepEqual(s.calls, []);
  }
});

test("without the startup flag the automatic path does nothing", async () => {
  const w = await world();
  const s = server(w);
  const d = deps(w, s, await enrolledDevice(w, s), { startupBehavior: async () => "none" });
  assert.deepEqual(await autoFill(d.deps), { kind: "skipped", reason: "flag_off" });
  assert.deepEqual(s.calls, []);
});

test("no token, a revoked token, and a rejected device each write nothing and stop", async () => {
  const w = await world();
  const none = deps(w, server(w), wrappedStore(memoryKv()), { loadToken: () => null });
  assert.deepEqual(await autoFill(none.deps), { kind: "paused", reason: "sign_in" });

  const s = server(w);
  s.client.keyState = async () => {
    throw new ApiError("invalid_token");
  };
  const revoked = deps(w, s, wrappedStore(memoryKv()));
  assert.deepEqual(await autoFill(revoked.deps), { kind: "paused", reason: "sign_in" });
  assert.equal(revoked.cleared.n, 1, "the stored token is cleared, as a manual refresh does");
  assert.equal(revoked.writes.length, 0);

  const gone = server(w);
  gone.client.keyState = async () => {
    throw new ApiError("key_gone");
  };
  const g = deps(w, gone, wrappedStore(memoryKv()));
  assert.deepEqual(await autoFill(g.deps), { kind: "paused", reason: "api", failure: "key_gone" });
  assert.equal(g.cleared.n, 0);
});

test("single flight: a call during a running fill joins it, and the next call starts afresh", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let runs = 0;
  const once = singleFlight(async (n: number) => {
    runs += 1;
    await gate;
    return n;
  });
  const auto = once(1);
  const click = once(2);
  release();
  assert.deepEqual([await auto, await click], [1, 1], "the click got the automatic fill's result");
  assert.equal(runs, 1);
  assert.equal(await once(3), 3);
  assert.equal(runs, 2);
});

test("Category Mapping parity: the button path and the startup path write identical sheets", async () => {
  const w = await world();
  const s = server(w);
  const store = await enrolledDevice(w, s);
  const button = writer();
  // The button: the pane's own choice (everything ticked), no dates.
  await fill({ sealed: s.client, token: TOKEN, unlocked: w.unlocked, write: button.write }, { previous: toStored(new Set([ACCT]), [ACCT]), from: "", to: "" });
  const startup = deps(w, s, store);
  const out = await autoFill(startup.deps);
  assert.equal(out.kind, "filled");
  assert.deepEqual(startup.writes, button.writes);
  const txns = startup.writes[0]!.find((p) => p.sheetName === "Transactions")!;
  const col = txns.columns.findIndex((c) => c.header === "Category Mapping");
  assert.ok(col >= 0);
  assert.deepEqual(txns.rows.map((r) => r[col] ?? "").sort(), ["", "Coffee"]);
});

test("hasPaneTables reads the workbook's tables and never writes", async () => {
  const run = (names: string[] | null): ExcelRun => async (cb) => {
    const ctx = { workbook: { tables: names === null ? undefined : { items: names.map((name) => ({ name })), load() {} } }, sync: async () => {} };
    return cb(ctx as unknown as ExcelContext);
  };
  assert.equal(await hasPaneTables(run(["Cellar_Transactions"])), true);
  assert.equal(await hasPaneTables(run(["Pane_Transactions"])), true, "a workbook that only has the earlier Pane_ names still fills on open (PRI-1739)");
  assert.equal(await hasPaneTables(run(["Pane_Holdings3"])), true, "with its number");
  assert.equal(await hasPaneTables(run(["Cellar_Transactions2"])), true, "a numbered table name counts");
  assert.equal(await hasPaneTables(run(["Sales", "Table1"])), false);
  assert.equal(await hasPaneTables(run([])), false);
  assert.equal(await hasPaneTables(run(null)), false);
});

test("the startup flag is read and written through Office.addin and never throws", async () => {
  const load = Symbol("load");
  const none = Symbol("none");
  let current: unknown = none;
  const office = { StartupBehavior: { load, none }, addin: { getStartupBehavior: async () => current, setStartupBehavior: async (b: unknown) => void (current = b) } };
  assert.equal(await readStartupBehavior(office), "none");
  assert.equal(await writeStartupBehavior(office, true), true);
  assert.equal(await readStartupBehavior(office), "load");
  assert.equal(await writeStartupBehavior(office, false), true);
  assert.equal(await readStartupBehavior(office), "none");
  // A host without SharedRuntime: off, and a write reports that it did not happen.
  assert.equal(await readStartupBehavior({}), "none");
  assert.equal(await writeStartupBehavior({}, true), false);
  const broken = { StartupBehavior: { load, none }, addin: { getStartupBehavior: async () => Promise.reject(new Error("x")), setStartupBehavior: async () => Promise.reject(new Error("x")) } };
  assert.equal(await readStartupBehavior(broken), "none");
  assert.equal(await writeStartupBehavior(broken, true), false);
});

test("expiry warning starts 7 days before the sign-in ends (explicit timestamps)", () => {
  const expires = "2026-12-01T00:00:00Z";
  const at = (daysBefore: number) => Date.parse(expires) - daysBefore * 86_400_000;
  assert.equal(EXPIRY_WARNING_DAYS, 7);
  assert.equal(expiryWarning(expires, at(8)), null);
  assert.match(expiryWarning(expires, at(7))!, /in 7 days/);
  assert.match(expiryWarning(expires, at(1))!, /in 1 day\./);
  assert.match(expiryWarning(expires, at(0))!, /today/);
  assert.equal(expiryWarning("not a date", at(1)), null);
});
