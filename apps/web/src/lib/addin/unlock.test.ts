"use client"; // client-side code under test: the T-SEAL-1 lint allows @pane/unseal only in client modules
// The add-in's device enrolment and record opening, against a stand-in for the spreadsheet-token key routes.
// Synthetic keys and records only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair, sealOwnGrant, sodiumReady, type Unlocked } from "@pane/unseal";
import { sealRecord } from "@pane/seal";
import { ApiError, type FrameRow, type KeyState, type createSealedClient } from "@pane/excel-addin";
import { memoryKv } from "../keys/device-store.ts";
import { forcesWrappedStore, rawStore, storeKindFor, usesRawKeyStorage, wrappedStore, type RawKv } from "./device.ts";
import { APPROVAL_FAST_MS, APPROVAL_SLOW_MS, AddinKeyError, awaitApproval, openRows, unlockAddin } from "./unlock.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const TOKEN = "pane_sst_synthetic";
type Client = ReturnType<typeof createSealedClient>;

function rawKv(): RawKv {
  const m = new Map<string, Parameters<RawKv["put"]>[1]>();
  return { get: async (t) => m.get(t), put: async (t, v) => void m.set(t, v), delete: async (t) => void m.delete(t), clear: async () => m.clear() };
}

function server(initial: Partial<KeyState> = {}) {
  const state: KeyState = { tenantId: TENANT, tsk: { version: 1, pub: "x" }, device: null, ...initial };
  const calls: string[] = [];
  let grant: { version: number; grant: Uint8Array } | null = null;
  const client = {
    keyState: async () => state,
    enrol: async (_t: string, _pub: Uint8Array, label: string) => {
      calls.push(`enrol:${label}`);
      state.device = { id: "dev-1", status: "pending" };
      return { deviceId: "dev-1" };
    },
    readGrant: async () => grant,
  } as unknown as Client;
  return { state, calls, client, approve: (g: Uint8Array) => ((grant = { version: 1, grant: g }), (state.device = { id: "dev-1", status: "active" })) };
}

for (const [name, mk] of [["wrapped", () => wrappedStore(memoryKv())], ["raw", () => rawStore(rawKv())]] as const) {
  test(`${name} store: enrols once, shows a safety code while pending, opens the grant after approval`, async () => {
    await sodiumReady;
    const s = server();
    const store = mk();
    const first = await unlockAddin(s.client, store, TOKEN);
    assert.equal(first.kind, "pending");
    assert.ok(first.kind === "pending" && first.safetyCode.length > 0 && first.deviceId === "dev-1");
    assert.deepEqual(s.calls, ["enrol:Excel add-in"]);
    // A second look while pending does not enrol again and shows the same code.
    const again = await unlockAddin(s.client, store, TOKEN);
    assert.deepEqual(again, first);
    assert.equal(s.calls.length, 1);
    // An existing device seals the grant to the pane's own public key.
    const local = (await store.load(TENANT))!;
    const tsk = generateKeyPair(1);
    s.approve(sealOwnGrant({ tenant: TENANT, keyring: new Map([[1, tsk]]) }, { version: 0, ...local.keys }));
    const done = await unlockAddin(s.client, store, TOKEN);
    assert.equal(done.kind, "unlocked");
    assert.equal(done.kind === "unlocked" && done.unlocked.tenant, TENANT);
  });
}

test("no keys on the server: nothing is generated or enrolled", async () => {
  const s = server({ tsk: null });
  const store = wrappedStore(memoryKv());
  assert.deepEqual(await unlockAddin(s.client, store, TOKEN), { kind: "no_key" });
  assert.equal(await store.load(TENANT), null);
  assert.equal(s.calls.length, 0);
});

test("a live device whose key this pane no longer holds is device_lost, and a dead one is replaced", async () => {
  await sodiumReady;
  const lost = server({ device: { id: "dev-0", status: "active" } });
  await assert.rejects(unlockAddin(lost.client, wrappedStore(memoryKv()), TOKEN), (e: AddinKeyError) => e.code === "device_lost");
  const dead = server({ device: { id: "dev-1", status: "revoked" } });
  const store = wrappedStore(memoryKv());
  await store.save(TENANT, generateKeyPair(), "dev-1");
  assert.equal((await unlockAddin(dead.client, store, TOKEN)).kind, "pending");
  assert.equal(dead.calls.length, 1, "a new key was made and enrolled");
});

