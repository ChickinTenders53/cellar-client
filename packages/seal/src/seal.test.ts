// Synthetic values only. Opening is tested in the client package: this one has no open function to test with.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as seal from "./index.ts";
import { canonicalJson } from "./format.ts";

await seal.sodiumReady;

// Any 32 bytes is an X25519 public key to crypto_box_seal; generating a real pair is the client's job.
const tsk = { version: 1, publicKey: Uint8Array.from({ length: 32 }, (_, i) => i + 1) };
const ctx = { tenant: "00000000-0000-4000-8000-000000000001", table: "transactions", id: "00000000-0000-4000-8000-0000000000aa" };
const fields = { amount: -12.5, currency: "USD", description: "SYNTHETIC COFFEE", postedDate: "2026-10-01" };

test("the public surface is the sealer and the format, with no open capability", () => {
  assert.deepEqual(Object.keys(seal).sort(), [
    "FORMAT_V1", "FormatError", "HEADER_BYTES", "MAX_TSK_VERSION", "PAD_BLOCK", "POP_CHALLENGE_BYTES", "POP_NONCE_BYTES", "POP_PURPOSES",
    "SealError", "assertSealablePublicKey", "encodeChallenge", "readHeader", "sealChallenge", "sealRecord", "sodiumReady",
  ]);
  for (const value of Object.values(seal)) {
    assert.ok(typeof value !== "object" || value === null || !("crypto_box_seal" in value), "the sodium handle is exported");
  }
});

test("canonical JSON nests fields under f and sorts keys at every level", () => {
  assert.equal(
    canonicalJson(ctx, { z: 1, a: "x", tenant: "evil" }),
    '{"f":{"a":"x","tenant":"evil","z":1},"id":"00000000-0000-4000-8000-0000000000aa","table":"transactions","tenant":"00000000-0000-4000-8000-000000000001","v":1}',
  );
  assert.equal(canonicalJson(ctx, { b: 1, a: 2 }), canonicalJson(ctx, { a: 2, b: 1 }));
});

test("a field named __proto__ stays an ordinary key", () => {
  const f = JSON.parse('{"__proto__":"x","a":1}') as Record<string, string | number>;
  assert.equal(canonicalJson(ctx, f), canonicalJson(ctx, f));
  assert.match(canonicalJson(ctx, f), /"f":\{"__proto__":"x","a":1\}/);
});

test("header is format v1 then the TSK version as u16 big-endian", () => {
  const sealed = seal.sealRecord({ ...tsk, version: 0x0102 }, ctx, fields);
  assert.deepEqual([...sealed.subarray(0, 3)], [0x01, 0x01, 0x02]);
  assert.deepEqual(seal.readHeader(sealed), { format: 1, tskVersion: 0x0102 });
});

test("readHeader fails closed on an unknown format, version 0 and a header with no body", () => {
  const sealed = seal.sealRecord(tsk, ctx, fields);
  assert.equal(seal.readHeader(Uint8Array.of(0x02, ...sealed.subarray(1))), null);
  assert.equal(seal.readHeader(Uint8Array.of(0x01, 0, 0, ...sealed.subarray(3))), null);
  assert.equal(seal.readHeader(sealed.subarray(0, 3)), null);
});

test("sealing is randomised (ephemeral sender key per message)", () => {
  const a = seal.sealRecord(tsk, ctx, fields);
  const b = seal.sealRecord(tsk, ctx, fields);
  assert.equal(a.length, b.length);
  assert.notDeepEqual(a, b);
});

test("padding: lengths fall in 64-byte buckets, so a short and a longer description seal to the same size", () => {
  const base = seal.sealRecord(tsk, ctx, { d: "A" }).length;
  assert.equal(seal.sealRecord(tsk, ctx, { d: "A".repeat(30) }).length, base);
  // header + crypto_box_SEALBYTES (48) + a whole number of 64-byte blocks
  assert.equal((base - seal.HEADER_BYTES - 48) % seal.PAD_BLOCK, 0);
  assert.ok(seal.sealRecord(tsk, ctx, { d: "A".repeat(200) }).length > base);
});

