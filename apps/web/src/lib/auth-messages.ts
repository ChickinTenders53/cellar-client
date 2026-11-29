/**
 * User-facing copy for the sign-in outcomes the API can return. The API answers
 * every bad-credential case with one byte-identical 401 (SECURITY.md §7.7
 * bullet 5), so the screen must not distinguish them either: no "unknown
 * email", no "wrong password", no hint that an account is locked.
 */
export type LoginFailure = "invalid" | "rate_limited" | "unavailable" | "network";

const MESSAGES: Record<LoginFailure, string> = {
  invalid: "That email and password don't match. Check them and try again.",
  rate_limited: "Too many sign-in attempts. Wait a few minutes, then try again.",
  unavailable: "Sign-in is unavailable right now. Please try again in a moment.",
  network: "We couldn't reach Cellar. Check your connection and try again.",
};

export function loginFailureFromStatus(status: number): LoginFailure {
  if (status === 401 || status === 400) return "invalid";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

export function loginFailureMessage(kind: LoginFailure): string {
  return MESSAGES[kind];
}
