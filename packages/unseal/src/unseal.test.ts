// Synthetic values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import sodium from "libsodium-wrappers-sumo";
import { sealRecord, sodiumReady as sealReady } from "@pane/seal";
import { generateKeyPair, openGrant, openRecord, sealGrantForDevice, sealOwnGrant, sodiumReady, UnsealError, type KeyPair, type Keyring } from "./index.ts";

await Promise.all([sealReady, sodiumReady]);

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const ctx = { tenant: TENANT, table: "transactions", id: "00000000-0000-4000-8000-0000000000aa" };
const fields = { amount: -12.5, currency: "USD", description: "SYNTHETIC COFFEE", pending: false, memo: null };

const ringOf = (...keys: KeyPair[]): Keyring => new Map(keys.map((k) => [k.version, k]));
const fails = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e: unknown) => e instanceof UnsealError && e.code === code && e.message === code);

test("seal then open round-trips, including through a device grant", () => {
  const tsk = generateKeyPair(1);
  const device = generateKeyPair();
  const unlocked = openGrant(sealOwnGrant({ tenant: TENANT, keyring: ringOf(tsk) }, device), device);
  assert.equal(unlocked.tenant, TENANT);
  assert.deepEqual(openRecord(unlocked.keyring, sealRecord(tsk, ctx, fields), ctx), fields);
});

test("wrong context: a record opened as another row, table or tenant is refused", () => {
  const tsk = generateKeyPair(1);
  const sealed = sealRecord(tsk, ctx, fields);
  for (const other of [
    { ...ctx, id: "00000000-0000-4000-8000-0000000000bb" },
    { ...ctx, table: "accounts" },
    { ...ctx, tenant: OTHER_TENANT },
  ]) {
    fails(() => openRecord(ringOf(tsk), sealed, other), "context_mismatch");
  }
});

test("wrong context: swapping two rows' ciphertexts (relocation) is detected", () => {
  const tsk = generateKeyPair(1);
  const rowA = { ...ctx, id: "00000000-0000-4000-8000-00000000000a" };
  const rowB = { ...ctx, id: "00000000-0000-4000-8000-00000000000b" };
  const sealedA = sealRecord(tsk, rowA, { amount: 1 });
  const sealedB = sealRecord(tsk, rowB, { amount: 1_000_000 });
  fails(() => openRecord(ringOf(tsk), sealedB, rowA), "context_mismatch");
  fails(() => openRecord(ringOf(tsk), sealedA, rowB), "context_mismatch");
});

test("wrong key: another tenant's record does not open under this tenant's keys", () => {
  const mine = generateKeyPair(1);
  const theirs = generateKeyPair(1);
  fails(() => openRecord(ringOf(mine), sealRecord(theirs, { ...ctx, tenant: OTHER_TENANT }, fields), ctx), "open_failed");
});

test("a field cannot shadow the binding keys", () => {
  const tsk = generateKeyPair(1);
  const shadow = { tenant: OTHER_TENANT, table: "accounts", id: "00000000-0000-4000-8000-0000000000bb", v: 2, f: "x" };
  const sealed = sealRecord(tsk, ctx, shadow);
  assert.deepEqual(openRecord(ringOf(tsk), sealed, ctx), shadow);
  fails(() => openRecord(ringOf(tsk), sealed, { tenant: OTHER_TENANT, table: "accounts", id: shadow.id }), "context_mismatch");
});

test("tamper: flipping any single byte of the sealed body fails closed", () => {
  const tsk = generateKeyPair(1);
  const sealed = sealRecord(tsk, ctx, fields);
  for (let i = 3; i < sealed.length; i++) {
    const t = Uint8Array.from(sealed);
    t[i]! ^= 0x01;
    fails(() => openRecord(ringOf(tsk), t, ctx), "open_failed");
  }
});

test("tamper: truncation, extension and an empty body fail closed", () => {
  const tsk = generateKeyPair(1);
  const sealed = sealRecord(tsk, ctx, fields);
  fails(() => openRecord(ringOf(tsk), sealed.subarray(0, sealed.length - 1), ctx), "open_failed");
  fails(() => openRecord(ringOf(tsk), Uint8Array.of(...sealed, 0), ctx), "open_failed");
  fails(() => openRecord(ringOf(tsk), sealed.subarray(0, 3), ctx), "unknown_format");
  fails(() => openRecord(ringOf(tsk), new Uint8Array(0), ctx), "unknown_format");
});

test("tamper: rewriting the header's key version to another key in the ring fails closed", () => {
  const v1 = generateKeyPair(1);
  const v2 = generateKeyPair(2);
  const sealed = sealRecord(v1, ctx, fields);
  const t = Uint8Array.from(sealed);
  t[2] = 2;
  fails(() => openRecord(ringOf(v1, v2), t, ctx), "open_failed");
});

