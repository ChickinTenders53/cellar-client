import { test, expect, type Browser } from "@playwright/test";
import { createKey, PASSWORD, signIn } from "./keys-helpers";

// User-held keys in the browser (PRI-675, user-key-design §2.3, §4). Mocked API (e2e/stub-api.mjs) with a
// key server that behaves like the key routes of apps/api; synthetic data only. Each "device" is its own
// browser context, so each has its own IndexedDB.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;

test.beforeEach(async ({ request }) => {
  await request.get(`${STUB}/__test/reset?seed=1`);
});

async function device(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page);
  // Listen after sign-in: the login page's own signed-out session probe logs a 401.
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => m.type() === "error" && problems.push(`${m.text()} ${m.location().url}`));
  return { context, page, problems };
}

test("first device: the recovery code must be confirmed before anything is saved, then accounts open in the browser", async ({ browser, request }) => {
  const { context, page, problems } = await device(browser);

  // Before a key exists the accounts list is empty: nothing is imported until the tenant has a key.
  await expect(page.getByTestId("no-accounts")).toBeVisible();

  await page.goto("/keys");
  await expect(page.getByRole("heading", { name: "Create your encryption key" })).toBeVisible();
  // The honest limits are on the screen before the key is made.
  await expect(page.getByText(/code that Cellar serves/)).toBeVisible();
  await page.getByRole("button", { name: "Create my key" }).click();

  const words = await page.getByTestId("recovery-code").locator("li").allTextContents();
  expect(words).toHaveLength(12);
  const next = page.getByRole("button", { name: "I've saved it" });
  await expect(next).toBeDisabled();
  await page.getByLabel(/Type word 12/).fill("wrong");
  await expect(next).toBeDisabled();
  await page.getByLabel(/Type word 12/).fill(words[11]!.toUpperCase());
  await next.click();

  // Nothing has reached the server yet.
  const before = await (await request.get(`${STUB}/__test/keys`)).json();
  expect(before.keys).toBe(0);

  await page.getByLabel("Confirm with your Cellar password").fill("wrong");
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.locator("p[role=alert]")).toContainText("password isn't right");
  await page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByTestId("unlocked")).toBeVisible();
  await expect(page.getByTestId("device").first()).toContainText("This device");
  await page.screenshot({ path: "test-results/keys-unlocked.png", fullPage: true });

  // The device key is only at rest wrapped under a non-extractable key; no secret is in web storage.
  const stored = await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => {
      const r = indexedDB.open("pane-device-keys", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const rec: { wrapKey: CryptoKey; wrappedPrivate: Uint8Array } = await new Promise((res, rej) => {
      const q = db.transaction("devices").objectStore("devices").getAll();
      q.onsuccess = () => res(q.result[0]);
      q.onerror = () => rej(q.error);
    });
    return { extractable: rec.wrapKey.extractable, localStorage: JSON.stringify(localStorage), sessionStorage: JSON.stringify(sessionStorage) };
  });
  expect(stored.extractable).toBe(false);
  expect(stored.localStorage).toBe("{}");
  expect(stored.sessionStorage).toBe("{}");

  // Once synced data exists, the sealed account opens in this browser.
  await request.get(`${STUB}/__test/reset?seed=1&keep=1`);
  await page.goto("/accounts");
  await expect(page.getByTestId("accounts-table")).toContainText("Sandbox Checking");
  await expect(page.getByTestId("accounts-table")).toContainText("•••• 0001");
  // The only console error is the browser logging the deliberate wrong-password 401 above.
  expect(problems.filter((p) => !p.includes("401") || !p.includes("/v1/keys/init"))).toEqual([]);
  await context.close();
});

test("new device: it shows a safety code, the approving device shows the same one, and approval unlocks it", async ({ browser }) => {
  const a = await device(browser);
  await createKey(a.page);

  const b = await device(browser);
  await b.page.goto("/accounts");
  await expect(b.page.getByTestId("accounts-locked")).toBeVisible(); // sealed until this browser is approved
  await b.page.goto("/keys");
  await expect(b.page.getByTestId("new-device")).toBeVisible();
  await b.page.getByRole("button", { name: "Approve from another device" }).click();
  await b.page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await b.page.getByRole("button", { name: "Request approval" }).click();
  await expect(b.page.getByTestId("pending-approval")).toBeVisible();
  const codeOnNew = await b.page.getByTestId("safety-code").locator("li").allTextContents();
  expect(codeOnNew).toHaveLength(8);
  await b.page.screenshot({ path: "test-results/keys-pending.png", fullPage: true });

  // The unlocked device sees the request on its own (it polls) with the same eight words.
  await expect(a.page.getByTestId("approval-request")).toBeVisible({ timeout: 15_000 });
  const codeOnApprover = await a.page.getByTestId("approval-code").locator("li").allTextContents();
  expect(codeOnApprover).toEqual(codeOnNew);
  await a.page.screenshot({ path: "test-results/keys-approve.png", fullPage: true });
  await a.page.getByRole("button", { name: "They match, approve" }).click();
  await expect(a.page.getByTestId("keys-message")).toContainText("Device approved");

  // The new device notices within a few seconds and unlocks.
  await expect(b.page.getByTestId("unlocked")).toBeVisible({ timeout: 15_000 });
  await expect(a.page.getByTestId("device")).toHaveCount(2, { timeout: 15_000 });
  await b.page.goto("/accounts");
  await expect(b.page.getByTestId("accounts-table")).toContainText("Sandbox Checking");
  expect([...a.problems, ...b.problems]).toEqual([]);
  await a.context.close();
  await b.context.close();
});

