// Pairing between the connect dialog and the task pane (SECURITY.md §20.4).

export const CONNECT_PATH = "/addin/excel/connect";
export const TASKPANE_PATH = "/addin/excel/taskpane";

// Crockford base32, 10 characters (apps/api/src/export/token.ts). Anything else is not a code.
const CODE_SHAPE = /^[0-9A-HJKMNP-TV-Z]{10}$/;

export function parsePairingCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 32) return null;
  const canonical = raw.trim().toUpperCase().replaceAll("I", "1").replaceAll("L", "1").replaceAll("O", "0");
  return CODE_SHAPE.test(canonical) ? canonical : null;
}

export interface DialogMessageArg {
  message?: unknown;
  origin?: unknown;
}

/**
 * The task pane accepts a dialog message only if it came from our own origin (T-CLIENT-4).
 * A message from any other origin is dropped: it does not close the dialog and is not parsed.
 */
export function acceptDialogMessage(arg: DialogMessageArg, appOrigin: string): string | null {
  if (typeof arg.origin !== "string" || arg.origin !== appOrigin) return null;
  return parsePairingCode(arg.message);
}
