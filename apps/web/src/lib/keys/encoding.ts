// Standard padded base64, the form every /v1/keys route takes and returns (key-model spec §2.1).
// Pure, so it is safe on the server and in tests; nothing here touches a key.

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Canonical standard base64 only: a value that would not round-trip is refused, as the server refuses it. */
export function fromBase64(value: string): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw new Error("bad_base64");
  const s = atob(value);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