test("rejecting a request leaves the new device without access", async ({ browser }) => {
  const a = await device(browser);
  await createKey(a.page);
  const b = await device(browser);
  await b.page.goto("/keys");
  await b.page.getByRole("button", { name: "Approve from another device" }).click();
  await b.page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await b.page.getByRole("button", { name: "Request approval" }).click();
  await expect(a.page.getByTestId("approval-request")).toBeVisible({ timeout: 15_000 });
  await a.page.getByRole("button", { name: "They don't match, reject" }).click();
  await expect(a.page.getByTestId("no-requests")).toBeVisible();
  await expect(b.page.getByTestId("new-device")).toBeVisible({ timeout: 15_000 });
  await a.context.close();
  await b.context.close();
});

test("recovery code restores access on a browser with no other device, and a wrong code is refused", async ({ browser }) => {
  const a = await device(browser);
  const words = await createKey(a.page);

  const c = await device(browser);
  await c.page.goto("/keys");
  await c.page.getByRole("button", { name: "Use my recovery code" }).click();
  await c.page.getByLabel("Recovery code (12 words)").fill(["abandon", ...words.slice(1)].join(" "));
  await c.page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await c.page.getByRole("button", { name: "Restore access" }).click();
  await expect(c.page.locator("p[role=alert]")).toContainText("recovery code didn't open your key");
  await expect(c.page.getByTestId("unlocked")).toHaveCount(0);

  await c.page.getByLabel("Recovery code (12 words)").fill(words.join("-").toUpperCase());
  await c.page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await c.page.getByRole("button", { name: "Restore access" }).click();
  await expect(c.page.getByTestId("unlocked")).toBeVisible();
  await c.page.screenshot({ path: "test-results/keys-restored.png", fullPage: true });
  await a.context.close();
  await c.context.close();
});

test("regenerating the recovery code replaces the old one", async ({ browser }) => {
  const a = await device(browser);
  const oldWords = await createKey(a.page);
  await a.page.getByRole("button", { name: "Make a new recovery code" }).click();
  const fresh = await a.page.getByTestId("recovery-code").locator("li").allTextContents();
  expect(fresh).not.toEqual(oldWords);
  await a.page.getByLabel(/Type word 12/).fill(fresh[11]!);
  await a.page.getByRole("button", { name: /replace the old code/ }).click();
  await expect(a.page.getByTestId("keys-message")).toContainText("old one no longer works");

  const c = await device(browser);
  await c.page.goto("/keys");
  await c.page.getByRole("button", { name: "Use my recovery code" }).click();
  await c.page.getByLabel("Recovery code (12 words)").fill(oldWords.join(" "));
  await c.page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await c.page.getByRole("button", { name: "Restore access" }).click();
  await expect(c.page.locator("p[role=alert]")).toContainText("recovery code didn't open your key");
  await a.context.close();
  await c.context.close();
});

test("lost everything: the screen says plainly what is gone, and start fresh needs the password and a confirmation", async ({ browser }) => {
  const a = await device(browser);
  await createKey(a.page);

  const c = await device(browser);
  await c.page.goto("/keys");
  await c.page.getByRole("button", { name: "I lost my devices and my code" }).click();
  await expect(c.page.getByTestId("lost-everything")).toContainText("nobody, including us, can open it");
  const start = c.page.getByRole("button", { name: "Start fresh" });
  await expect(start).toBeDisabled();
  await c.page.getByLabel("I understand my old encrypted history will be removed").check();
  await c.page.getByLabel("Confirm with your Cellar password").fill("wrong");
  await start.click();
  await expect(c.page.locator("p[role=alert]")).toContainText("password isn't right");
  await c.page.screenshot({ path: "test-results/keys-lost.png", fullPage: true });
  await c.page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await start.click();

  // Back at setup, with a new key and code; the first device's key is dead.
  await expect(c.page.getByRole("heading", { name: "Create your encryption key" })).toBeVisible();
  await a.page.reload();
  await expect(a.page.getByRole("heading", { name: "Create your encryption key" })).toBeVisible();
  await a.context.close();
  await c.context.close();
});

test("a stale setup gets version_mismatch, saves nothing, and the screen restarts with a new code", async ({ browser, request }) => {
  const { context, page } = await device(browser);
  await page.goto("/keys");
  await page.getByRole("button", { name: "Create my key" }).click();
  const first = await page.getByTestId("recovery-code").locator("li").allTextContents();
  await page.getByLabel(/Type word 12/).fill(first[11]!);
  await page.getByRole("button", { name: "I've saved it" }).click();
  await request.get(`${STUB}/__test/keys-bump`); // the server's next version moves under the draft
  await page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.locator("p[role=alert]")).toContainText("setup changed while you were working");
  await expect(page.getByRole("button", { name: "Create my key" })).toBeVisible();
  const mid = await (await request.get(`${STUB}/__test/keys`)).json();
  expect(mid.devices).toBe(0);
  // Start again: a new code, and setup completes at the server's version.
  await page.getByRole("button", { name: "Create my key" }).click();
  const second = await page.getByTestId("recovery-code").locator("li").allTextContents();
  expect(second.join(" ")).not.toBe(first.join(" "));
  await page.getByLabel(/Type word 12/).fill(second[11]!);
  await page.getByRole("button", { name: "I've saved it" }).click();
  await page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByTestId("unlocked")).toBeVisible();
  await context.close();
});

test("T-SEAL-14: only the data pages carry 'wasm-unsafe-eval'", async ({ page, request }) => {
  for (const [path, expected] of [["/login", false], ["/keys", true], ["/accounts", true], ["/settings", false]] as const) {
    const res = await request.get(path, { maxRedirects: 0 });
    const csp = res.headers()["content-security-policy"] ?? "";
    expect(csp.includes("'wasm-unsafe-eval'"), path).toBe(expected);
    expect(csp).not.toMatch(/'unsafe-eval'/);
  }
  await signIn(page);
});
