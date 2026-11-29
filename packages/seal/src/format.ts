/**
 * Sealed record format v1 (user-key-design §2.5, PRI-666). Pure: no crypto here, so the client
 * opener shares the exact encoding and checks without pulling in the sealer.
 *
 *   0x01 (format v1) ‖ tsk_version (u16 BE) ‖ crypto_box_seal( sodium_pad( canonical JSON, 64 ) )
 *   canonical JSON = { "f": {...fields}, "id": <row uuid>, "table": <name>, "tenant": <uuid>, "v": 1 }
 *
 * Sealed boxes take no AAD, so the row's context travels inside the sealed plaintext and every client
 * checks it against the row it fetched (the T-VAULT-3 role: no relocating a ciphertext to another row).
 * Fields sit under "f" so a field can never shadow a binding key: a provider string named "tenant"
 * cannot rewrite the context. Keys are sorted at every level, so the same record always encodes the same.
 */
export const FORMAT_V1 = 0x01;
export const HEADER_BYTES = 3;
export const PAD_BLOCK = 64;
export const MAX_TSK_VERSION = 0xffff;

export type FieldValue = string | number | boolean | null;
export type Fields = Readonly<Record<string, FieldValue>>;

export interface RecordContext {
  readonly tenant: string;
  readonly table: string;
  readonly id: string;
}

export interface Header {
  readonly format: number;
  readonly tskVersion: number;
}

/** Errors carry a code only, never a field value or ciphertext (T-LOG-1). */
export type FormatErrorCode = "bad_context" | "bad_field" | "bad_version" | "bad_challenge";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  constructor(code: FormatErrorCode) {
    super(code);
    this.code = code;
    this.name = "FormatError";
  }
}

// Lowercase only: Postgres returns uuids lowercase, and the binding check is an exact string compare.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

export function isUuid(s: unknown): s is string {
  return typeof s === "string" && UUID.test(s);
}

export function isValidContext(ctx: RecordContext): boolean {
  return (
    typeof ctx === "object" && ctx !== null &&
    isUuid(ctx.tenant) &&
    isUuid(ctx.id) &&
    typeof ctx.table === "string" && TABLE.test(ctx.table)
  );
}

export function isValidTskVersion(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_TSK_VERSION;
}

/** Flat records of JSON scalars. A non-finite number would serialise as null and change the value, so it is refused. */
export function isValidFields(fields: unknown): fields is Fields {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return false;
  if (Object.getPrototypeOf(fields) !== Object.prototype && Object.getPrototypeOf(fields) !== null) return false;
  return Object.values(fields).every(
    (v) => v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)),
  );
}

function sortKeys(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort()) {
    const v = value[k];
    // defineProperty, not assignment: a field named "__proto__" stays an ordinary own key.
    Object.defineProperty(out, k, {
      value: v !== null && typeof v === "object" ? sortKeys(v as Record<string, unknown>) : v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** The exact plaintext that gets padded and sealed. Validates first; throws FormatError. */
export function canonicalJson(ctx: RecordContext, fields: Fields): string {
  if (!isValidContext(ctx)) throw new FormatError("bad_context");
  if (!isValidFields(fields)) throw new FormatError("bad_field");
  return JSON.stringify(sortKeys({ f: fields, id: ctx.id, table: ctx.table, tenant: ctx.tenant, v: 1 }));
}

export function encodeHeader(tskVersion: number): Uint8Array {
  if (!isValidTskVersion(tskVersion)) throw new FormatError("bad_version");
  return Uint8Array.of(FORMAT_V1, tskVersion >>> 8, tskVersion & 0xff);
}

/** The 16 bytes of a lowercase uuid, as bound into a PoP challenge and a safety code. Throws FormatError. */
export function uuidBytes(uuid: string): Uint8Array {
  if (!isUuid(uuid)) throw new FormatError("bad_context");
  const hex = uuid.replaceAll("-", "");
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
}

/**
 * Proof-of-possession challenge (key-model §2.3, PRI-669), 63 bytes:
 *
 *   "PANE-POP-v1" ‖ 0x00 ‖ tenant uuid (16) ‖ purpose (1) ‖ tsk_version (u16 BE) ‖ nonce (32)
 *
 * The server builds it and seals it to the current TSK; the client opens it and returns the nonce only
 * if every field matches. A sealed record is padded JSON in 64-byte blocks, so it can never be 63 bytes
 * starting with this prefix: that is what keeps the answer from being a decryption oracle (T-SEAL-6).
 */
export const POP_PREFIX: Uint8Array = Uint8Array.of(...[..."PANE-POP-v1"].map((c) => c.charCodeAt(0)), 0x00);
export const POP_NONCE_BYTES = 32;
export const POP_CHALLENGE_BYTES = POP_PREFIX.length + 16 + 1 + 2 + POP_NONCE_BYTES;
export const POP_PURPOSES = Object.freeze({ grant: 1, rotate: 2, revoke: 3, recovery: 4 } as const);
export type PopPurpose = keyof typeof POP_PURPOSES;

export function isPopPurpose(p: unknown): p is PopPurpose {
  return typeof p === "string" && Object.hasOwn(POP_PURPOSES, p);
}

/** The challenge plaintext. Throws FormatError (`bad_context`, `bad_version`, `bad_challenge`). */
export function encodeChallenge(tenant: string, purpose: PopPurpose, tskVersion: number, nonce: Uint8Array): Uint8Array {
  const tenantBytes = uuidBytes(tenant);
  if (!isValidTskVersion(tskVersion)) throw new FormatError("bad_version");
  if (!isPopPurpose(purpose) || !(nonce instanceof Uint8Array) || nonce.length !== POP_NONCE_BYTES) throw new FormatError("bad_challenge");
  const out = new Uint8Array(POP_CHALLENGE_BYTES);
  out.set(POP_PREFIX, 0);
  out.set(tenantBytes, POP_PREFIX.length);
  out[POP_PREFIX.length + 16] = POP_PURPOSES[purpose];
  out[POP_PREFIX.length + 17] = tskVersion >>> 8;
  out[POP_PREFIX.length + 18] = tskVersion & 0xff;
  out.set(nonce, POP_CHALLENGE_BYTES - POP_NONCE_BYTES);
  return out;
}

/**
 * Reads the plaintext header only; it opens nothing. Returns null for anything that is not format v1,
 * so callers fail closed on an unknown format (v2 is reserved for HPKE or a post-quantum hybrid).
 * The server may use this to find rows sealed under an old TSK version.
 */
export function readHeader(sealed: Uint8Array): Header | null {
  if (sealed.length <= HEADER_BYTES || sealed[0] !== FORMAT_V1) return null;
  const tskVersion = (sealed[1]! << 8) | sealed[2]!;
  return isValidTskVersion(tskVersion) ? { format: FORMAT_V1, tskVersion } : null;
}
