// Key-model helpers (key-model §3, PRI-669). Synthetic values only: every fixed key is a byte counter.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import sodium from "libsodium-wrappers-sumo";
import { assertSealablePublicKey, encodeChallenge, sealChallenge, sealRecord, SealError, sodiumReady as sealReady, type PopPurpose } from "@pane/seal";
import * as unseal from "./index.ts";
import { BIP39_ENGLISH_TEXT } from "./bip39-english.ts";
import { WORDLIST } from "./words.ts";

const {
  answerChallenge, generateKeyPair, newRecoveryCode, openGrant, openRecoveryBlob, parseRecoveryCode, RECOVERY_KDF,
  safetyCode, sealGrantForDevice, sealOwnGrant, sealRecoveryBlob, UnsealError,
} = unseal;
type KeyPair = unseal.KeyPair;

await Promise.all([sealReady, unseal.sodiumReady]);

const V = JSON.parse(readFileSync(new URL("../vectors/key-model-v1.json", import.meta.url), "utf8"));
const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const ringOf = (...keys: KeyPair[]) => new Map(keys.map((k) => [k.version, k]));
const fails = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e: unknown) => e instanceof UnsealError && e.code === code && e.message === code);
const pairFromScalar = (version: number, scalarHex: string): KeyPair => {
  const privateKey = hex(scalarHex);
  return { version, privateKey, publicKey: sodium.crypto_scalarmult_base(privateKey) };
};

test("the public surface: no export seals a grant without either a confirmed safety code or the device's own key pair", () => {
  assert.deepEqual(Object.keys(unseal).sort(), [
    "RECOVERY_KDF", "UnsealError", "answerChallenge", "generateKeyPair", "newRecoveryCode", "openGrant", "openRecord",
    "openRecoveryBlob", "parseRecoveryCode", "safetyCode", "sealGrantForDevice", "sealOwnGrant", "sealRecoveryBlob", "sodiumReady",
  ]);
});

test("the vendored BIP-39 English list is the published one", () => {
  assert.equal(createHash("sha256").update(BIP39_ENGLISH_TEXT).digest("hex"), "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda");
  assert.equal(WORDLIST.length, 2048);
  assert.equal(new Set(WORDLIST.map((w) => w.slice(0, 4))).size, 2048, "four-letter prefixes are not unique");
});

test("RECOVERY_KDF is libsodium's Argon2id INTERACTIVE, within the recovery_blobs CHECK bounds", () => {
  assert.equal(RECOVERY_KDF.alg, sodium.crypto_pwhash_ALG_ARGON2ID13);
  assert.equal(RECOVERY_KDF.opslimit, sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE);
  assert.equal(RECOVERY_KDF.memlimit, sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE);
  assert.equal(RECOVERY_KDF.saltBytes, sodium.crypto_pwhash_SALTBYTES);
  assert.deepEqual([RECOVERY_KDF.minOpslimit, RECOVERY_KDF.maxOpslimit, RECOVERY_KDF.minMemlimit, RECOVERY_KDF.maxMemlimit], [2, 4, 67108864, 268435456]);
});

// ---------------------------------------------------------------------------------------------------
// Public keys (§3.1)

test("assertSealablePublicKey refuses all-zero, low-order and wrong-length keys", () => {
  const refused = [
    "00".repeat(32),
    "01" + "00".repeat(31),
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", // order 8
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", // order 8
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p - 1
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // p
  ];
  for (const h of refused) {
    assert.throws(() => assertSealablePublicKey(hex(h)), (e: unknown) => e instanceof SealError && e.code === "bad_public_key", h);
  }
  for (const bad of [new Uint8Array(31), new Uint8Array(33), "x".repeat(32), null, [...generateKeyPair().publicKey]]) {
    assert.throws(() => assertSealablePublicKey(bad), (e: unknown) => e instanceof SealError && e.code === "bad_public_key");
  }
  assertSealablePublicKey(generateKeyPair().publicKey);
});

// ---------------------------------------------------------------------------------------------------
// Proof of possession (§2.3). T-SEAL-6(b): the client never answers a non-challenge.

test("challenge plaintext matches the fixed vector", () => {
  const c = V.challenge;
  assert.equal(Buffer.from(encodeChallenge(c.tenant, c.purpose, c.version, hex(c.nonceHex))).toString("hex"), c.plaintextHex);
  assert.equal(hex(c.plaintextHex).length, 63);
});

