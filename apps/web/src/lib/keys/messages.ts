// What the key screens say. Copy is held to what the architecture proves (Frontend rule 7, SECURITY.md):
// we do not claim "Pane can never see your data". The server still sees new data while it syncs, and
// the web app is code Pane serves. The copy says so where it matters (RESIDUALS below).

/** The honest limits, shown on the key screen. Matches user-key-design §0. */
export const RESIDUALS = [
  "Cellar's server fetches new data from your bank and seals it to your key within moments. Anyone who controls the server could read new data while they control it.",
  "The web app and the Excel add-in are code that Cellar serves. A compromised Cellar could serve code that reads your key the next time it loads. The Excel add-in also runs Microsoft's Office.js in the same page as your key, so the same is true of Microsoft.",
  "Data you pull into a spreadsheet is plain text in that file. If the file is on Google Drive or OneDrive, that provider can read it.",
] as const;

export const LOST_EVERYTHING =
  "Your stored history is encrypted with a key that only your devices hold. Without one of your devices or your recovery code, nobody, including us, can open it.";

export const START_FRESH_EXPLAINER =
  "Start fresh creates a new key and a new recovery code, and removes the old encrypted history from your account after a grace period. Cellar then re-imports what your bank still serves, usually about two years of transactions. Notes, manual edits, category rules and the categories you set by hand on single transactions are not re-imported and cannot be recovered.";

export type KeyErrorKind =
  | "wrong_password"
  | "rate_limited"
  | "signed_out"
  | "bad_recovery_code"
  | "expired"
  | "device_limit"
  | "stale"
  | "bad_safety_code"
  | "tenant_mismatch"
  | "next_version_unknown"
  | "version_mismatch"
  | "network"
  | "unknown";

interface Coded {
  name?: unknown;
  status?: unknown;
  code?: unknown;
}

/** Classify any error from the key flows by its code only (never its message, which could carry anything). */
export function keyErrorKind(e: unknown): KeyErrorKind {
  const err = (typeof e === "object" && e !== null ? e : {}) as Coded;
  const code = typeof err.code === "string" ? err.code : "";
  if (err.name === "UnsealError") {
    if (code === "bad_recovery_code" || code === "bad_grant") return "bad_recovery_code";
    if (code === "bad_safety_code") return "bad_safety_code";
    return "unknown";
  }
  if (err.name === "KeyFlowError") {
    return code === "tenant_mismatch" || code === "next_version_unknown" || code === "version_mismatch" ? code : "unknown";
  }
  if (err.name !== "KeysApiError") return "unknown";
  const status = err.status;
  if (code === "network" || status === 0) return "network";
  if (status === 401 && code === "invalid_password") return "wrong_password";
  if (status === 401) return "signed_out";
  if (status === 429) return "rate_limited";
  if (status === 410) return "expired";
  if (code === "device_limit") return "device_limit";
  if (status === 409 || status === 403) return "stale";
  return "unknown";
}

const COPY: Record<KeyErrorKind, string> = {
  wrong_password: "That password isn't right.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
  signed_out: "You're signed out. Sign in again.",
  bad_recovery_code: "That recovery code didn't open your key. Check every word and try again.",
  expired: "That request expired. Start again on the new device.",
  device_limit: "This account has the most devices it can have. Remove one you no longer use, then try again.",
  stale: "Something changed while you were working. Reload the page and try again.",
  bad_safety_code: "The safety code didn't match, so nothing was approved.",
  tenant_mismatch: "This device's key doesn't belong to this account. Nothing was opened.",
  next_version_unknown: "We can't set up a new key right now. Try again later.",
  version_mismatch: "Your key setup changed while you were working, so nothing was saved. We made a fresh start: create your key again and save the new recovery code.",
  network: "We couldn't reach Cellar. Check your connection and try again.",
  unknown: "Something went wrong. Reload to see the current state.",
};

export function keyErrorMessage(e: unknown): string {
  return COPY[keyErrorKind(e)];
}