test("a grant whose tenant is not the server's claim is refused", async () => {
  await sodiumReady;
  const s = server();
  const store = wrappedStore(memoryKv());
  await unlockAddin(s.client, store, TOKEN);
  const local = (await store.load(TENANT))!;
  s.approve(sealOwnGrant({ tenant: "22222222-2222-4222-8222-222222222222", keyring: new Map([[1, generateKeyPair(1)]]) }, { version: 0, ...local.keys }));
  await assert.rejects(unlockAddin(s.client, store, TOKEN), (e: AddinKeyError) => e.code === "tenant_mismatch");
});

test("an enrolment the server refuses leaves no key behind", async () => {
  await sodiumReady;
  const s = server();
  (s.client as unknown as { enrol: () => Promise<never> }).enrol = async () => {
    throw new ApiError("device_exists");
  };
  const store = wrappedStore(memoryKv());
  await assert.rejects(unlockAddin(s.client, store, TOKEN), (e: ApiError) => e.failure === "device_exists");
  assert.equal(await store.load(TENANT), null);
});

test("raw key storage is used on Mac and when the host does not say, never on the Chromium hosts", () => {
  assert.equal(usesRawKeyStorage("Mac"), true);
  assert.equal(usesRawKeyStorage(undefined), true);
  for (const p of ["PC", "OfficeOnline", "Universal"]) assert.equal(usesRawKeyStorage(p), false, p);
});

test("?keystore=wrapped is the only value that changes the store, and it only moves toward the wrapped one", () => {
  assert.equal(forcesWrappedStore("?keystore=wrapped"), true);
  for (const s of ["", "?keystore=raw", "?keystore=", "?x=wrapped", undefined]) assert.equal(forcesWrappedStore(s), false, String(s));
});

test("openRows binds each record to the table and row id it was fetched under; a swapped or tampered row is skipped", async () => {
  await sodiumReady;
  const tsk = generateKeyPair(1);
  const unlocked: Unlocked = { tenant: TENANT, keyring: new Map([[1, tsk]]) };
  const seal = (table: string, id: string, f: Record<string, string | number>) => sealRecord({ version: 1, publicKey: tsk.publicKey }, { tenant: TENANT, table, id }, f);
  const A = "b0000001-0000-4000-8000-000000000000";
  const B = "b0000002-0000-4000-8000-000000000000";
  const row = (id: string, sealed: Uint8Array): FrameRow => ({ id, seq: "1", sealed, meta: { account_id: "a1" } });
  const rows = [row(A, seal("account_balances", A, { balance_current: "5.00" })), row(B, seal("account_balances", A, { balance_current: "9.00" })), row("b0000003-0000-4000-8000-000000000000", seal("transactions", "b0000003-0000-4000-8000-000000000000", { amount: 1 }))];
  const out = openRows(unlocked, "balances", rows);
  assert.equal(out.records.length, 1, "balances are bound as account_balances; a row under another id or table is refused");
  assert.equal(out.failed, 2);
  assert.deepEqual(out.records[0]!.fields, { balance_current: "5.00" });
  assert.deepEqual(out.records[0]!.meta, { account_id: "a1" });
});

test("storeKindFor: the keystore flag only moves a host from raw to wrapped", () => {
  const flag = "?keystore=wrapped";
  assert.equal(storeKindFor("Mac", ""), "raw");
  assert.equal(storeKindFor(undefined, ""), "raw");
  assert.equal(storeKindFor("Mac", flag), "wrapped");
  assert.equal(storeKindFor(undefined, flag), "wrapped");
  assert.equal(storeKindFor("PC", ""), "wrapped");
  assert.equal(storeKindFor("OfficeOnline", ""), "wrapped");
  assert.equal(storeKindFor("PC", flag), "wrapped");
  assert.equal(storeKindFor("OfficeOnline", flag), "wrapped");
  // near-misses must not flip a Mac host
  for (const s of ["?keystore=Wrapped", "?keystore=wrapped2", "?keystore=raw"]) assert.equal(storeKindFor("Mac", s), "raw", s);
});

