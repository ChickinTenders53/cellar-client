import test from "node:test";
import assert from "node:assert";
import { buildCsp, newNonce, STATIC_SECURITY_HEADERS } from "./security-headers.ts";

const csp = buildCsp("abc", false);
const dir = (name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `));

test("CSP carries the required directives", () => {
  assert.strictEqual(dir("script-src"), "script-src 'self' 'nonce-abc' 'strict-dynamic'");
  assert.strictEqual(dir("object-src"), "object-src 'none'");
  assert.strictEqual(dir("base-uri"), "base-uri 'none'");
  assert.strictEqual(dir("frame-ancestors"), "frame-ancestors 'none'");
  assert.strictEqual(dir("connect-src"), "connect-src 'self'");
});

test("script-src never allows unsafe-inline or unsafe-eval in production", () => {
  assert.doesNotMatch(dir("script-src")!, /unsafe/);
  assert.match(buildCsp("abc", true), /script-src [^;]*'unsafe-eval'/);
});

test("no third-party origin appears in the CSP", () => {
  assert.doesNotMatch(csp, /https?:/);
});

test("nonces are unique per call", () => {
  assert.notStrictEqual(newNonce(), newNonce());
});

test("static headers", () => {
  assert.match(STATIC_SECURITY_HEADERS["Strict-Transport-Security"]!, /^max-age=\d{8,}/);
  assert.strictEqual(STATIC_SECURITY_HEADERS["X-Content-Type-Options"], "nosniff");
  assert.strictEqual(STATIC_SECURITY_HEADERS["Referrer-Policy"], "no-referrer");
});

// ---- Excel add-in surfaces (SECURITY.md §20.5, T-CLIENT-4) ----
import { OFFICE_FRAME_ANCESTORS, OFFICE_JS_ORIGIN, staticHeadersFor, surfaceFor } from "./security-headers.ts";

const dirOf = (c: string, name: string) => c.split("; ").find((d) => d.startsWith(`${name} `));
const ROUTES = ["/", "/login", "/accounts", "/transactions", "/connections", "/settings", "/connect", "/addin/excel/connect", "/addin/excel/taskpane", "/addin/excel/taskpane/x", "/addin/excel/taskpaneevil", "/addin/excel/connectx", "/addin", "/v1/session"];

test("T-CLIENT-4: only /addin/excel/taskpane* may be framed, and only by the Office hosts", () => {
  for (const route of ROUTES) {
    const framed = route === "/addin/excel/taskpane" || route === "/addin/excel/taskpane/x";
    const c = buildCsp("n", false, surfaceFor(route));
    const h = staticHeadersFor(route);
    if (framed) {
      assert.strictEqual(dirOf(c, "frame-ancestors"), `frame-ancestors ${OFFICE_FRAME_ANCESTORS.join(" ")}`, route);
      assert.strictEqual(h["X-Frame-Options"], undefined, route);
    } else {
      assert.strictEqual(dirOf(c, "frame-ancestors"), "frame-ancestors 'none'", route);
      assert.strictEqual(h["X-Frame-Options"], "DENY", route);
    }
  }
});

test("Office.js's host is allowed only on the two add-in pages; connect-src stays 'self' everywhere", () => {
  for (const route of ROUTES) {
    const c = buildCsp("n", false, surfaceFor(route));
    const addin = route === "/addin/excel/connect" || route === "/addin/excel/taskpane" || route === "/addin/excel/taskpane/x";
    assert.strictEqual(c.includes(OFFICE_JS_ORIGIN), addin, route);
    assert.strictEqual(dirOf(c, "connect-src"), "connect-src 'self'", route);
    assert.doesNotMatch(dirOf(c, "script-src")!.replace("'wasm-unsafe-eval'", ""), /unsafe/, route);
    assert.strictEqual(h(route)["Referrer-Policy"], "no-referrer");
  }
});
function h(route: string) { return staticHeadersFor(route); }

test("COOP is relaxed only for the connect dialog and for /login when it leads to the dialog", () => {
  const coop = (route: string, q = "") => staticHeadersFor(route, new URLSearchParams(q))["Cross-Origin-Opener-Policy"];
  for (const route of ROUTES) {
    assert.strictEqual(coop(route), route === "/addin/excel/connect" ? "unsafe-none" : "same-origin", route);
  }
  assert.strictEqual(coop("/login"), "same-origin");
  assert.strictEqual(coop("/login", "next=/addin/excel/connect"), "unsafe-none");
  assert.strictEqual(coop("/login", "next=/accounts"), "same-origin");
  assert.strictEqual(coop("/login", "next=https://evil.example"), "same-origin");
});

// ---- T-SEAL-14: 'wasm-unsafe-eval' only on the surfaces that open data ----
test("T-SEAL-14: 'wasm-unsafe-eval' appears on /accounts, /keys, /transactions and the Excel task pane only, and never with unsafe-eval or unsafe-inline", () => {
  const wasm = (route: string) => dirOf(buildCsp("n", false, surfaceFor(route)), "script-src")!.includes("'wasm-unsafe-eval'");
  for (const route of ROUTES) {
    assert.strictEqual(wasm(route), route === "/accounts" || route === "/transactions" || route === "/addin/excel/taskpane" || route === "/addin/excel/taskpane/x", route);
  }
  for (const route of ["/keys", "/keys/", "/accounts/x", "/transactions/x"]) assert.strictEqual(wasm(route), true, route);
  for (const route of ["/login", "/settings", "/connections", "/connect", "/", "/keysx", "/accountsx", "/transactionsx", "/addin/excel/connect", "/addin/excel/connectx", "/addin/excel/taskpaneevil"]) assert.strictEqual(wasm(route), false, route);
  const s = dirOf(buildCsp("n", false, surfaceFor("/keys")), "script-src")!;
  const pane = dirOf(buildCsp("n", false, surfaceFor("/addin/excel/taskpane")), "script-src")!;
  assert.doesNotMatch(pane.replace("'wasm-unsafe-eval'", ""), /unsafe/);
  // Strip exactly the one allowed keyword; anything else containing "unsafe" (-inline, -eval, -hashes) must fail.
  assert.doesNotMatch(s.replace("'wasm-unsafe-eval'", ""), /unsafe/);
  assert.match("script-src 'self' 'unsafe-hashes'".replace("'wasm-unsafe-eval'", ""), /unsafe/, "the strip does not hide 'unsafe-hashes'");
  // The rest of the policy is unchanged on a data page.
  assert.strictEqual(dirOf(buildCsp("n", false, surfaceFor("/keys")), "connect-src"), "connect-src 'self'");
  assert.strictEqual(dirOf(buildCsp("n", false, surfaceFor("/keys")), "frame-ancestors"), "frame-ancestors 'none'");
});
