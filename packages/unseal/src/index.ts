/**
 * @pane/unseal: client builds only (user-key-design §2.6, PRI-666). Opens sealed records and device grants,
 * and holds every key-model helper that touches a private key (key-model §3.2, PRI-669): safety codes,
 * PoP answers, recovery codes and recovery blobs. Uses the libsodium sumo build for Argon2id and SHA-256.
 *
 * No server package may import this or reference any open function: tests/seal-boundary.test.ts (T-SEAL-1)
 * and the `pane-seal/no-open` lint rule enforce that. In apps/web only "use client" modules may import it.
 * Every failure throws UnsealError with a code only, never ciphertext or a field value.
 */
// A Next.js server component that imports this fails the build (the "react-server" condition throws); a no-op elsewhere.
import "client-only";
import sodium from "libsodium-wrappers-sumo";
import {
  isPopPurpose,
  isUuid,
  isValidContext,
  isValidFields,
  isValidTskVersion,
  readHeader,
  uuidBytes,
  HEADER_BYTES,
  PAD_BLOCK,
  POP_CHALLENGE_BYTES,
  POP_NONCE_BYTES,
  POP_PREFIX,
  POP_PURPOSES,
  type Fields,
  type PopPurpose,
  type RecordContext,
} from "@pane/seal/format";
import { bitsToWords, indicesToBits, typedWordIndex, wordIndex } from "./words.ts";

export type { FieldValue, Fields, PopPurpose, RecordContext } from "@pane/seal/format";

/** Await once before the first call; libsodium initialises its WASM module asynchronously. */
export const sodiumReady: Promise<void> = sodium.ready;

export type UnsealErrorCode =
  | "unknown_format"
  | "unknown_key_version"
  | "open_failed"
  | "context_mismatch"
  | "bad_context"
  | "bad_grant"
  | "bad_challenge"
  | "bad_safety_code"
  | "bad_recovery_code";

export class UnsealError extends Error {
  readonly code: UnsealErrorCode;
  constructor(code: UnsealErrorCode) {
    super(code);
    this.code = code;
    this.name = "UnsealError";
  }
}

export interface KeyPair {
  readonly version: number;
  readonly publicKey: Uint8Array;
  readonly privateKey: Uint8Array;
}

/** Every TSK version this device can open, keyed by version (§2.4 key history). */
export type Keyring = ReadonlyMap<number, KeyPair>;

/** What a device learns from its grant: the keys, and the tenant they belong to (§2.3, revision 3). */
export interface Unlocked {
  readonly tenant: string;
  readonly keyring: Keyring;
}

/** A fresh X25519 key pair: a TSK version (§2.2) or a device key (version unused, 0). */
export function generateKeyPair(version = 0): KeyPair {
  const kp = sodium.crypto_box_keypair();
  return { version, publicKey: kp.publicKey, privateKey: kp.privateKey };
}

/** True when `publicKey` is the one `privateKey` derives. */
function isPair(publicKey: Uint8Array, privateKey: Uint8Array): boolean {
  if (!(publicKey instanceof Uint8Array) || !(privateKey instanceof Uint8Array)) return false;
  if (publicKey.length !== sodium.crypto_box_PUBLICKEYBYTES || privateKey.length !== sodium.crypto_box_SECRETKEYBYTES) return false;
  return sodium.memcmp(sodium.crypto_scalarmult_base(privateKey), publicKey);
}

const b64 = {
  encode: (b: Uint8Array): string => sodium.to_base64(b, sodium.base64_variants.ORIGINAL),
  decode: (s: string): Uint8Array => sodium.from_base64(s, sodium.base64_variants.ORIGINAL),
};

/** Grant body (key-model §3.2): the tenant and its whole TSK history, newest first. Not padded: every grant has this shape. */
interface GrantBody {
  v: 1;
  tenant: string;
  keys: { version: number; pub: string; priv: string }[];
}