test("a challenge sealed by the server is answered with its nonce", () => {
  const tsk = generateKeyPair(3);
  const nonce = sodium.randombytes_buf(32);
  const box = sealChallenge(tsk.publicKey, encodeChallenge(TENANT, "grant", 3, nonce));
  assert.deepEqual(answerChallenge({ tenant: TENANT, keyring: ringOf(generateKeyPair(2), tsk) }, { version: 3, box }, { purpose: "grant" }), nonce);
});

test("sealChallenge refuses anything but a well-formed 63-byte challenge, and a bad key", () => {
  const tsk = generateKeyPair(1);
  const good = encodeChallenge(TENANT, "grant", 1, new Uint8Array(32));
  const code = (fn: () => unknown, c: string) => assert.throws(fn, (e: unknown) => e instanceof SealError && e.code === c);
  code(() => sealChallenge(tsk.publicKey, good.subarray(0, 62)), "bad_challenge");
  code(() => sealChallenge(tsk.publicKey, Uint8Array.of(...good, 0)), "bad_challenge");
  const wrongPrefix = Uint8Array.from(good);
  wrongPrefix[0] = 0x7b; // "{"
  code(() => sealChallenge(tsk.publicKey, wrongPrefix), "bad_challenge");
  code(() => sealChallenge(new Uint8Array(32), good), "bad_public_key");
});

test("T-SEAL-6(b): answerChallenge refuses every non-challenge and returns no bytes", () => {
  const tsk = generateKeyPair(1);
  const unlocked = { tenant: TENANT, keyring: ringOf(tsk) };
  const nonce = new Uint8Array(32).fill(7);
  const raw = (plain: Uint8Array) => sodium.crypto_box_seal(plain, tsk.publicKey);
  const good = encodeChallenge(TENANT, "grant", 1, nonce);
  const refuse = (box: Uint8Array, purpose: PopPurpose = "grant", version = 1) => {
    let answer: Uint8Array | undefined;
    fails(() => {
      answer = answerChallenge(unlocked, { version, box }, { purpose });
    }, "bad_challenge");
    assert.equal(answer, undefined);
  };

  // A stored row dressed as a challenge: the decryption-oracle attempt.
  refuse(sealRecord(tsk, { tenant: TENANT, table: "transactions", id: "00000000-0000-4000-8000-0000000000aa" }, { d: "x" }).subarray(3));
  // A whole sealed record, header included.
  refuse(sealRecord(tsk, { tenant: TENANT, table: "transactions", id: "00000000-0000-4000-8000-0000000000aa" }, { d: "x" }));
  // Another tenant's challenge, and the wrong purpose.
  refuse(sealChallenge(tsk.publicKey, encodeChallenge(OTHER_TENANT, "grant", 1, nonce)));
  refuse(sealChallenge(tsk.publicKey, encodeChallenge(TENANT, "revoke", 1, nonce)), "grant");
  refuse(sealChallenge(tsk.publicKey, good), "rotate");
  // 62 and 64 bytes.
  refuse(raw(good.subarray(0, 62)));
  refuse(raw(Uint8Array.of(...good, 0)));
  // 63 bytes, right tenant, purpose and version, wrong prefix (for example JSON-shaped).
  for (const at of [0, 10, 11]) {
    const t = Uint8Array.from(good);
    t[at]! ^= 0x01;
    refuse(raw(t));
  }
  // The version inside does not match the one the challenge was opened as.
  refuse(raw(encodeChallenge(TENANT, "grant", 2, nonce)));
  // No key for that version, a tampered box, a non-purpose.
  refuse(sealChallenge(tsk.publicKey, good), "grant", 2);
  const tampered = sealChallenge(tsk.publicKey, good);
  tampered[tampered.length - 1]! ^= 1;
  refuse(tampered);
  refuse(sealChallenge(tsk.publicKey, good), "__proto__" as PopPurpose);
  refuse(sealChallenge(tsk.publicKey, good), "toString" as PopPurpose);
});

// ---------------------------------------------------------------------------------------------------
// Safety codes (§3.2). T-SEAL-5(c), (d).

test("T-SEAL-5(d): safety codes match the fixed vectors, and one byte of tenant or key changes the code", () => {
  for (const v of V.safetyCode) {
    assert.deepEqual(safetyCode(v.tenant, hex(v.devicePubHex)), v.words, v.devicePubHex);
  }
  const [a, b, c] = V.safetyCode;
  assert.notDeepEqual(a.words, b.words); // pub differs in its last byte
  assert.notDeepEqual(a.words, c.words); // tenant differs in its last byte
});

test("safetyCode refuses a bad tenant or key length", () => {
  fails(() => safetyCode("not-a-uuid", new Uint8Array(32)), "bad_context");
  fails(() => safetyCode("7F3A9C10-5B2E-4D61-9A8F-0C1D2E3F4A5B", new Uint8Array(32)), "bad_context");
  fails(() => safetyCode(TENANT, new Uint8Array(31)), "bad_grant");
});

