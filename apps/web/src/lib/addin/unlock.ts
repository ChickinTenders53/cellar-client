"use client";
// Unlocking the add-in's device (user-key-design §2.3, part F). The pane is a device of its own: it makes a key,
// asks to be enrolled through the spreadsheet token, shows a safety code for the user to compare on an unlocked
// device, then opens the grant that device sealed. Nothing here can approve, and the server never sees a private key.
// The tenant a device belongs to comes from the grant its owner sealed; the server's claim must agree.
import { generateKeyPair, openGrant, openRecord, safetyCode, sodiumReady, type KeyPair, type Unlocked } from "@pane/unseal";
import { ApiError, type FrameRow, type OpenedRecord, type SealedTable, type createSealedClient } from "@pane/excel-addin";
import type { AddinDeviceStore } from "./device.ts";

type SealedClient = ReturnType<typeof createSealedClient>;

export type AddinKeyStatus =
  /** The owner has not set up keys in the Pane web app yet. Nothing is sealed, so there is nothing to open. */
  | { kind: "no_key" }
  | { kind: "pending"; deviceId: string; safetyCode: string[] }
  /** Only with `enrol: false`: this Excel holds no key for the tenant, and enrolling one needs a click. */
  | { kind: "needs_enrol" }
  | { kind: "unlocked"; unlocked: Unlocked };

export class AddinKeyError extends Error {
  readonly code: "tenant_mismatch" | "device_lost";
  constructor(code: AddinKeyError["code"]) {
    super(code);
    this.name = "AddinKeyError";
    this.code = code;
  }
}

const asPair = (k: { publicKey: Uint8Array; privateKey: Uint8Array }): KeyPair => ({ version: 0, publicKey: k.publicKey, privateKey: k.privateKey });

export const DEVICE_LABEL = "Excel add-in";

/**
 * Work out where this pane stands and unlock it if it can be. Enrols a fresh device key when the token has none,
 * unless `enrol` is false: the automatic path (fill on open, PRI-1722) never creates a device request nobody asked
 * for, so it returns `needs_enrol` and the user decides, with a click.
 */
export async function unlockAddin(client: SealedClient, store: AddinDeviceStore, token: string, opts: { enrol?: boolean } = {}): Promise<AddinKeyStatus> {
  await sodiumReady;
  const state = await client.keyState(token);
  if (state.tsk === null) return { kind: "no_key" };

  let local = await store.load(state.tenantId);
  const dev = state.device;
  const live = dev !== null && (dev.status === "pending" || dev.status === "active");
  // A stored key belongs to the device the server lists for THIS token. Another token, or a dead device, means a new key.
  if (local && (!live || local.deviceId !== dev.id)) {
    await store.forget(state.tenantId);
    local = null;
  }
  if (!local) {
    if (live) throw new AddinKeyError("device_lost"); // this token already has a device whose key this pane no longer holds
    if (opts.enrol === false) return { kind: "needs_enrol" };
    const device = generateKeyPair();
    await store.save(state.tenantId, device);
    let deviceId: string;
    try {
      ({ deviceId } = await client.enrol(token, device.publicKey, DEVICE_LABEL));
      await store.setDeviceId(state.tenantId, deviceId);
    } catch (e) {
      await store.forget(state.tenantId);
      throw e;
    }
    return { kind: "pending", deviceId, safetyCode: safetyCode(state.tenantId, device.publicKey) };
  }

  if (dev!.status === "pending") return { kind: "pending", deviceId: dev!.id, safetyCode: safetyCode(state.tenantId, local.keys.publicKey) };
  const grant = await client.readGrant(token, dev!.id);
  if (grant === null) return { kind: "pending", deviceId: dev!.id, safetyCode: safetyCode(state.tenantId, local.keys.publicKey) };
  const unlocked = openGrant(grant.grant, asPair(local.keys));
  if (unlocked.tenant !== state.tenantId) throw new AddinKeyError("tenant_mismatch");
  return { kind: "unlocked", unlocked };
}