/** The grant body as bytes, after checking the tenant and that every key pair is genuine. Caller wipes it. */
function grantBodyBytes(unlocked: Unlocked): Uint8Array {
  if (!isUuid(unlocked.tenant)) throw new UnsealError("bad_context");
  const keys = [...unlocked.keyring.values()].sort((a, b) => b.version - a.version);
  if (keys.length === 0 || keys.some((k) => !isValidTskVersion(k.version) || !isPair(k.publicKey, k.privateKey))) {
    throw new UnsealError("bad_grant");
  }
  const body: GrantBody = {
    v: 1,
    tenant: unlocked.tenant,
    keys: keys.map((k) => ({ version: k.version, pub: b64.encode(k.publicKey), priv: b64.encode(k.privateKey) })),
  };
  return sodium.from_string(JSON.stringify(body));
}

/**
 * Refuses a body that is not v1, names no valid tenant, repeats a version, or carries a key pair whose
 * public key is not the one its private key derives (a planted pair). Shared by grants and recovery blobs.
 */
function parseGrantBody(plain: Uint8Array): Unlocked {
  let body: Partial<GrantBody>;
  try {
    body = JSON.parse(sodium.to_string(plain)) as Partial<GrantBody>;
  } catch {
    throw new UnsealError("bad_grant");
  }
  if (body === null || typeof body !== "object" || body.v !== 1 || !isUuid(body.tenant) || !Array.isArray(body.keys) || body.keys.length === 0) {
    throw new UnsealError("bad_grant");
  }
  const ring = new Map<number, KeyPair>();
  for (const k of body.keys) {
    if (k === null || typeof k !== "object" || !isValidTskVersion(k.version) || ring.has(k.version)) throw new UnsealError("bad_grant");
    if (typeof k.pub !== "string" || typeof k.priv !== "string") throw new UnsealError("bad_grant");
    let publicKey: Uint8Array;
    let privateKey: Uint8Array;
    try {
      publicKey = b64.decode(k.pub);
      privateKey = b64.decode(k.priv);
    } catch {
      throw new UnsealError("bad_grant");
    }
    if (!isPair(publicKey, privateKey)) throw new UnsealError("bad_grant");
    ring.set(k.version, { version: k.version, publicKey, privateKey });
  }
  return { tenant: body.tenant, keyring: ring };
}

function sealGrantTo(unlocked: Unlocked, devicePub: Uint8Array): Uint8Array {
  if (!(devicePub instanceof Uint8Array) || devicePub.length !== sodium.crypto_box_PUBLICKEYBYTES) throw new UnsealError("bad_grant");
  const plain = grantBodyBytes(unlocked);
  try {
    return sodium.crypto_box_seal(plain, devicePub);
  } catch {
    // libsodium refuses a low-order public key.
    throw new UnsealError("bad_grant");
  } finally {
    sodium.memzero(plain);
  }
}

const SAFETY_CODE_WORDS = 8;
const SAFETY_CODE_BYTES = 11; // 88 bits
// TextEncoder, not sodium.from_string: this runs at import, before sodium.ready.
const SAFETY_DOMAIN = new TextEncoder().encode("pane-safety-v1");

/**
 * The 8-word safety code for a device key (key-model §3.2): BLAKE2b-256("pane-safety-v1" ‖ tenant uuid
 * bytes ‖ devicePub), first 88 bits as 8 × 11-bit indices into the BIP-39 English list. The new device
 * and the approving device each compute it, and the user confirms the two screens match (§2.4).
 */
export function safetyCode(tenantId: string, devicePub: Uint8Array): string[] {
  if (!isUuid(tenantId)) throw new UnsealError("bad_context");
  if (!(devicePub instanceof Uint8Array) || devicePub.length !== sodium.crypto_box_PUBLICKEYBYTES) throw new UnsealError("bad_grant");
  return bitsToWords(safetyCodeBits(tenantId, devicePub), SAFETY_CODE_WORDS);
}

function safetyCodeBits(tenantId: string, devicePub: Uint8Array): Uint8Array {
  const input = Uint8Array.of(...SAFETY_DOMAIN, ...uuidBytes(tenantId), ...devicePub);
  return sodium.crypto_generichash(32, input, null).slice(0, SAFETY_CODE_BYTES);
}

/**
 * Run on an unlocked device to approve another one (key-model §2.4): seal the tenant and its whole key
 * history to `devicePub`. `confirmedCode` is the code the user confirmed matches the new device's
 * screen; it is recomputed from `devicePub` here and compared in constant time, so a device key the
 * server swapped in cannot be granted. This is the only export that seals a grant for another device.
 */
