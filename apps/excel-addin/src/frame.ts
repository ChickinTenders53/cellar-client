// The sealed-read frame (apps/api/src/export/sealed.ts, version 2), parsed strictly. Pure. The one copy: apps/web imports it from @pane/excel-addin.
//   u8 version (2) | u8 has_more (0|1) | u32 count, then per record:
//   u64 seq | 16-byte row uuid | u32 length | sealed bytes | u32 meta_length | meta_length bytes of UTF-8 JSON object
// Anything that does not parse exactly (short, trailing bytes, another version, a flag other than 0/1, meta that is
// not a flat JSON object of strings, numbers and nulls) is refused whole: a page is never half-used.

export type MetaValue = string | number | null;

export interface FrameRow {
  /** Decimal string: seq is a bigint on the server and must not be rounded by a JS number. */
  seq: string;
  id: string;
  sealed: Uint8Array;
  /** The plaintext structure columns the server returns beside the sealed bytes (never sealed data). */
  meta: Readonly<Record<string, MetaValue>>;
}

export interface Frame {
  hasMore: boolean;
  rows: FrameRow[];
}

export class FrameError extends Error {
  constructor() {
    super("bad_frame");
    this.name = "FrameError";
  }
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const uuid = (b: Uint8Array): string => {
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

function parseMeta(b: Uint8Array): FrameRow["meta"] {
  let v: unknown;
  try {
    v = JSON.parse(utf8.decode(b));
  } catch {
    throw new FrameError();
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new FrameError();
  for (const x of Object.values(v)) if (x !== null && typeof x !== "string" && typeof x !== "number") throw new FrameError();
  return v as FrameRow["meta"];
}

export function parseFrame(bytes: Uint8Array): Frame {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 6 || view.getUint8(0) !== 2) throw new FrameError();
  const flag = view.getUint8(1);
  if (flag !== 0 && flag !== 1) throw new FrameError();
  const count = view.getUint32(2);
  const rows: FrameRow[] = [];
  let o = 6;
  for (let i = 0; i < count; i++) {
    if (o + 28 > bytes.length) throw new FrameError();
    const seq = view.getBigUint64(o).toString();
    const id = uuid(bytes.subarray(o + 8, o + 24));
    const len = view.getUint32(o + 24);
    const m = o + 28 + len; // start of meta_length
    if (m + 4 > bytes.length) throw new FrameError();
    const metaLen = view.getUint32(m);
    if (m + 4 + metaLen > bytes.length) throw new FrameError();
    rows.push({ seq, id, sealed: bytes.slice(o + 28, m), meta: parseMeta(bytes.subarray(m + 4, m + 4 + metaLen)) });
    o = m + 4 + metaLen;
  }
  if (o !== bytes.length) throw new FrameError();
  return { hasMore: flag === 1, rows };
}

export interface Tombstone {
  seq: string;
  id: string;
  /** apps/api/src/export/sealed.ts: 1 accounts, 2 balances, 3 transactions, 4 categories, 5 holdings, 6 tax_lots. */
  tbl: number;
}

/** The deletion signal (`table=tombstones`, frame version 3): u8 3 | u8 has_more | u32 count, then u64 seq | 16-byte uuid | u8 tbl. */
export function parseTombstoneFrame(bytes: Uint8Array): { hasMore: boolean; rows: Tombstone[] } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 6 || view.getUint8(0) !== 3) throw new FrameError();
  const flag = view.getUint8(1);
  if (flag !== 0 && flag !== 1) throw new FrameError();
  const count = view.getUint32(2);
  if (bytes.length !== 6 + count * 25) throw new FrameError();
  const rows: Tombstone[] = [];
  for (let i = 0, o = 6; i < count; i++, o += 25) {
    rows.push({ seq: view.getBigUint64(o).toString(), id: uuid(bytes.subarray(o + 8, o + 24)), tbl: view.getUint8(o + 24) });
  }
  return { hasMore: flag === 1, rows };
}
