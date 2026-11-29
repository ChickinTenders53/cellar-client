/**
 * Cross-language known-answer vectors, TypeScript side (PRI-959, Board addition 2026-10-13).
 *
 * vectors/sealed-v1.json is sealed by `@pane/seal` and framed by the test-only encoder (packages/seal/test-support/frames.ts). This test opens every row
 * with the TypeScript client and checks the committed frames are byte for byte what the encoders produce for those
 * rows. The Python extension opens the same file (apps/libreoffice-ext/tests/test_vectors.py), so both readers are
 * held to one set of bytes. Sealing is randomised, so nothing here regenerates the file. Synthetic data only.
 *
 * Python-written, TypeScript-read: `PY_WRITTEN` (set by scripts/heavy/libreoffice-e2e.sh) names the JSON the
 * extension wrote while enrolling (device public key, safety words); this test recomputes the words in TypeScript.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { encodeSealedFrame, encodeTombstoneFrame } from "../../seal/test-support/frames.ts";
import { openGrant, openRecord, safetyCode, sodiumReady, UnsealError, type KeyPair } from "../src/index.ts";

await sodiumReady;
const read = (name: string) => JSON.parse(readFileSync(new URL(`../vectors/${name}`, import.meta.url), "utf8"));
const KEY_MODEL = read("key-model-v1.json");
const V = read("sealed-v1.json");
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

async function unlocked() {
  const sodium = (await import("libsodium-wrappers-sumo")).default;
  const priv = fromHex(KEY_MODEL.grant.deviceScalarHex);
  const pair = { version: 0, publicKey: sodium.crypto_scalarmult_base(priv), privateKey: priv } as unknown as KeyPair;
  return openGrant(fromHex(KEY_MODEL.grant.boxHex), pair);
}

test("every committed row opens in TypeScript to its fields", async () => {
  const { keyring, tenant } = await unlocked();
  assert.equal(tenant, V.tenant);
  assert.ok(V.rows.length >= 7);
  for (const r of V.rows) {
    const fields = openRecord(keyring, fromHex(r.sealedHex), { tenant: V.tenant, table: r.binding, id: r.id });
    assert.deepEqual(fields, r.fields, `${r.table} ${r.id}`);
  }
});

test("every must-fail case fails with its code", async () => {
  const { keyring } = await unlocked();
  assert.ok(V.negative.length >= 4);
  for (const n of V.negative) {
    assert.throws(
      () => openRecord(keyring, fromHex(n.sealedHex), { tenant: n.tenant, table: n.table, id: n.id }),
      (e: unknown) => e instanceof UnsealError && e.code === n.expect,
      n.name,
    );
  }
});

test("committed frames are exactly what the fixture encoder produces for the committed rows", () => {
  const rowsFor = (table: string, after: number, batch: number) =>
    V.rows
      .filter((r: any) => r.table === table && r.seq > after && r.batch <= batch)
      .map((r: any) => ({ id: r.id, seq: r.seq, sealed: Buffer.from(r.sealedHex, "hex"), meta: r.meta }));
  let checked = 0;
  for (const [key, frameHex] of Object.entries<string>(V.frames)) {
    const m = /^([a-z]+)@(\d+)#(\d+)$/.exec(key)!;
    const [table, after, batch] = [m[1]!, Number(m[2]), Number(m[3])];
    const expected =
      table === "tombstones"
        ? encodeTombstoneFrame(V.tombstones.filter((t: any) => t.seq > after && t.batch <= batch), false)
        : encodeSealedFrame(rowsFor(table, after, batch), false);
    assert.equal(frameHex, expected.toString("hex"), key);
    checked++;
  }
  assert.ok(checked >= 9);
});

test("Python-written enrolment output: the safety words recompute the same in TypeScript", { skip: !process.env.PY_WRITTEN }, () => {
  const path = process.env.PY_WRITTEN!;
  assert.ok(existsSync(path), "PY_WRITTEN names a file that does not exist");
  const written = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(written.enrolments.length >= 1, "the extension wrote no enrolment");
  for (const e of written.enrolments) {
    const pub = fromHex(e.devicePubHex);
    assert.equal(pub.length, 32);
    assert.deepEqual(safetyCode(e.tenant, pub), e.words);
  }
});
