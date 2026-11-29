// The slice of libsodium-wrappers-sumo this package uses. No @types package: the surface is small and pinned.
// Sumo, not the standard build: crypto_pwhash (Argon2id) and crypto_hash_sha256 exist only there (key-model §3.2).
declare module "libsodium-wrappers-sumo" {
  interface KeyPair {
    publicKey: Uint8Array;
    privateKey: Uint8Array;
    keyType: string;
  }
  const sodium: {
    ready: Promise<void>;
    crypto_box_keypair(): KeyPair;
    crypto_box_seal(message: Uint8Array, publicKey: Uint8Array): Uint8Array;
    crypto_box_seal_open(ciphertext: Uint8Array, publicKey: Uint8Array, privateKey: Uint8Array): Uint8Array;
    crypto_scalarmult_base(privateKey: Uint8Array): Uint8Array;
    crypto_box_PUBLICKEYBYTES: number;
    crypto_box_SECRETKEYBYTES: number;
    crypto_generichash(hashLength: number, message: Uint8Array, key: Uint8Array | null): Uint8Array;
    crypto_hash_sha256(message: Uint8Array): Uint8Array;
    crypto_pwhash(keyLength: number, password: Uint8Array, salt: Uint8Array, opsLimit: number, memLimit: number, algorithm: number): Uint8Array;
    crypto_pwhash_ALG_ARGON2ID13: number;
    crypto_pwhash_OPSLIMIT_INTERACTIVE: number;
    crypto_pwhash_MEMLIMIT_INTERACTIVE: number;
    crypto_pwhash_SALTBYTES: number;
    crypto_secretbox_easy(message: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array;
    crypto_secretbox_open_easy(ciphertext: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array;
    crypto_secretbox_KEYBYTES: number;
    crypto_secretbox_NONCEBYTES: number;
    crypto_secretbox_MACBYTES: number;
    randombytes_buf(length: number): Uint8Array;
    unpad(buf: Uint8Array, blockSize: number): Uint8Array;
    from_string(s: string): Uint8Array;
    to_string(b: Uint8Array): string;
    to_base64(b: Uint8Array, variant: number): string;
    from_base64(s: string, variant: number): Uint8Array;
    base64_variants: { ORIGINAL: number };
    memcmp(a: Uint8Array, b: Uint8Array): boolean;
    memzero(b: Uint8Array): void;
  };
  export default sodium;
}
declare module "client-only";
