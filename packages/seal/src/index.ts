/**
 * @pane/seal: the only crypto the server runs on financial content (user-key-design §2.6, PRI-666).
 *
 * It seals a row (or a PoP challenge, key-model §2.3) to the tenant's public key and has no way to open anything. No open function is
 * exported, imported or referenced in this package, and the libsodium handle never leaves this file.
 * tests/seal-boundary.test.ts (T-SEAL-1) keeps it that way for every server package.
 *
 * A sealed box gives confidentiality and integrity, not sender authenticity: the server is the sender,
 * so it can forge, drop or replay rows (user-key-design §7). Sealing makes it unable to read, not honest.
 */
import sodium from "libsodium-wrappers";
import { HEADER_BYTES, PAD_BLOCK, POP_CHALLENGE_BYTES, POP_PREFIX, canonicalJson, encodeHeader, isValidTskVersion, type Fields, type RecordContext } from "./format.ts";

export {
  FORMAT_V1,
  FormatError,
  HEADER_BYTES,
  MAX_TSK_VERSION,
  PAD_BLOCK,
  POP_CHALLENGE_BYTES,
  POP_NONCE_BYTES,
  POP_PURPOSES,
  encodeChallenge,
  readHeader,
  type FieldValue,
  type Fields,
  type FormatErrorCode,
  type Header,
  type PopPurpose,
  type RecordContext,
} from "./format.ts";

/** Await once before the first seal; libsodium initialises its WASM module asynchronously. */
export const sodiumReady: Promise<void> = sodium.ready;

/** A tenant sealing key's public half and its version (§2.4: rows record which version sealed them). */
export interface TenantSealingKey {
  readonly version: number;
  readonly publicKey: Uint8Array;
}

/**
 * Seal one row. Throws SealError (`bad_version`, `bad_public_key`) or FormatError (`bad_context`,
 * `bad_field`) before any crypto runs; either carries a code only.
 */
export function sealRecord(tsk: TenantSealingKey, ctx: RecordContext, fields: Fields): Uint8Array {
  if (!isValidTskVersion(tsk.version)) throw new SealError("bad_version");
  if (!(tsk.publicKey instanceof Uint8Array) || tsk.publicKey.length !== sodium.crypto_box_PUBLICKEYBYTES) {
    throw new SealError("bad_public_key");
  }
  const plain = sodium.from_string(canonicalJson(ctx, fields));
  const padded = sodium.pad(plain, PAD_BLOCK);
  try {
    const box = sodium.crypto_box_seal(padded, tsk.publicKey);
    const out = new Uint8Array(HEADER_BYTES + box.length);
    out.set(encodeHeader(tsk.version), 0);
    out.set(box, HEADER_BYTES);
    return out;
  } finally {
    // Best effort: the JSON string itself cannot be wiped in JS.
    sodium.memzero(plain);
    sodium.memzero(padded);
  }
}

/**
 * Reject anything that is not a usable X25519 public key: wrong length, all zero, or a low-order point.
 * The last check is a throwaway one-byte seal, which libsodium refuses when the shared secret is all
 * zero. Run on every TSK and device public key a client posts (key-model §2.1); throws SealError.
 */
export function assertSealablePublicKey(pub: unknown): asserts pub is Uint8Array {
  if (!(pub instanceof Uint8Array) || pub.length !== sodium.crypto_box_PUBLICKEYBYTES || pub.every((b) => b === 0)) {
    throw new SealError("bad_public_key");
  }
  try {
    sodium.crypto_box_seal(Uint8Array.of(0), pub);
  } catch {
    throw new SealError("bad_public_key");
  }
}

/**
 * Seal a proof-of-possession challenge (key-model §2.3) to the tenant's current TSK. Unpadded: every
 * challenge is the same 63 bytes. Only a well-formed challenge is accepted, so this cannot be used to
 * seal anything else under the challenge's name. Build `plaintext` with `encodeChallenge`.
 */
export function sealChallenge(tskPub: Uint8Array, plaintext: Uint8Array): Uint8Array {
  assertSealablePublicKey(tskPub);
  if (
    !(plaintext instanceof Uint8Array) ||
    plaintext.length !== POP_CHALLENGE_BYTES ||
    !POP_PREFIX.every((b, i) => plaintext[i] === b)
  ) {
    throw new SealError("bad_challenge");
  }
  return sodium.crypto_box_seal(plaintext, tskPub);
}

export type SealErrorCode = "bad_public_key" | "bad_version" | "bad_challenge";

export class SealError extends Error {
  readonly code: SealErrorCode;
  constructor(code: SealErrorCode) {
    super(code);
    this.code = code;
    this.name = "SealError";
  }
}
