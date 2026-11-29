// The slice of libsodium-wrappers this package uses: sealing only. No @types package: the surface is
// small and pinned, and declaring only these members means an open function does not typecheck here.
declare module "libsodium-wrappers" {
  const sodium: {
    ready: Promise<void>;
    crypto_box_seal(message: Uint8Array, publicKey: Uint8Array): Uint8Array;
    crypto_box_PUBLICKEYBYTES: number;
    pad(buf: Uint8Array, blockSize: number): Uint8Array;
    from_string(s: string): Uint8Array;
    memzero(b: Uint8Array): void;
  };
  export default sodium;
}
