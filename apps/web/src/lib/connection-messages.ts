import { isConnectionStale } from "@pane/shared-types";

/**
 * Copy for the connection list and the destructive actions. Wording is bound
 * by SECURITY.md §12.1: disconnect ends *Pane's* access ("Pane can no longer
 * reach this account"); it does not end the user's consent at their bank, so
 * the UI never says the bank permission is removed. Account deletion is
 * "queued" until the job finishes; the API's only "finished" signal is the
 * session going away (§12), so nothing here says it is done.
 */
export const REFRESH_LIMIT_NOTE = "You can refresh each connection once every 15 minutes. Cellar also syncs on its own.";

const STATUS_LABELS: Record<string, string> = {
  active: "Connected",
  consent_expired: "Needs reconnecting",
  revoked: "Access ended",
  error: "Sync problem",
  pending: "Setting up",
};

export function connectionStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

export type ActionFailure = "invalid_password" | "rate_limited" | "unavailable" | "busy" | "gone" | "signed_out" | "network";

const FAILURE: Record<ActionFailure, string> = {
  invalid_password: "That password isn't right. Check it and try again.",
  rate_limited: "Too many attempts. Wait a few minutes, then try again.",
  unavailable: "That didn't go through, and nothing was changed. Please try again in a moment.",
  busy: "This connection is busy syncing. Wait a minute and try again.",
  gone: "This connection or account is no longer available. Refresh the page.",
  signed_out: "Your session has ended. Sign in again.",
  network: "We couldn't reach Cellar. Check your connection and try again.",
};

export function actionFailureMessage(kind: ActionFailure): string {
  return FAILURE[kind];
}

/** Maps a state-changing response (disconnect / delete) to a failure kind. */
export function actionFailureFrom(status: number, error: string | undefined): ActionFailure {
  if (status === 401) return error === "invalid_password" ? "invalid_password" : "signed_out";
  if (status === 429) return "rate_limited";
  if (status === 404 || status === 409) return error === "connection_busy" ? "busy" : "gone";
  return "unavailable";
}

export type RefreshOutcome = { kind: "queued" } | { kind: "rate_limited"; retryAfterSeconds: number | null } | { kind: "failed" };

export function refreshOutcomeMessage(o: RefreshOutcome): string {
  if (o.kind === "queued") return "Refresh queued. The last sync time updates when it finishes.";
  if (o.kind === "rate_limited") {
    const mins = o.retryAfterSeconds ? Math.max(1, Math.ceil(o.retryAfterSeconds / 60)) : null;
    return mins ? `Refreshed recently. Try again in about ${mins} minute${mins === 1 ? "" : "s"}.` : "Refreshed recently. Try again in a few minutes.";
  }
  return "We couldn't start a refresh. Please try again in a moment.";
}

export const DISCONNECT_POINTS = [
  "Cellar can no longer reach this account.",
  "This connection's accounts and transactions are deleted from Cellar.",
  "Your permission at your bank stays in place until it expires or you remove Cellar there.",
];
export const DISCONNECT_EXPLAINER = `Disconnecting ends Cellar's access. ${DISCONNECT_POINTS.join(" ")}`;

export const DELETE_POINTS = [
  "Every bank is disconnected.",
  "Your accounts, transactions and encryption key are erased.",
  "This can't be undone.",
  "Copies in backups expire within 35 days.",
];
export const DELETE_EXPLAINER = `Deleting your account: ${DELETE_POINTS.join(" ")}`;

export const DELETE_QUEUED = "Your deletion request is queued. It isn't finished yet. You'll be signed out once your account has been removed.";

/**
 * Whether the /connections page flags a connection, via the shared `isConnectionStale` the pane's count uses (PRI-1596).
 * `GET /v1/connections` does not return `created_at` yet, and the predicate measures a never-synced link from it. Until
 * it does, a never-synced active connection is not flagged here (the pane's count can flag one stuck for 72h). Every
 * other case (status, consent, last sync) is the shared predicate unchanged.
 */
export function connectionIsStale(c: { status: string; last_synced_at: string | null; consent_expires_at: string | null; created_at?: string }, now: Date): boolean {
  if (c.last_synced_at === null && c.created_at === undefined && c.status === "active" && !(c.consent_expires_at !== null && Date.parse(c.consent_expires_at) <= now.getTime())) return false;
  return isConnectionStale({ status: c.status, lastSyncedAt: c.last_synced_at, consentExpiresAt: c.consent_expires_at, createdAt: c.created_at ?? now }, now);
}