export type ApprovalOutcome =
  /** The device is active: the caller unlocks it with `unlockAddin`, which still opens and checks the grant. */
  | "approved"
  /** Rejected, expired or revoked. Nothing is enrolled again until the user asks. */
  | "gone"
  /** Aborted, or no decision within `maxChecks`. */
  | "stopped";

/**
 * Every 3 s for the first 2 minutes (when the user is most likely approving), then every 10 s, for about 20 minutes
 * (a pending device expires after 15): 148 reads for one request. Requests run one after another, and enrolment is
 * limited to 10 an hour, so an hour of waiting on one token is at most 20 fast minutes (400) plus 40 slow (240):
 * 640 reads, inside the token's 60 a minute and 1000 an hour (§20.6) with room left for refreshes.
 */
export const APPROVAL_FAST_MS = 3000;
export const APPROVAL_SLOW_MS = 10_000;
const APPROVAL_FAST_CHECKS = 40;
const APPROVAL_MAX_CHECKS = 148;
/** Worth another look on the next tick; anything else (a dead token, a version too old) ends the wait. */
const TRANSIENT: ReadonlySet<string> = new Set(["network", "unavailable", "rate_limited"]);

const delay = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * Wait for the user to decide on this token's pending device, so the pane carries on by itself once it is approved.
 * It reads R11 only: this token's device id and status. Polling cannot approve, and opens nothing: the grant is
 * still read and opened by `unlockAddin`, after the user compared the safety code on an unlocked device.
 */
export async function awaitApproval(
  client: Pick<SealedClient, "keyState">,
  token: string,
  deviceId: string,
  opts: { signal: AbortSignal; maxChecks?: number; sleep?: (ms: number, signal: AbortSignal) => Promise<void> },
): Promise<ApprovalOutcome> {
  const { signal, maxChecks = APPROVAL_MAX_CHECKS, sleep = delay } = opts;
  for (let i = 0; i < maxChecks; i++) {
    await sleep(i < APPROVAL_FAST_CHECKS ? APPROVAL_FAST_MS : APPROVAL_SLOW_MS, signal);
    if (signal.aborted) return "stopped";
    let dev;
    try {
      dev = (await client.keyState(token)).device;
    } catch (e) {
      if (e instanceof ApiError && TRANSIENT.has(e.failure)) continue;
      throw e;
    }
    if (signal.aborted) return "stopped";
    // A different device on this token means this pane's request is no longer the live one.
    if (dev === null || dev.id !== deviceId) return "gone";
    if (dev.status === "active") return "approved";
    if (dev.status !== "pending") return "gone";
  }
  return "stopped";
}

/** Sign-out and re-pairing retire the token's device server-side; this drops the local key for the tenant. */
export async function forgetAddinDevice(store: AddinDeviceStore, tenantId: string): Promise<void> {
  await store.forget(tenantId);
}

/** The table name each record is bound to inside its ciphertext (balances are stored in account_balances). */
const BINDING: Record<SealedTable, string> = { accounts: "accounts", balances: "account_balances", transactions: "transactions", holdings: "holdings", tax_lots: "tax_lots", categories: "categories", overrides: "transaction_overrides" };

/**
 * Open every fetched row, bound to the tenant, table and row id it was fetched under. A record that fails to open
 * is counted and skipped; it never shows partial data.
 */
export function openRows(unlocked: Unlocked, table: SealedTable, rows: readonly FrameRow[]): { records: OpenedRecord[]; failed: number } {
  const records: OpenedRecord[] = [];
  let failed = 0;
  for (const row of rows) {
    try {
      records.push({ id: row.id, seq: row.seq, fields: openRecord(unlocked.keyring, row.sealed, { tenant: unlocked.tenant, table: BINDING[table], id: row.id }), meta: row.meta });
    } catch {
      failed++;
    }
  }
  return { records, failed };
}

/** Fetch and open one table. `failed` counts records that did not open. */
export async function readOpened(client: SealedClient, token: string, unlocked: Unlocked, table: SealedTable): Promise<{ records: OpenedRecord[]; failed: number }> {
  return openRows(unlocked, table, await client.readSealed(token, table));
}
