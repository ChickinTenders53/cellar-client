import { safeNext } from "./lib/safe-next.ts";

// Security headers for every web response (PRI-183, Frontend rule 5). Pure
// functions so they are unit-tested without a running server; src/proxy.ts
// applies them.

// Excel add-in surfaces (SECURITY.md §20.5). The task pane is the only page that may be framed, and
// only by Office on the web hosts below (starting list from §20.5; the PR records the source check).
// Office.js comes from Microsoft's CDN and cannot be SRI-pinned: a named residual, and these two
// pages are the only place the CSP allows that host.
export const OFFICE_JS_ORIGIN = "https://appsforoffice.microsoft.com";
// Source check (PRI-188): Microsoft publishes no official task-pane ancestor list; community reports on
// Microsoft Q&A (learn.microsoft.com/en-us/answers/questions/5378499) name officeapps.live.com and
// cloud.microsoft. All four entries are Microsoft-owned apex domains no tenant can register under.
// *.sharepoint.com is dropped: every M365 tenant controls a subdomain there. A missing ancestor fails safe.
export const OFFICE_FRAME_ANCESTORS = [
  "https://*.officeapps.live.com",
  "https://*.office.com",
  "https://*.microsoft365.com",
  "https://*.cloud.microsoft",
] as const;

export type SurfaceKind = "default" | "data" | "addin-taskpane" | "addin-connect";

// Pages that open sealed records in the browser (user-key-design §2.1, T-SEAL-14). libsodium is WASM-only,
// and both Chromium and WebKit refuse to compile it without 'wasm-unsafe-eval', which permits WebAssembly
// compilation and not eval(). Added per surface, never site-wide: /login and /settings must not get it.
// The Excel task pane opens records too (part F); the connect dialog and every other page do not.
export const DATA_PATHS = ["/accounts", "/keys", "/transactions"] as const;

export function surfaceFor(pathname: string): SurfaceKind {
  if (DATA_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return "data";
  if (pathname === "/addin/excel/taskpane" || pathname.startsWith("/addin/excel/taskpane/")) return "addin-taskpane";
  if (pathname === "/addin/excel/connect" || pathname.startsWith("/addin/excel/connect/")) return "addin-connect";
  return "default";
}

export function buildCsp(nonce: string, isDev: boolean, surface: SurfaceKind = "default"): string {
  const office = surface === "addin-taskpane" || surface === "addin-connect" ? [OFFICE_JS_ORIGIN] : [];
  const directives: Array<[string, string[]]> = [
    ["default-src", ["'self'"]],
    // 'strict-dynamic' lets the nonced Next bootstrap load its own chunks;
    // host/scheme sources are ignored by CSP3 browsers once it is present.
    ["script-src", ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(surface === "data" || surface === "addin-taskpane" ? ["'wasm-unsafe-eval'"] : []), ...office, ...(isDev ? ["'unsafe-eval'"] : [])]],
    // 'unsafe-inline' for styles ONLY because Radix/shadcn components set inline
    // style attributes at runtime. Scripts never get it. Revisit if Radix stops.
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", ["'self'", "data:"]],
    ["font-src", ["'self'"]],
    // /v1/* is same-origin via the rewrite; nothing else may be contacted.
    ["connect-src", ["'self'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'none'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", surface === "addin-taskpane" ? [...OFFICE_FRAME_ANCESTORS] : ["'none'"]],
  ];
  const parts = directives.map(([name, values]) => `${name} ${values.join(" ")}`);
  if (!isDev) parts.push("upgrade-insecure-requests");
  return parts.join("; ");
}

/** Headers other than CSP; constant per response. */
export const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  // No `preload`: preload-list submission is effectively irreversible and is a Board call.
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
};

/**
 * Static headers for one surface. The task pane carries no X-Frame-Options (it cannot express an
 * allowlist; frame-ancestors does the work). The connect dialog and the login page it can send the
 * user through are opened by Office on the web with window.open from a Microsoft origin, and
 * COOP: same-origin on our page switches browsing-context groups, dropping the opener that
 * messageParent needs. So the dialog, and /login only when ?next= is the dialog, use unsafe-none;
 * they stay unframeable. Every other page keeps same-origin.
 */
export function staticHeadersFor(pathname: string, searchParams?: URLSearchParams): Record<string, string> {
  const h: Record<string, string> = { ...STATIC_SECURITY_HEADERS };
  const surface = surfaceFor(pathname);
  if (surface === "addin-taskpane") delete h["X-Frame-Options"];
  const loginForAddin = pathname === "/login" && safeNext(searchParams?.get("next")) === "/addin/excel/connect";
  if (surface === "addin-connect" || loginForAddin) h["Cross-Origin-Opener-Policy"] = "unsafe-none";
  return h;
}

export function newNonce(): string {
  return btoa(crypto.randomUUID());
}