test("T-SEAL-5(c): sealGrantForDevice seals only for the device whose code the user confirmed", () => {
  const unlocked = { tenant: TENANT, keyring: ringOf(generateKeyPair(1)) };
  const genuine = generateKeyPair();
  const swapped = generateKeyPair(); // a key the server substituted on the approver's side

  // The user compared the genuine device's screen, but the approver was shown the swapped key.
  fails(() => sealGrantForDevice(unlocked, swapped.publicKey, safetyCode(TENANT, genuine.publicKey)), "bad_safety_code");
  // A code computed for another tenant does not carry over.
  fails(() => sealGrantForDevice(unlocked, genuine.publicKey, safetyCode(OTHER_TENANT, genuine.publicKey)), "bad_safety_code");
  // Malformed confirmations.
  const code = safetyCode(TENANT, genuine.publicKey);
  for (const bad of [[], code.slice(0, 7), [...code, "zoo"], code.map((w) => w.toUpperCase()), [...code.slice(0, 7), "notaword"], "x" as never]) {
    fails(() => sealGrantForDevice(unlocked, genuine.publicKey, bad), "bad_safety_code");
  }
  // One word changed.
  const oneOff = [...code];
  oneOff[7] = oneOff[7] === "abandon" ? "ability" : "abandon";
  fails(() => sealGrantForDevice(unlocked, genuine.publicKey, oneOff), "bad_safety_code");

  const opened = openGrant(sealGrantForDevice(unlocked, genuine.publicKey, code), genuine);
  assert.equal(opened.tenant, TENANT);
  assert.deepEqual([...opened.keyring.keys()], [1]);
});

test("sealGrantForDevice refuses a low-order device key even with its code", () => {
  const unlocked = { tenant: TENANT, keyring: ringOf(generateKeyPair(1)) };
  const lowOrder = hex("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800");
  fails(() => sealGrantForDevice(unlocked, lowOrder, safetyCode(TENANT, lowOrder)), "bad_grant");
});

test("sealOwnGrant refuses a key pair whose public half is someone else's", () => {
  const unlocked = { tenant: TENANT, keyring: ringOf(generateKeyPair(1)) };
  const mine = generateKeyPair();
  fails(() => sealOwnGrant(unlocked, { ...mine, publicKey: generateKeyPair().publicKey }), "bad_grant");
  assert.equal(openGrant(sealOwnGrant(unlocked, mine), mine).tenant, TENANT);
});

test("grant vector: the fixed grant opens to the fixed tenant and key history, newest first", () => {
  const g = V.grant;
  const device = pairFromScalar(0, g.deviceScalarHex);
  const { tenant, keyring } = openGrant(hex(g.boxHex), device);
  assert.equal(tenant, g.tenant);
  assert.deepEqual([...keyring.keys()], g.tsk.map((k: { version: number }) => k.version));
  for (const k of g.tsk) {
    assert.equal(Buffer.from(keyring.get(k.version)!.publicKey).toString("hex"), k.pubHex);
    assert.equal(Buffer.from(keyring.get(k.version)!.privateKey).toString("hex"), k.scalarHex);
  }
  fails(() => openGrant(hex(g.boxHex), pairFromScalar(0, "ab".repeat(32))), "bad_grant");
});

// ---------------------------------------------------------------------------------------------------
// Recovery codes and blobs (§3.2)

test("recovery codes: the BIP-39 128-bit vectors parse to their entropy", () => {
  for (const v of V.recoveryCode) {
    assert.equal(Buffer.from(parseRecoveryCode(v.words.join(" "))).toString("hex"), v.entropyHex);
  }
});

test("recovery codes: case, separators and four-letter prefixes are accepted", () => {
  const v = V.recoveryCode[4]; // ozone drill grab ...
  const want = v.entropyHex;
  const parse = (s: string) => Buffer.from(parseRecoveryCode(s)).toString("hex");
  assert.equal(parse(v.words.join(" ").toUpperCase()), want);
  assert.equal(parse(`  ${v.words.join(",\n")}  `), want);
  assert.equal(parse(v.words.join("-")), want);
  assert.equal(parse(v.words.map((w: string) => w.slice(0, 4)).join(" ")), want);
  assert.equal(parse(v.words.map((w: string) => w.slice(0, Math.max(4, w.length - 1))).join(" ")), want);
});