test("versioning: an unknown format byte and an unknown key version fail closed", () => {
  const tsk = generateKeyPair(1);
  const sealed = sealRecord(tsk, ctx, fields);
  for (const format of [0x00, 0x02, 0xff]) {
    const t = Uint8Array.from(sealed);
    t[0] = format;
    fails(() => openRecord(ringOf(tsk), t, ctx), "unknown_format");
  }
  fails(() => openRecord(ringOf(tsk), sealRecord({ ...tsk, version: 7 }, ctx, fields), ctx), "unknown_key_version");
});

test("rotation: a ring holding the key history opens rows sealed under each version", () => {
  const v1 = generateKeyPair(1);
  const v2 = generateKeyPair(2);
  const ring = ringOf(v1, v2);
  assert.deepEqual(openRecord(ring, sealRecord(v1, ctx, { a: 1 }), ctx), { a: 1 });
  assert.deepEqual(openRecord(ring, sealRecord(v2, ctx, { a: 2 }), ctx), { a: 2 });
});

test("an invalid expected context is refused before opening", () => {
  const tsk = generateKeyPair(1);
  fails(() => openRecord(ringOf(tsk), sealRecord(tsk, ctx, fields), { ...ctx, tenant: "" }), "bad_context");
});

test("grants: another device cannot open a grant, and a planted key pair is refused", () => {
  const tsk = generateKeyPair(1);
  const device = generateKeyPair();
  const grant = sealOwnGrant({ tenant: TENANT, keyring: ringOf(tsk) }, device);
  fails(() => openGrant(grant, generateKeyPair()), "bad_grant");
  const flipped = Uint8Array.from(grant);
  flipped[flipped.length - 1]! ^= 1;
  fails(() => openGrant(flipped, device), "bad_grant");
  // An honest device refuses to write a mismatched pair; the opener refuses one written by anyone else.
  const planted = { ...tsk, publicKey: generateKeyPair().publicKey };
  fails(() => sealOwnGrant({ tenant: TENANT, keyring: ringOf(planted) }, device), "bad_grant");
});

test("grants: the tenant must be a uuid and the key history non-empty", () => {
  const device = generateKeyPair();
  fails(() => sealOwnGrant({ tenant: "nope", keyring: ringOf(generateKeyPair(1)) }, device), "bad_context");
  fails(() => sealOwnGrant({ tenant: TENANT, keyring: new Map() }, device), "bad_grant");
  fails(() => sealGrantForDevice({ tenant: TENANT, keyring: ringOf(generateKeyPair(1)) }, new Uint8Array(31), []), "bad_grant");
});

test("grants carry the whole key history", () => {
  const v1 = generateKeyPair(1);
  const v2 = generateKeyPair(2);
  const device = generateKeyPair();
  const { keyring } = openGrant(sealOwnGrant({ tenant: TENANT, keyring: ringOf(v1, v2) }, device), device);
  assert.deepEqual([...keyring.keys()].sort(), [1, 2]);
  assert.deepEqual(openRecord(keyring, sealRecord(v1, ctx, { a: 1 }), ctx), { a: 1 });
});

test("grants: a hand-built grant with a planted pair, a repeated version or a bad tenant is refused by the opener", () => {
  const tsk = generateKeyPair(1);
  const device = generateKeyPair();
  const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
  const key = (k: KeyPair, pub = k.publicKey) => ({ version: k.version, pub: b64(pub), priv: b64(k.privateKey) });
  const craft = (body: unknown) => sodium.crypto_box_seal(sodium.from_string(JSON.stringify(body)), device.publicKey);
  assert.equal(openGrant(craft({ v: 1, tenant: TENANT, keys: [key(tsk)] }), device).tenant, TENANT);
  fails(() => openGrant(craft({ v: 1, tenant: TENANT, keys: [key(tsk, generateKeyPair().publicKey)] }), device), "bad_grant");
  fails(() => openGrant(craft({ v: 1, tenant: TENANT, keys: [key(tsk), key(tsk)] }), device), "bad_grant");
  fails(() => openGrant(craft({ v: 1, tenant: "x", keys: [key(tsk)] }), device), "bad_grant");
  fails(() => openGrant(craft({ v: 2, tenant: TENANT, keys: [key(tsk)] }), device), "bad_grant");
  fails(() => openGrant(craft({ v: 1, tenant: TENANT, keys: [] }), device), "bad_grant");
  fails(() => openGrant(craft({ v: 1, tenant: TENANT, keys: [{ ...key(tsk), version: 0 }] }), device), "bad_grant");
  fails(() => openGrant(craft(null), device), "bad_grant");
});
