/**
 * Test-only encoder for the sealed-read frames (PRI-1753). It exists so the public client tests (the unseal package,
 * the add-ins) need no server code to build a frame. It is a second, independent writer of the wire format that
 * `GET /export/v1/sealed` serves; the format is written in the header of `apps/api/src/export/sealed.ts`.
 *
 * Not exported from `@pane/seal`, not shipped (`files` is `dist`), and not imported by any runtime code. A
 * monorepo-only test (`apps/api/src/export/sealed-fixture-parity.test.ts`) pins this file byte for byte against the
 * server's encoder, so the two cannot drift. Synthetic data only.
 *
 * All integers are big-endian. Sealed frame (version 2): u8 version | u8 has_more | u32 count, then per record
 * u64 seq | 16-byte row uuid | u32 length | sealed bytes | u32 meta_length | UTF-8 JSON metadata.
 * Tombstone frame (version 3): the same 6-byte header, then per record u64 seq | 16-byte row uuid | u8 tbl.
 */
export interface FixtureSealedRow {
  id: string;
  seq: string | number | bigint;
  sealed: Uint8Array;
  meta: Readonly<Record<string, string | number | null>>;
}

export interface FixtureTombstoneRow {
  id: string;
  seq: string | number | bigint;
  tbl: number;
}

const uuidBytes = (id: string): Buffer => Buffer.from(id.replaceAll("-", ""), "hex");

export function encodeSealedFrame(rows: readonly FixtureSealedRow[], hasMore: boolean): Buffer {
  const parts: Buffer[] = [header(2, hasMore, rows.length)];
  for (const r of rows) {
    const meta = Buffer.from(JSON.stringify(r.meta), "utf8");
    const head = Buffer.alloc(8);
    head.writeBigUInt64BE(BigInt(r.seq));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(r.sealed.length);
    const metaLen = Buffer.alloc(4);
    metaLen.writeUInt32BE(meta.length);
    parts.push(head, uuidBytes(r.id), len, Buffer.from(r.sealed), metaLen, meta);
  }
  return Buffer.concat(parts);
}

export function encodeTombstoneFrame(rows: readonly FixtureTombstoneRow[], hasMore: boolean): Buffer {
  const parts: Buffer[] = [header(3, hasMore, rows.length)];
  for (const r of rows) {
    const head = Buffer.alloc(8);
    head.writeBigUInt64BE(BigInt(r.seq));
    parts.push(head, uuidBytes(r.id), Buffer.from([r.tbl]));
  }
  return Buffer.concat(parts);
}

function header(version: number, hasMore: boolean, count: number): Buffer {
  const h = Buffer.alloc(6);
  h.writeUInt8(version, 0);
  h.writeUInt8(hasMore ? 1 : 0, 1);
  h.writeUInt32BE(count, 2);
  return h;
}
