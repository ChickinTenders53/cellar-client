import { test, expect } from "@playwright/test";

test("home page renders the shell and every response carries the security headers", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  const cspViolations: string[] = [];
  page.on("pageerror", (e) => cspViolations.push(e.message));

  const res = await page.goto("/");
  expect(res?.status()).toBe(200);
  const h = res!.headers();

  const csp = h["content-security-policy"]!;
  expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toMatch(/script-src[^;]*unsafe-(inline|eval)/);
  expect(h["strict-transport-security"]).toMatch(/max-age=\d+/);
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["referrer-policy"]).toBe("no-referrer");
  expect(h["permissions-policy"]).toContain("camera=()");
  expect(h["access-control-allow-origin"]).toBeUndefined();

  // Nonce in the header is the one stamped on the page's scripts, and differs per request.
  const nonce = /'nonce-([^']+)'/.exec(csp)![1];
  const scriptNonces = await page.locator("script[nonce]").evaluateAll((els) => els.map((e) => (e as HTMLScriptElement).nonce));
  expect(scriptNonces.length).toBeGreaterThan(0);
  expect(new Set(scriptNonces)).toEqual(new Set([nonce]));
  const second = await page.request.get("/");
  expect(/'nonce-([^']+)'/.exec(second.headers()["content-security-policy"]!)![1]).not.toBe(nonce);

  await expect(page.getByRole("heading", { name: "Your money, in your spreadsheet, kept to yourself.", level: 1 })).toBeVisible();

  // Static assets and 404s get the headers too.
  const missing = await page.request.get("/nope");
  expect(missing.status()).toBe(404);
  expect(missing.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");

  // Single origin: a fetch from the page to /v1 reaches the API (stub) through the rewrite,
  // carrying the page's own Origin / Sec-Fetch-Site, which is what the API's CSRF check reads.
  const seen = await page.evaluate(async () => {
    const r = await fetch("/v1/connections", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    return { status: r.status, stub: r.headers.get("x-stub-api"), origin: r.headers.get("x-seen-origin"), site: r.headers.get("x-seen-sec-fetch-site") };
  });
  expect(seen).toEqual({ status: 401, stub: "1", origin: new URL(page.url()).origin, site: "same-origin" });

  // No third-party requests were made.
  expect(cspViolations).toEqual([]);
  expect(consoleErrors.filter((m) => /content security policy/i.test(m))).toEqual([]);
});

test("page makes no cross-origin requests", async ({ page, baseURL }) => {
  const foreign: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith(baseURL!) && !r.url().startsWith("data:")) foreign.push(r.url());
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  expect(foreign).toEqual([]);
});
