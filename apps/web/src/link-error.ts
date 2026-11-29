import type { AkoyaErrorKind } from "@pane/shared-types";

/**
 * Messages for the `/accounts?linked=error&kind=…` landing the Akoya callback
 * redirects to (`apps/api/src/akoya/callback-route.ts`). `kind` is an
 * allowlist: only the keys below are ever looked up, and the raw query value
 * is never rendered -- unknown or missing values get the generic message.
 */
export interface LinkErrorMessage {
  tone: "neutral" | "error";
  title: string;
  body: string;
}

// `satisfies` ties this to the API's kinds: a new `AkoyaErrorKind` without a
// message here is a typecheck error, not a silent fall-through to generic.
type KnownKind = AkoyaErrorKind | "link_conflict" | "cancelled" | "authorize_error";

const MESSAGES = {
  cancelled: {
    tone: "neutral",
    title: "Bank link cancelled",
    body: "You backed out before finishing, so nothing was connected. You can try again whenever you're ready.",
  },
  authorize_error: {
    tone: "error",
    title: "Your bank couldn't complete the sign-in",
    body: "The bank reported a problem while authorizing access. Nothing was connected. Please try again.",
  },
  link_conflict: {
    tone: "error",
    title: "This bank connection can't be added",
    body: "We couldn't add this bank connection to your account. Nothing was connected. If you've linked this bank before, check your existing accounts.",
  },
  config: {
    tone: "error",
    title: "Linking is temporarily unavailable",
    body: "Bank linking isn't set up correctly on our side. Nothing was connected. Please try again later.",
  },
  input: {
    tone: "error",
    title: "The link request wasn't valid",
    body: "The bank returned something we couldn't use. Nothing was connected. Please start the link again.",
  },
  token: {
    tone: "error",
    title: "We couldn't finish connecting to your bank",
    body: "The bank didn't complete the secure handshake. Nothing was connected. Please try again.",
  },
  refresh: {
    tone: "error",
    title: "Your bank connection needs to be renewed",
    body: "We couldn't refresh access to your bank. Please link it again to keep it in sync.",
  },
  revoke: {
    tone: "error",
    title: "We couldn't remove the bank's access",
    body: "Something went wrong while revoking access at your bank. Please try again.",
  },
  id_token: {
    tone: "error",
    title: "We couldn't verify the bank's response",
    body: "The bank's sign-in response failed verification, so nothing was connected. Please try again.",
  },
  url: {
    tone: "error",
    title: "The bank link couldn't be started",
    body: "We couldn't build a valid link to your bank. Nothing was connected. Please try again.",
  },
  data: {
    tone: "error",
    title: "Your bank sent an unexpected response",
    body: "We couldn't read the data your bank returned. Nothing was connected. Please try again later.",
  },
  service_token: {
    tone: "error",
    title: "Linking is temporarily unavailable",
    body: "We couldn't reach the bank-connection service. Nothing was connected. Please try again later.",
  },
  consent: {
    tone: "error",
    title: "We couldn't confirm your consent",
    body: "The bank's consent record couldn't be checked, so nothing was connected. Please try again.",
  },
  subscription: {
    tone: "error",
    title: "We couldn't set up sync notifications",
    body: "The connection was not completed because update notifications couldn't be set up. Please try again.",
  },
} satisfies Record<KnownKind, LinkErrorMessage>;

const GENERIC: LinkErrorMessage = {
  tone: "error",
  title: "Something went wrong linking your bank",
  body: "The link didn't complete and nothing was connected. Please try again.",
};

/** `kind` is untrusted query input; only own allowlisted keys resolve. */
export function linkErrorMessage(kind: unknown): LinkErrorMessage {
  if (typeof kind !== "string" || !Object.hasOwn(MESSAGES, kind)) return GENERIC;
  return (MESSAGES as Record<string, LinkErrorMessage>)[kind] as LinkErrorMessage;
}

export const KNOWN_LINK_ERROR_KINDS: readonly string[] = Object.keys(MESSAGES);