// PRI-1563: the pane waits on its pending device and carries on once the user approves on the website.
// The poll reads only R11 (device id and status); `sleep` is injected, so nothing here depends on the wall clock.
type Status = NonNullable<KeyState["device"]>["status"];
function statusServer(script: (KeyState["device"] | Error)[]) {
  let i = 0;
  const calls: string[] = [];
  const client = {
    keyState: async () => {
      calls.push("keyState");
      const next = script[Math.min(i++, script.length - 1)]!;
      if (next instanceof Error) throw next;
      return { tenantId: TENANT, tsk: { version: 1, pub: "x" }, device: next };
    },
  } as unknown as Client;
  return { client, calls };
}
const dev = (status: Status, id = "dev-1") => ({ id, status });
const noSleep = async () => undefined;

test("awaitApproval: pending until approved, reading key state only", async () => {
  const s = statusServer([dev("pending"), dev("pending"), dev("active")]);
  const out = await awaitApproval(s.client, TOKEN, "dev-1", { signal: new AbortController().signal, sleep: noSleep });
  assert.equal(out, "approved");
  assert.deepEqual(s.calls, ["keyState", "keyState", "keyState"], "no enrol and no grant read while waiting");
});

test("awaitApproval: rejected, expired, revoked, a replaced device or none at all end the wait as gone", async () => {
  for (const d of [dev("rejected"), dev("expired"), dev("revoked"), dev("active", "dev-2"), null]) {
    const s = statusServer([dev("pending"), d]);
    assert.equal(await awaitApproval(s.client, TOKEN, "dev-1", { signal: new AbortController().signal, sleep: noSleep }), "gone", JSON.stringify(d));
  }
});

test("awaitApproval: a network blip or rate limit is retried; a dead token ends the wait with its error", async () => {
  const s = statusServer([new ApiError("network"), new ApiError("rate_limited"), dev("active")]);
  assert.equal(await awaitApproval(s.client, TOKEN, "dev-1", { signal: new AbortController().signal, sleep: noSleep }), "approved");
  const dead = statusServer([new ApiError("invalid_token")]);
  await assert.rejects(awaitApproval(dead.client, TOKEN, "dev-1", { signal: new AbortController().signal, sleep: noSleep }), (e: ApiError) => e.failure === "invalid_token");
});

test("awaitApproval: stops when aborted and after maxChecks, without deciding anything", async () => {
  const stop = new AbortController();
  const s = statusServer([dev("pending")]);
  const out = awaitApproval(s.client, TOKEN, "dev-1", { signal: stop.signal, sleep: async () => void stop.abort() });
  assert.equal(await out, "stopped");
  assert.equal(s.calls.length, 0, "aborted before the first read");
  const slow = statusServer([dev("pending")]);
  assert.equal(await awaitApproval(slow.client, TOKEN, "dev-1", { signal: new AbortController().signal, sleep: noSleep, maxChecks: 3 }), "stopped");
  assert.equal(slow.calls.length, 3);
});

test("awaitApproval: 3 s for 2 minutes, then 10 s, and one request stays well under the token's 1000 an hour (§20.6)", async () => {
  const waits: number[] = [];
  const s = statusServer([dev("pending")]);
  assert.equal(await awaitApproval(s.client, TOKEN, "dev-1", { signal: new AbortController().signal, sleep: async (ms) => void waits.push(ms) }), "stopped");
  assert.deepEqual(waits.slice(0, 40), Array(40).fill(APPROVAL_FAST_MS));
  assert.ok(waits.slice(40).every((ms) => ms === APPROVAL_SLOW_MS));
  const total = waits.reduce((a, b) => a + b, 0);
  assert.ok(total > 15 * 60_000, "outlasts the 15-minute pending window");
  assert.ok(s.calls.length <= 150, `${s.calls.length} reads`);
});
