import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetDevice, loadDevice, memoryKv, saveDevice, setDeviceId } from "./device-store.ts";

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const keys = () => ({ publicKey: crypto.getRandomValues(new Uint8Array(32)), privateKey: crypto.getRandomValues(new Uint8Array(32)) });

test("a device key round-trips through the wrapped store and the wrap key is non-extractable", async () => {
  const kv = memoryKv();
  const k = keys();
  await saveDevice(kv, T1, k);
  const stored = await kv.get(T1);
  assert.equal(stored?.wrapKey.extractable, false);
  // The private key bytes are not stored in the clear.
  assert.notDeepEqual(stored?.wrappedPrivate.slice(0, 32), k.privateKey);
  const back = await loadDevice(kv, T1);
  assert.deepEqual(back?.keys.privateKey, k.privateKey);
  assert.deepEqual(back?.keys.publicKey, k.publicKey);
  assert.equal(back?.deviceId, null);
});

test("the device id is recorded after enrolment and survives a reload", async () => {
  const kv = memoryKv();
  await saveDevice(kv, T1, keys());
  await setDeviceId(kv, T1, "d1");
  assert.equal((await loadDevice(kv, T1))?.deviceId, "d1");
});

test("a record is bound to its tenant: moved to another tenant it does not open", async () => {
  const kv = memoryKv();
  await saveDevice(kv, T1, keys());
  await kv.put(T2, (await kv.get(T1))!);
  assert.equal(await loadDevice(kv, T2), null);
});

test("tampered ciphertext is treated as no key", async () => {
  const kv = memoryKv();
  await saveDevice(kv, T1, keys());
  const rec = (await kv.get(T1))!;
  rec.wrappedPrivate[0] ^= 1;
  assert.equal(await loadDevice(kv, T1), null);
});

test("forget removes the record", async () => {
  const kv = memoryKv();
  await saveDevice(kv, T1, keys());
  await forgetDevice(kv, T1);
  assert.equal(await loadDevice(kv, T1), null);
});
