/**
 * Copy and failure mapping for Settings > Spreadsheet connections (SECURITY.md §20.3-§20.4).
 * Wording stays inside what §20.9 says is true: a token is read-only and revocable, and data
 * pulled into a file is outside Pane's protection. The Board approves the public G3 wording (§3.3),
 * so nothing here goes beyond the facts in §20.
 */
export type PairClient = "powerquery" | "sheets" | "libreoffice";

export const CLIENT_LABELS: Record<string, string> = {
  excel: "Excel add-in",
  powerquery: "Power Query",
  sheets: "Google Sheets",
  libreoffice: "LibreOffice",
};

export function clientLabel(client: string): string {
  return CLIENT_LABELS[client] ?? client;
}

export const TOKEN_SCOPE_NOTE =
  "A token lets one spreadsheet read your accounts, balances and transactions, and nothing else. It cannot change anything, and it stops working after 90 days or when you revoke it.";

export const FILE_COPY_NOTE =
  "Data a spreadsheet pulls in is saved in that file. Cellar's encryption does not cover the file, and deleting your Cellar account does not delete it.";

export const POWER_QUERY_TOKEN_NOTE =
  "This is the only time Cellar shows this token. Copy it now and paste it into Excel when it asks for credentials. Cellar keeps only a hash, so a lost token cannot be shown again; revoke it and make a new one.";

export const PAIRING_CODE_NOTE = "Single use, and it expires in 10 minutes. Paste it into the add-on or extension, which then gets its own token.";

export const LIBREOFFICE_STORE_NOTE =
  "LibreOffice keeps the token in its password store. Without a LibreOffice master password that store is obfuscated, not encrypted, so set one.";

export type PairFailure = "client_disabled" | "token_limit" | "rate_limited" | "unavailable" | "signed_out" | "network";

const FAILURE: Record<PairFailure, string> = {
  client_disabled: "This kind of spreadsheet connection isn't turned on for this Cellar server.",
  token_limit: "You already have 10 active tokens. Revoke one below, then try again.",
  rate_limited: "Too many requests. Wait a few minutes, then try again.",
  unavailable: "That didn't go through, and no token was made. Please try again in a moment.",
  signed_out: "Your session has ended. Sign in again.",
  network: "We couldn't reach Cellar. Check your connection and try again.",
};

export function pairFailureMessage(kind: PairFailure): string {
  return FAILURE[kind];
}

/** Maps a failed pairing step (issue a code, or exchange it) to a failure kind. */
export function pairFailureFrom(status: number, error: string | undefined): PairFailure {
  if (status === 401 && error === "unauthorized") return "signed_out";
  if (error === "client_disabled") return "client_disabled";
  if (error === "token_limit") return "token_limit";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

export type RevokeFailure = "gone" | "signed_out" | "unavailable" | "network";

const REVOKE_FAILURE: Record<RevokeFailure, string> = {
  gone: "That token is already gone. Refresh the page.",
  signed_out: "Your session has ended. Sign in again.",
  unavailable: "That didn't go through, and the token is still active. Please try again.",
  network: "We couldn't reach Cellar. The token is still active. Check your connection and try again.",
};

export function revokeFailureMessage(kind: RevokeFailure): string {
  return REVOKE_FAILURE[kind];
}

export function revokeFailureFrom(status: number): RevokeFailure {
  if (status === 401) return "signed_out";
  if (status === 404) return "gone";
  return "unavailable";
}
