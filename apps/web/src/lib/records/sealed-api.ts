// GET /v1/sealed (PRI-788): the session-cookie ciphertext read. Same origin, cookie only, no Authorization header.
// The server returns each sealed record as stored; everything else here happens in the browser.
import { parseFrame, parseTombstoneFrame, type FrameRow, type Tombstone } from "@pane/excel-addin";

export type SealedTable = "accounts" | "balances" | "transactions" | "categories" | "overrides";

/** `tbl` codes in the tombstone frame (apps/api/src/export/sealed.ts). */
export const TBL_CATEGORIES = 4;
export const TBL_OVERRIDES = 7;

export class SealedApiError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`sealed_read_${status}`);
    this.name = "SealedApiError";
    this.status = status;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const PAGE = 1000;
/** A runaway server cannot keep the tab reading forever: 200 pages is 200,000 rows per table. */
const MAX_PAGES = 200;

export type SleepFn = (ms: number) => Promise<void>;
const realSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));

/** The tenant's concurrent-read limit spans tabs and devices, so a 429 is transient: 3 attempts in all. */
const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 250;
/** A server that asks for longer than this gets the error instead of a stalled tab. */
const MAX_DELAY_MS = 5000;

function retryDelay(res: Response, attempt: number): number {
  const header = res.headers.get("Retry-After");
  const secs = header !== null && /^\d+$/.test(header.trim()) ? Number(header.trim()) : NaN;
  const ms = Number.isFinite(secs) ? secs * 1000 : BASE_DELAY_MS * 2 ** attempt;
  return Math.min(ms, MAX_DELAY_MS);
}

/** One page: retries a 429 (and nothing else) with bounded backoff, honoring Retry-After. Returns the final response, ok or not. */
async function getPage(fetchFn: FetchLike, url: string, sleep: SleepFn): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, { method: "GET", credentials: "same-origin", cache: "no-store" });
    } catch {
      throw new SealedApiError(0);
    }
    if (res.status !== 429 || attempt + 1 >= MAX_ATTEMPTS) return res;
    await sleep(retryDelay(res, attempt));
  }
}

/** Every row of `table` with seq greater than `after`, in ascending seq. */
export async function readSealed(fetchFn: FetchLike, table: SealedTable, after = "0", sleep: SleepFn = realSleep): Promise<FrameRow[]> {
  const out: FrameRow[] = [];
  let cursor = after;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await getPage(fetchFn, `/v1/sealed?table=${table}&after=${cursor}&limit=${PAGE}`, sleep);
    if (!res.ok) throw new SealedApiError(res.status);
    const frame = parseFrame(new Uint8Array(await res.arrayBuffer()));
    out.push(...frame.rows);
    if (!frame.hasMore) return out;
    const last = frame.rows.at(-1);
    // has_more with an empty page, or a cursor that does not advance, would loop forever.
    if (!last || BigInt(last.seq) <= BigInt(cursor)) throw new SealedApiError(502);
    cursor = last.seq;
  }
  throw new SealedApiError(502);
}

/** Every tombstone (all tables) with seq greater than `after`, in ascending seq: ids and the seq at which a row went, never content. */
export async function readTombstones(fetchFn: FetchLike, after = "0", sleep: SleepFn = realSleep): Promise<Tombstone[]> {
  const out: Tombstone[] = [];
  let cursor = after;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await getPage(fetchFn, `/v1/sealed?table=tombstones&after=${cursor}&limit=${PAGE}`, sleep);
    if (!res.ok) throw new SealedApiError(res.status);
    const frame = parseTombstoneFrame(new Uint8Array(await res.arrayBuffer()));
    out.push(...frame.rows);
    if (!frame.hasMore) return out;
    const last = frame.rows.at(-1);
    if (!last || BigInt(last.seq) <= BigInt(cursor)) throw new SealedApiError(502);
    cursor = last.seq;
  }
  throw new SealedApiError(502);
}