export function sealGrantForDevice(unlocked: Unlocked, devicePub: Uint8Array, confirmedCode: readonly string[]): Uint8Array {
  if (!isUuid(unlocked.tenant)) throw new UnsealError("bad_context");
  if (!(devicePub instanceof Uint8Array) || devicePub.length !== sodium.crypto_box_PUBLICKEYBYTES) throw new UnsealError("bad_grant");
  if (!Array.isArray(confirmedCode) || confirmedCode.length !== SAFETY_CODE_WORDS) throw new UnsealError("bad_safety_code");
  const indices = confirmedCode.map((w) => (typeof w === "string" ? wordIndex(w) : undefined));
  if (indices.some((i) => i === undefined)) throw new UnsealError("bad_safety_code");
  const expected = safetyCodeBits(unlocked.tenant, devicePub);
  if (!sodium.memcmp(expected, indicesToBits(indices as number[], SAFETY_CODE_BYTES))) throw new UnsealError("bad_safety_code");
  return sealGrantTo(unlocked, devicePub);
}

/**
 * Seal a grant to this device's own key: at init (R2) and after recovery (§2.7). Refuses a pair whose
 * public key does not derive from its private key, so it cannot be pointed at someone else's key.
 */
export function sealOwnGrant(unlocked: Unlocked, ownDevice: KeyPair): Uint8Array {
  if (!isPair(ownDevice.publicKey, ownDevice.privateKey)) throw new UnsealError("bad_grant");
  return sealGrantTo(unlocked, ownDevice.publicKey);
}

/** Open this device's grant. Refuses a malformed body or a planted key pair (see parseGrantBody). */
export function openGrant(grant: Uint8Array, device: KeyPair): Unlocked {
  if (!isPair(device.publicKey, device.privateKey)) throw new UnsealError("bad_grant");
  let plain: Uint8Array;
  try {
    plain = sodium.crypto_box_seal_open(grant, device.publicKey, device.privateKey);
  } catch {
    throw new UnsealError("bad_grant");
  }
  try {
    return parseGrantBody(plain);
  } finally {
    sodium.memzero(plain);
  }
}

/**
 * Answer a proof-of-possession challenge (key-model §2.3) from R3's `{version, box}`. Returns the
 * 32-byte nonce only if the plaintext is exactly a challenge for this tenant, this purpose and that
 * key version; otherwise throws `bad_challenge` and returns nothing. Every check is on the decrypted
 * bytes, so a server that sends a sealed record dressed as a challenge learns nothing (T-SEAL-6).
 */
export function answerChallenge(unlocked: Unlocked, challenge: { version: number; box: Uint8Array }, expected: { purpose: PopPurpose }): Uint8Array {
  if (!isPopPurpose(expected?.purpose) || !isUuid(unlocked.tenant)) throw new UnsealError("bad_challenge");
  const key = isValidTskVersion(challenge?.version) ? unlocked.keyring.get(challenge.version) : undefined;
  if (!key || !(challenge.box instanceof Uint8Array)) throw new UnsealError("bad_challenge");
  let plain: Uint8Array;
  try {
    plain = sodium.crypto_box_seal_open(challenge.box, key.publicKey, key.privateKey);
  } catch {
    throw new UnsealError("bad_challenge");
  }
  try {
    const p = POP_PREFIX.length;
    if (plain.length !== POP_CHALLENGE_BYTES) throw new UnsealError("bad_challenge");
    if (!sodium.memcmp(plain.subarray(0, p), POP_PREFIX)) throw new UnsealError("bad_challenge");
    if (!sodium.memcmp(plain.subarray(p, p + 16), uuidBytes(unlocked.tenant))) throw new UnsealError("bad_challenge");
    if (plain[p + 16] !== POP_PURPOSES[expected.purpose]) throw new UnsealError("bad_challenge");
    if (((plain[p + 17]! << 8) | plain[p + 18]!) !== challenge.version) throw new UnsealError("bad_challenge");
    return plain.slice(POP_CHALLENGE_BYTES - POP_NONCE_BYTES);
  } finally {
    sodium.memzero(plain);
  }
}

/** A recovery code (key-model §3.2): 12 words for the user to keep, and the 16 bytes the KDF takes. */
export interface RecoveryCode {
  readonly words: string[];
  readonly entropy: Uint8Array;
}

