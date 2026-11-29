// The ciphertext fetch layer (user-key-design §5.2, part F): the spreadsheet-token routes under /export/v1.
// Same origin, bearer token, no cookies (T-CLIENT-5). The server returns each record as stored and this
// package never opens one: opening needs the device key, which lives in the web origin's task pane code.
// Errors carry a failure code and nothing from the response body.

import { ApiError, failureFor } from "./api.ts";
import { parseFrame, parseTombstoneFrame, FrameError, type FrameRow, type Tombstone } from "./frame.ts";

export type SealedTable = "accounts" | "balances" | "transactions" | "holdings" | "tax_lots" | "categories" | "overrides";

const PAGE = 1000;
/** A runaway server cannot keep the pane reading forever: 200 pages is 200,000 rows per table. */
const MAX_PAGES = 200;
const b64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export interface KeyState {
  tenantId: string;
  /** Null until the first device has set up keys in the Pane web app. */
  tsk: { version: number; pub: string } | null;
  /** This token's own device, if it has enrolled one. */
  device: { id: string; status: "pending" | "active" | "rejected" | "expired" | "revoked" } | null;
}

export function createSealedClient(origin: string, version: string, fetchImpl: typeof fetch = fetch) {
  const headers = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}`, "x-pane-client": `excel/${version}` });

  async function call(path: string, token: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await fetchImpl(origin + path, { method: "GET", ...init, headers: { ...headers(token), ...init.headers }, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
    } catch {
      throw new ApiError("network");
    }
  }

  return {
    async keyState(token: string): Promise<KeyState> {
      const res = await call("/export/v1/keys/state", token);
      if (!res.ok) throw new ApiError(failureFor(res.status));
      const j = (await res.json()) as Partial<KeyState>;
      if (typeof j.tenantId !== "string") throw new ApiError("unavailable");
      return { tenantId: j.tenantId, tsk: j.tsk ?? null, device: j.device ?? null };
    },

    /** R5: this token's own pending device. 409 means it already has one. */
    async enrol(token: string, devicePub: Uint8Array, label: string): Promise<{ deviceId: string }> {
      const res = await call("/export/v1/keys/devices", token, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ devicePub: b64(devicePub), client: "excel", label }) });
      if (res.status === 409) throw new ApiError("device_exists");
      if (!res.ok) throw new ApiError(failureFor(res.status));
      const j = (await res.json()) as { deviceId?: unknown };
      if (typeof j.deviceId !== "string") throw new ApiError("unavailable");
      return { deviceId: j.deviceId };
    },

    /** R10: `null` while the device is pending approval. A terminal state (rejected, expired, revoked) is `key_gone`. */
    async readGrant(token: string, deviceId: string): Promise<{ version: number; grant: Uint8Array } | null> {
      const res = await call(`/export/v1/keys/devices/grant?deviceId=${encodeURIComponent(deviceId)}`, token);
      if (res.status === 404) return null;
      if (res.status === 410) throw new ApiError("key_gone");
      if (!res.ok) throw new ApiError(failureFor(res.status));
      const j = (await res.json()) as { version?: unknown; grant?: unknown };
      if (typeof j.version !== "number" || typeof j.grant !== "string") throw new ApiError("unavailable");
      return { version: j.version, grant: unb64(j.grant) };
    },

    /** Every record of `table` with seq greater than `after`, in ascending seq. */
    async readSealed(token: string, table: SealedTable, after = "0"): Promise<FrameRow[]> {
      return readPages(token, table, after, (b) => parseFrame(b));
    },

    /** The deletion signal: every tombstone with seq greater than `after`, for all tables, in ascending seq. */
    async readTombstones(token: string, after = "0"): Promise<Tombstone[]> {
      return readPages(token, "tombstones", after, (b) => parseTombstoneFrame(b));
    },
  };

  async function readPages<T extends { seq: string }>(token: string, table: string, after: string, parse: (b: Uint8Array) => { hasMore: boolean; rows: T[] }): Promise<T[]> {
    let out: T[] = [];
    let cursor = after;
    let restarted = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await call(`/export/v1/sealed?table=${table}&after=${cursor}&limit=${PAGE}`, token);
      if (res.status === 409 && table === "tombstones") {
        // PRI-937: the cursor is below the compaction floor. Restart once from the floor; anything else fails closed.
        if (restarted) throw new ApiError("bad_response");
        const floor = await readFloor(res, cursor);
        restarted = true;
        out = [];
        cursor = floor;
        page = -1;
        continue;
      }
      if (!res.ok) throw new ApiError(failureFor(res.status));
      let frame;
      try {
        frame = parse(new Uint8Array(await res.arrayBuffer()));
      } catch (e) {
        throw new ApiError(e instanceof FrameError ? "bad_response" : "network");
      }
      out.push(...frame.rows);
      if (!frame.hasMore) return out;
      const last = frame.rows.at(-1);
      // has_more with an empty page, or a cursor that does not advance, would loop forever.
      if (!last || BigInt(last.seq) <= BigInt(cursor)) throw new ApiError("bad_response");
      cursor = last.seq;
    }
    throw new ApiError("range_too_large");
  }

  /** The `floor` of a `resync_required` body: 1 to 19 digits, at most 2^63-1, strictly above the refused cursor. */
  async function readFloor(res: Response, refused: string): Promise<string> {
    let j: unknown;
    try {
      j = await res.json();
    } catch {
      throw new ApiError("bad_response");
    }
    const b = j as { error?: unknown; floor?: unknown } | null;
    if (!b || typeof b !== "object" || b.error !== "resync_required" || typeof b.floor !== "string" || !/^[0-9]{1,19}$/.test(b.floor)) throw new ApiError("bad_response");
    const floor = BigInt(b.floor);
    if (floor > 0x7fffffffffffffffn || floor <= BigInt(refused)) throw new ApiError("bad_response");
    return floor.toString();
  }
}
