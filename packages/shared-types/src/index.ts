/**
 * Core domain types for Pane personal finance aggregator.
 * Zero runtime dependencies, pure TypeScript interfaces and types.
 */

export type TenantStatus = "active" | "suspended" | "deleting";

export interface Tenant {
  id: string;
  kekId: string;
  dekWrapped: string;
  dekVersion: number;
  dekOpCount: number;
  status: TenantStatus;
  createdAt: string;
  updatedAt: string;
}

export interface TenantDekVersion {
  id: string;
  tenantId: string;
  version: number;
  dekWrapped: string;
  kekId: string;
  createdAt: string;
  retiredAt: string | null;
}

export type ConnectionStatus = "active" | "disconnected" | "error" | "pending";

export interface Connection {
  id: string;
  tenantId: string;
  provider: "akoya";
  status: ConnectionStatus;
  lastErrorCode: string | null;
  lastSyncAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AccountStatus = "active" | "closed" | "error";

export interface Account {
  id: string;
  tenantId: string;
  connectionId: string;
  providerAccountIdEnc: string;
  providerAccountIdHmac: string;
  status: AccountStatus;
  balanceAsOf: string;
  createdAt: string;
  updatedAt: string;
}

export type TransactionStatus = "posted" | "pending";

export interface Transaction {
  id: string;
  tenantId: string;
  accountId: string;
  provider: "akoya";
  amountEnc: string;
  payeeEnc: string;
  dateEnc: string;
  categoryEnc: string | null;
  status: TransactionStatus;
  createdAt: string;
}

export type SyncJobStatus = "queued" | "running" | "completed" | "failed";

export interface SyncJob {
  id: string;
  tenantId: string;
  connectionId: string;
  status: SyncJobStatus;
  startedAt: string | null;
  finishedAt: string | null;
  errorCode: string | null;
  createdAt: string;
}

export interface AuditLog {
  id: string;
  tenantId: string;
  action: "DEK_WRAP" | "DEK_UNWRAP" | "DEK_ROTATE" | "FIELD_ENCRYPT" | "FIELD_DECRYPT";
  actor: string;
  dekVersion: number;
  createdAt: string;
}

export interface WebhookEvent {
  id: string;
  provider: "akoya";
  eventType: string;
  status: "received" | "processed" | "failed";
  errorCode: string | null;
  receivedAt: string;
}

export interface DeletionReceipt {
  id: string;
  tenantId: string;
  deletedAt: string;
  tablesScrubbedCount: number;
  operatorNotes: string;
}

/**
 * The one definition of a "stale" connection (PRI-1595, PRI-1562 design row 1b).
 * `GET /export/v1/connections/summary` and the web `/connections` page both call
 * this (the page through `connectionIsStale` in `apps/web/src/lib/connection-messages.ts`), so
 * the pane's count and the page cannot disagree, with one gap: `GET /v1/connections` does not
 * return `created_at` yet, so the page cannot flag a never-synced connection stuck for 72h.
 *
 * A connection is stale when ANY of:
 *  - its status is not `active` (healthy);
 *  - its last successful sync is more than 72h before `now`;
 *  - its consent has expired (`consentExpiresAt <= now`).
 *
 * A connection that has never synced is measured from `createdAt` instead, so a
 * link still importing its first sync is not flagged but one stuck for 72h is.
 *
 * Pure: `now` is a parameter, nothing here reads the clock.
 */
export const STALE_SYNC_AFTER_MS = 72 * 60 * 60 * 1000;

export interface StaleConnectionInput {
  status: string;
  lastSyncedAt: Date | string | null;
  consentExpiresAt: Date | string | null;
  createdAt: Date | string;
}

function toMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

export function isConnectionStale(connection: StaleConnectionInput, now: Date | number): boolean {
  const nowMs = typeof now === "number" ? now : now.getTime();
  if (connection.status !== "active") return true;
  // An unparseable timestamp cannot prove freshness, so it counts as stale.
  if (connection.consentExpiresAt !== null) {
    const consentMs = toMs(connection.consentExpiresAt);
    if (Number.isNaN(consentMs) || consentMs <= nowMs) return true;
  }
  const reference = connection.lastSyncedAt ?? connection.createdAt;
  const referenceMs = toMs(reference);
  if (Number.isNaN(referenceMs)) return true;
  return nowMs - referenceMs > STALE_SYNC_AFTER_MS;
}

/**
 * The kinds of failure the Akoya integration reports (PRI-1753). Lives here so client code (the link-error
 * landing in apps/web) can name them without importing the closed `@pane/akoya` package, which re-exports it.
 */
export type AkoyaErrorKind =
  | "config"
  | "input"
  | "token"
  | "refresh"
  | "revoke"
  | "id_token"
  | "url"
  | "data"
  | "service_token"
  | "consent"
  | "subscription";