const RECOVERY_ENTROPY_BYTES = 16;
const RECOVERY_CODE_WORDS = 12;

/** 4-bit checksum: the top nibble of SHA-256(entropy), as BIP-39 does for 128 bits. */
function withChecksum(entropy: Uint8Array): Uint8Array {
  const out = new Uint8Array(RECOVERY_ENTROPY_BYTES + 1);
  out.set(entropy, 0);
  out[RECOVERY_ENTROPY_BYTES] = sodium.crypto_hash_sha256(entropy)[0]! & 0xf0;
  return out;
}

/** 128 fresh random bits plus a 4-bit checksum, as 12 BIP-39 words (correction 2 in key-model §0). */
export function newRecoveryCode(): RecoveryCode {
  const entropy = sodium.randombytes_buf(RECOVERY_ENTROPY_BYTES);
  const bits = withChecksum(entropy);
  try {
    return { words: bitsToWords(bits, RECOVERY_CODE_WORDS), entropy };
  } finally {
    sodium.memzero(bits);
  }
}

/**
 * The entropy of a typed recovery code. Case-insensitive; words may be separated by spaces, commas or
 * hyphens, and each may be shortened to any prefix of four letters or more. Throws `bad_recovery_code`
 * unless it is exactly 12 known words with a valid checksum.
 */
export function parseRecoveryCode(input: string): Uint8Array {
  if (typeof input !== "string") throw new UnsealError("bad_recovery_code");
  const tokens = input.normalize("NFKC").trim().split(/[\s,\-]+/).filter(Boolean);
  if (tokens.length !== RECOVERY_CODE_WORDS) throw new UnsealError("bad_recovery_code");
  const indices = tokens.map(typedWordIndex);
  if (indices.some((i) => i === undefined)) throw new UnsealError("bad_recovery_code");
  const bits = indicesToBits(indices as number[], RECOVERY_ENTROPY_BYTES + 1);
  const entropy = bits.slice(0, RECOVERY_ENTROPY_BYTES);
  const check = withChecksum(entropy);
  const ok = check[RECOVERY_ENTROPY_BYTES] === bits[RECOVERY_ENTROPY_BYTES];
  sodium.memzero(bits);
  sodium.memzero(check);
  if (!ok) {
    sodium.memzero(entropy);
    throw new UnsealError("bad_recovery_code");
  }
  return entropy;
}

/**
 * Argon2id parameters for the recovery KDF (key-model §3.2). The code is full-entropy, so the KDF is a
 * speed bump, not the security: INTERACTIVE to seal, and the opener accepts only what the
 * recovery_blobs CHECK accepts, so a server cannot serve weak parameters or exhaust memory.
 */
export const RECOVERY_KDF = Object.freeze({
  alg: 2, // crypto_pwhash_ALG_ARGON2ID13
  saltBytes: 16,
  opslimit: 2, // crypto_pwhash_OPSLIMIT_INTERACTIVE
  memlimit: 64 * 1024 * 1024, // crypto_pwhash_MEMLIMIT_INTERACTIVE
  minOpslimit: 2,
  maxOpslimit: 4,
  minMemlimit: 64 * 1024 * 1024,
  maxMemlimit: 256 * 1024 * 1024,
});
const RECOVERY_BLOB_V1 = 0x01;

export interface RecoveryKdfParams {
  readonly salt: Uint8Array;
  readonly opslimit: number;
  readonly memlimit: number;
}

/** What R2, R12 and R14 post as `recovery`: the KDF parameters and the blob. */
export interface SealedRecovery extends RecoveryKdfParams {
  readonly blob: Uint8Array;
}

