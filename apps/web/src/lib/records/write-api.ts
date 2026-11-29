"use client";
// The browser side of the categorization writes (PRI-811 design memo, sections 3 and 4): seal one record with
// the same sealRecord the worker uses, bound to the tenant, table and id, and POST it. The server stores
// ciphertext and checks its shape; it never sees a name, a pattern, a priority or a category id.
//
// A refusal is a code, never a message, so nothing a response carries can reach the screen or a log. Nothing
// here retries: a stale or mismatched write is shown to the user, who decides (a sealed box is never sent twice).
import { sealRecord, sodiumReady } from "@pane/seal";
import type { Fields } from "@pane/seal";
import type { Unlocked } from "@pane/unseal";
import { toBase64 } from "../keys/encoding.ts";
import type { FetchLike } from "./sealed-api.ts";

export type WriteErrorKind = "stale" | "version_mismatch" | "not_found" | "limit" | "rate_limited" | "signed_out" | "network" | "invalid" | "too_many_changes" | "unknown";

export class WriteError extends Error {
  readonly kind: WriteErrorKind;
  /** The row the server named in a `stale` answer. */
  readonly id: string | null;
  constructor(kind: WriteErrorKind, id: string | null = null) {
    super(`write_${kind}`);
    this.name = "WriteError";
    this.kind = kind;
    this.id = id;
  }
}

/** Who and what to seal to: the tenant and keys from this device's grant, and the server's current TSK version. */
export interface SealTarget {
  unlocked: Unlocked;
  /** `state.tsk.version` from GET /v1/keys/state: a row sealed to any other version is refused (and would be purged). */
  tskVersion: number;
}

export type ContentTable = "categories" | "transaction_overrides";

/** One sealed row as the routes take it, base64 standard. */
export async function sealRow(target: SealTarget, table: ContentTable, id: string, fields: Fields): Promise<string> {
  await sodiumReady;
  const key = target.unlocked.keyring.get(target.tskVersion);
  // This device does not hold the version the server calls current: its key state is old. Never seal to an older one.
  if (!key) throw new WriteError("version_mismatch");
  return toBase64(sealRecord({ version: key.version, publicKey: key.publicKey }, { tenant: target.unlocked.tenant, table, id }, fields));
}

interface Refusal {
  error?: unknown;
  id?: unknown;
  transactionId?: unknown;
}

/** POSTs a JSON body to a write route; returns the parsed answer or throws a WriteError. Same origin, cookie only. */
export async function postWrite<T>(fetchFn: FetchLike, path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(path, { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new WriteError("network");
  }
  if (res.ok) return (await res.json()) as T;
  let r: Refusal = {};
  try {
    r = (await res.json()) as Refusal;
  } catch {
    // no body
  }
  const named = typeof r.id === "string" ? r.id : typeof r.transactionId === "string" ? r.transactionId : null;
  if (res.status === 401) throw new WriteError("signed_out");
  if (res.status === 404) throw new WriteError("not_found");
  if (res.status === 429) throw new WriteError("rate_limited");
  if (res.status === 409) {
    if (r.error === "stale") throw new WriteError("stale", named);
    if (r.error === "version_mismatch" || r.error === "no_sealing_key") throw new WriteError("version_mismatch");
    if (r.error === "limit") throw new WriteError("limit");
  }
  throw new WriteError("unknown");
}