test("no plaintext marker appears in the sealed bytes", () => {
  const sealed = Buffer.from(seal.sealRecord(tsk, ctx, { description: "PLAINTEXT-MARKER-7f3a" }));
  assert.equal(sealed.indexOf("PLAINTEXT-MARKER-7f3a"), -1);
  assert.equal(sealed.indexOf(ctx.tenant), -1);
});

test("bad inputs are refused before any crypto, with a code and no value in the message", () => {
  const code = (fn: () => unknown, expected: string) =>
    assert.throws(fn, (e: unknown) => (e instanceof seal.SealError || e instanceof seal.FormatError) && e.code === expected && e.message === expected);
  code(() => seal.sealRecord({ ...tsk, version: 0 }, ctx, fields), "bad_version");
  code(() => seal.sealRecord({ ...tsk, version: 0x10000 }, ctx, fields), "bad_version");
  code(() => seal.sealRecord({ ...tsk, version: 1.5 }, ctx, fields), "bad_version");
  code(() => seal.sealRecord({ ...tsk, publicKey: new Uint8Array(31) }, ctx, fields), "bad_public_key");
  code(() => seal.sealRecord(tsk, { ...ctx, tenant: "not-a-uuid" }, fields), "bad_context");
  code(() => seal.sealRecord(tsk, { ...ctx, id: ctx.id.toUpperCase() }, fields), "bad_context");
  code(() => seal.sealRecord(tsk, { ...ctx, table: "Transactions; drop" }, fields), "bad_context");
  code(() => seal.sealRecord(tsk, ctx, { amount: Number.NaN }), "bad_field");
  code(() => seal.sealRecord(tsk, ctx, { amount: Number.POSITIVE_INFINITY }), "bad_field");
  code(() => seal.sealRecord(tsk, ctx, { nested: { a: 1 } } as never), "bad_field");
  code(() => seal.sealRecord(tsk, ctx, { list: [1] } as never), "bad_field");
  code(() => seal.sealRecord(tsk, ctx, { when: new Date(0) } as never), "bad_field");
  code(() => seal.sealRecord(tsk, ctx, null as never), "bad_field");
});

test("encodeChallenge lays out prefix, tenant, purpose, version and nonce, and refuses bad inputs", () => {
  const nonce = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
  const c = seal.encodeChallenge(ctx.tenant, "recovery", 0x0102, nonce);
  assert.equal(c.length, seal.POP_CHALLENGE_BYTES);
  assert.equal(Buffer.from(c.subarray(0, 12)).toString("latin1"), "PANE-POP-v1\0");
  assert.deepEqual([...c.subarray(28, 31)], [4, 0x01, 0x02]);
  assert.deepEqual(c.subarray(31), nonce);
  const code = (fn: () => unknown, expected: string) =>
    assert.throws(fn, (e: unknown) => e instanceof seal.FormatError && e.code === expected && e.message === expected);
  code(() => seal.encodeChallenge("nope", "grant", 1, nonce), "bad_context");
  code(() => seal.encodeChallenge(ctx.tenant, "grant", 0, nonce), "bad_version");
  code(() => seal.encodeChallenge(ctx.tenant, "grant", 1, nonce.subarray(1)), "bad_challenge");
  code(() => seal.encodeChallenge(ctx.tenant, "constructor" as never, 1, nonce), "bad_challenge");
});

test("sealChallenge output is a 63-byte sealed box carrying no plaintext", () => {
  const box = seal.sealChallenge(tsk.publicKey, seal.encodeChallenge(ctx.tenant, "grant", 1, new Uint8Array(32)));
  assert.equal(box.length, seal.POP_CHALLENGE_BYTES + 48);
  assert.equal(Buffer.from(box).indexOf("PANE-POP"), -1);
});
