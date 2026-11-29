import test from "node:test";
import assert from "node:assert";
import { logout, logoutNotice, type LogoutSteps } from "./logout.ts";
import { memoryKv, saveDevice } from "../keys/device-store.ts";
import { wrappedStore } from "./device.ts";

function steps(over: Partial<LogoutSteps> = {}) {
  const calls: string[] = [];
  const s: LogoutSteps = {
    revoke: async () => void calls.push("revoke"),
    clearToken: () => void calls.push("token"),
    forgetDevices: async () => void calls.push("device"),
    clearSession: () => void calls.push("session"),
    ...over,
  };
  return { s, calls };
}

test("logout revokes first, then clears the token, the device key and the session", async () => {
  const { s, calls } = steps();
  assert.deepStrictEqual(await logout(s), { revoked: true, cleared: true });
  assert.deepStrictEqual(calls, ["revoke", "token", "device", "session"]);
  assert.match(logoutNotice({ revoked: true, cleared: true }), /no longer works/);
});

test("a network error on revoke still clears everything locally, and the notice says the server was not told", async () => {
  const { s, calls } = steps({ revoke: async () => Promise.reject(new TypeError("network")) });
  const r = await logout(s);
  assert.deepStrictEqual(r, { revoked: false, cleared: true });
  assert.deepStrictEqual(calls, ["token", "device", "session"]);
  assert.match(logoutNotice(r), /could not be reached/);
});

test("one local step failing does not skip the others, and the result says so", async () => {
  const { s, calls } = steps({ forgetDevices: async () => Promise.reject(new Error("idb")) });
  const r = await logout(s);
  assert.deepStrictEqual(r, { revoked: true, cleared: false });
  assert.deepStrictEqual(calls, ["revoke", "token", "session"]);
  assert.match(logoutNotice(r), /did not finish/);
  const t = steps({ clearToken: () => { throw new Error("storage"); } });
  assert.deepStrictEqual(await logout(t.s), { revoked: true, cleared: false });
  assert.deepStrictEqual(t.calls, ["revoke", "device", "session"], "the device key is still dropped");
});

test("forgetAll drops the device key of every tenant, with no tenant id needed", async () => {
  const kv = memoryKv();
  const keys = { publicKey: new Uint8Array(32).fill(1), privateKey: new Uint8Array(32).fill(2) };
  await saveDevice(kv, "tenant-a", keys);
  await saveDevice(kv, "tenant-b", keys);
  await wrappedStore(kv).forgetAll();
  assert.strictEqual(kv.size(), 0);
});

test("the raw store (Excel for Mac) forgets every device too", async () => {
  const m = new Map<string, never>();
  const kv = { get: async (t: string) => m.get(t), put: async (t: string, v: never) => void m.set(t, v), delete: async (t: string) => void m.delete(t), clear: async () => m.clear() };
  const { rawStore } = await import("./device.ts");
  const store = rawStore(kv);
  await store.save("tenant-a", { publicKey: new Uint8Array(32), privateKey: new Uint8Array(32) }, "d1");
  await store.forgetAll();
  assert.strictEqual(await store.load("tenant-a"), null);
});