function recoveryKey(entropy: Uint8Array, params: RecoveryKdfParams): Uint8Array {
  return sodium.crypto_pwhash(
    sodium.crypto_secretbox_KEYBYTES,
    entropy,
    params.salt,
    params.opslimit,
    params.memlimit,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
}

function isRecoveryEntropy(entropy: unknown): entropy is Uint8Array {
  return entropy instanceof Uint8Array && entropy.length === RECOVERY_ENTROPY_BYTES;
}

/**
 * Seal the tenant and its key history under the recovery code (key-model §3.2):
 * K_rec = Argon2id(entropy, salt), blob = 0x01 ‖ nonce (24) ‖ secretbox(grant body, nonce, K_rec).
 * The KDF takes the 16 entropy bytes, not the typed words, so Unicode normalisation cannot matter.
 */
export function sealRecoveryBlob(unlocked: Unlocked, entropy: Uint8Array): SealedRecovery {
  if (!isRecoveryEntropy(entropy)) throw new UnsealError("bad_recovery_code");
  const params = { salt: sodium.randombytes_buf(RECOVERY_KDF.saltBytes), opslimit: RECOVERY_KDF.opslimit, memlimit: RECOVERY_KDF.memlimit };
  const plain = grantBodyBytes(unlocked);
  const key = recoveryKey(entropy, params);
  try {
    const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
    const box = sodium.crypto_secretbox_easy(plain, nonce, key);
    return { ...params, blob: Uint8Array.of(RECOVERY_BLOB_V1, ...nonce, ...box) };
  } finally {
    sodium.memzero(plain);
    sodium.memzero(key);
  }
}

/**
 * Open a recovery blob with the code's entropy. Parameters outside RECOVERY_KDF's bounds and blobs not
 * in format v1 are refused before the KDF runs (`bad_grant`); a wrong code or a tampered blob fails as
 * `bad_recovery_code`; the body gets the same checks as a grant.
 */
export function openRecoveryBlob(blob: Uint8Array, params: RecoveryKdfParams, entropy: Uint8Array): Unlocked {
  if (!isRecoveryEntropy(entropy)) throw new UnsealError("bad_recovery_code");
  const k = RECOVERY_KDF;
  if (
    params === null || typeof params !== "object" ||
    !(params.salt instanceof Uint8Array) || params.salt.length !== k.saltBytes ||
    !Number.isInteger(params.opslimit) || params.opslimit < k.minOpslimit || params.opslimit > k.maxOpslimit ||
    !Number.isInteger(params.memlimit) || params.memlimit < k.minMemlimit || params.memlimit > k.maxMemlimit
  ) {
    throw new UnsealError("bad_grant");
  }
  const n = sodium.crypto_secretbox_NONCEBYTES;
  if (!(blob instanceof Uint8Array) || blob.length < 1 + n + sodium.crypto_secretbox_MACBYTES || blob[0] !== RECOVERY_BLOB_V1) {
    throw new UnsealError("bad_grant");
  }
  const key = recoveryKey(entropy, params);
  let plain: Uint8Array;
  try {
    plain = sodium.crypto_secretbox_open_easy(blob.subarray(1 + n), blob.subarray(1, 1 + n), key);
  } catch {
    throw new UnsealError("bad_recovery_code");
  } finally {
    sodium.memzero(key);
  }
  try {
    return parseGrantBody(plain);
  } finally {
    sodium.memzero(plain);
  }
}

const RECORD_KEYS = ["f", "id", "table", "tenant", "v"].join(",");

/**
 * Open one sealed row fetched as `expected` (its tenant, table and row id). Fails closed on an unknown
 * format, an unknown key version, any tampering, or a record whose bound context is not `expected`.
 */
export function openRecord(keyring: Keyring, sealed: Uint8Array, expected: RecordContext): Fields {
  if (!isValidContext(expected)) throw new UnsealError("bad_context");
  const header = readHeader(sealed);
  if (!header) throw new UnsealError("unknown_format");
  const key = keyring.get(header.tskVersion);
  if (!key) throw new UnsealError("unknown_key_version");

  let parsed: Record<string, unknown>;
  try {
    const padded = sodium.crypto_box_seal_open(sealed.subarray(HEADER_BYTES), key.publicKey, key.privateKey);
    try {
      parsed = JSON.parse(sodium.to_string(sodium.unpad(padded, PAD_BLOCK))) as Record<string, unknown>;
    } finally {
      sodium.memzero(padded);
    }
  } catch {
    throw new UnsealError("open_failed");
  }
  if (parsed === null || typeof parsed !== "object" || Object.keys(parsed).sort().join(",") !== RECORD_KEYS || parsed.v !== 1) {
    throw new UnsealError("open_failed");
  }
  if (parsed.tenant !== expected.tenant || parsed.table !== expected.table || parsed.id !== expected.id) {
    throw new UnsealError("context_mismatch");
  }
  if (!isValidFields(parsed.f)) throw new UnsealError("open_failed");
  return parsed.f;
}
