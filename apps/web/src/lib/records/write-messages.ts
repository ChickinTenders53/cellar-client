// What the category screens say when a write is refused. Copy follows the error code only, never a message.
import { WriteError, type WriteErrorKind } from "./write-api.ts";

const COPY: Record<WriteErrorKind, string> = {
  stale: "This changed somewhere else while you were editing. We reloaded it so you can see the newer version; make your change again if you still want it.",
  version_mismatch: "Your key setup changed while you were working, so nothing was saved. We reloaded it; try again.",
  not_found: "That item was already removed. We reloaded the list.",
  limit: "You have reached the most categories an account can hold. Delete one you no longer use, then try again.",
  rate_limited: "Too many changes too quickly. Wait a minute and try again.",
  signed_out: "You're signed out. Sign in again.",
  network: "We couldn't reach Cellar. Nothing was saved. Check your connection and try again.",
  invalid: "Check the name and pattern: both are required, a name can be up to 100 characters and a pattern up to 200.",
  too_many_changes: "This move would change more than 100 rules at once, which can't be saved in one step. Nothing was changed. Delete rules you no longer use, then try again.",
  unknown: "Something went wrong and nothing was saved. Reload to see the current state.",
};

export function writeErrorKind(e: unknown): WriteErrorKind {
  return e instanceof WriteError ? e.kind : "unknown";
}

export const writeMessage = (kind: WriteErrorKind): string => COPY[kind];

export function writeErrorMessage(e: unknown): string {
  return COPY[writeErrorKind(e)];
}

/** Errors after which the screen must re-read: what it shows is no longer what the server holds. */
export function needsReload(kind: WriteErrorKind): boolean {
  return kind === "stale" || kind === "version_mismatch" || kind === "not_found";
}