test("recovery codes: a wrong checksum, wrong count, unknown word or short non-word is refused", () => {
  const words: string[] = V.recoveryCode[4].words;
  const bad = [
    [...words.slice(0, 11), words[11] === "picnic" ? "pig" : "picnic"], // checksum
    words.slice(0, 11),
    [...words, "zoo"],
    [...words.slice(0, 11), "qwerty"],
    [...words.slice(0, 11), "pic"], // shorter than four letters and not a word
    [...words.slice(0, 11), "picnx"], // right four-letter prefix, wrong continuation
  ];
  for (const b of bad) fails(() => parseRecoveryCode(b.join(" ")), "bad_recovery_code");
  fails(() => parseRecoveryCode(null as never), "bad_recovery_code");
  fails(() => parseRecoveryCode(""), "bad_recovery_code");
});

test("newRecoveryCode: 12 words that parse back to its 16 random bytes", () => {
  const a = newRecoveryCode();
  const b = newRecoveryCode();
  assert.equal(a.words.length, 12);
  assert.equal(a.entropy.length, 16);
  assert.deepEqual(parseRecoveryCode(a.words.join(" ")), a.entropy);
  assert.notDeepEqual(a.entropy, b.entropy);
});

test("recovery blob vector: the fixed blob opens with the fixed code to the fixed key history", () => {
  const r = V.recoveryBlob;
  const params = { salt: hex(r.saltHex), opslimit: r.opslimit, memlimit: r.memlimit };
  const entropy = parseRecoveryCode(r.words.join(" "));
  assert.equal(Buffer.from(entropy).toString("hex"), r.entropyHex);
  const { tenant, keyring } = openRecoveryBlob(hex(r.blobHex), params, entropy);
  assert.equal(tenant, r.tenant);
  for (const k of V.grant.tsk) assert.equal(Buffer.from(keyring.get(k.version)!.publicKey).toString("hex"), k.pubHex);
  assert.deepEqual([...hex(r.blobHex).subarray(0, 25)], [1, ...hex(r.nonceHex)]);
});

test("recovery blob: round trip, wrong code and tampering", () => {
  const tsk = generateKeyPair(4);
  const code = newRecoveryCode();
  const sealed = sealRecoveryBlob({ tenant: TENANT, keyring: ringOf(generateKeyPair(3), tsk) }, code.entropy);
  assert.equal(sealed.salt.length, 16);
  assert.equal(sealed.opslimit, RECOVERY_KDF.opslimit);
  assert.equal(sealed.memlimit, RECOVERY_KDF.memlimit);
  assert.equal(sealed.blob[0], 0x01);
  assert.ok(sealed.blob.length >= 41 && sealed.blob.length <= 16384);
  const opened = openRecoveryBlob(sealed.blob, sealed, code.entropy);
  assert.equal(opened.tenant, TENANT);
  assert.deepEqual(opened.keyring.get(4)!.privateKey, tsk.privateKey);

  fails(() => openRecoveryBlob(sealed.blob, sealed, newRecoveryCode().entropy), "bad_recovery_code");
  const t = Uint8Array.from(sealed.blob);
  t[t.length - 1]! ^= 1;
  fails(() => openRecoveryBlob(t, sealed, code.entropy), "bad_recovery_code");
});

test("recovery blob: weak, oversized or malformed parameters and unknown formats are refused before the KDF", () => {
  const r = V.recoveryBlob;
  const blob = hex(r.blobHex);
  const entropy = hex(r.entropyHex);
  const params = { salt: hex(r.saltHex), opslimit: r.opslimit, memlimit: r.memlimit };
  const MiB = 1024 * 1024;
  for (const p of [
    { ...params, opslimit: 1 },
    { ...params, opslimit: 5 },
    { ...params, opslimit: 2.5 },
    { ...params, memlimit: 32 * MiB },
    { ...params, memlimit: 256 * MiB + 1 },
    { ...params, salt: new Uint8Array(15) },
    null as never,
  ]) {
    const started = Date.now();
    fails(() => openRecoveryBlob(blob, p, entropy), "bad_grant");
    assert.ok(Date.now() - started < 100, "the KDF ran on refused parameters");
  }
  fails(() => openRecoveryBlob(Uint8Array.of(0x02, ...blob.subarray(1)), params, entropy), "bad_grant");
  fails(() => openRecoveryBlob(blob.subarray(0, 40), params, entropy), "bad_grant");
  fails(() => openRecoveryBlob(blob, params, new Uint8Array(15)), "bad_recovery_code");
  fails(() => sealRecoveryBlob({ tenant: TENANT, keyring: ringOf(generateKeyPair(1)) }, new Uint8Array(32)), "bad_recovery_code");
});
