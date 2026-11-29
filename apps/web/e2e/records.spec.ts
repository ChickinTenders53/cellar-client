import { test, expect, type Page } from "@playwright/test";
import { createKey, signIn } from "./keys-helpers";

// Transactions and balances opened in the browser from GET /v1/sealed (PRI-789). Mocked API
// (e2e/stub-api.mjs) with synthetic sealed rows; sandbox-shaped data only.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;

async function ready(page: Page, query = "seed=1") {
  await page.request.get(`${STUB}/__test/reset?${query}`);
  await signIn(page);
  await createKey(page);
}

test("transactions open in the browser, are categorized by the user's rules, and search never leaves the tab", async ({ page, request }) => {
  const problems: string[] = [];
  await ready(page);
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => m.type() === "error" && problems.push(`${m.text()} ${m.location().url}`));

  await page.goto("/transactions");
  const table = page.getByTestId("transactions-table");
  await expect(table).toBeVisible();
  await expect(page.getByTestId("transactions-count")).toHaveText("4 of 4 transactions");
  await expect(table.locator("tbody tr").first()).toContainText("2026-10-05");
  await expect(table).toContainText("Farmers Market");
  await expect(table.locator("tr", { hasText: "Farmers Market" })).toContainText("Groceries");
  await expect(table.locator("tr", { hasText: "Blue Bottle" })).toContainText("Coffee");
  await expect(table.locator("tr", { hasText: "PAYROLL" })).toContainText("$2,500.00");
  await page.screenshot({ path: "test-results/transactions.png", fullPage: true });

  // Search, date range and category all filter locally.
  const calls = async () => ((await (await request.get(`${STUB}/__test/sealed-calls`)).json()) as { calls: string[] }).calls.length;
  const before = await calls();
  await page.getByLabel("Search").fill("blue bottle");
  await expect(page.getByTestId("transactions-count")).toHaveText("1 of 4 transactions");
  await page.getByLabel("Search").fill("zzz");
  await expect(page.getByTestId("no-matches")).toBeVisible();
  await page.getByLabel("Search").fill("");
  await page.getByLabel("Category", { exact: true }).selectOption("Groceries");
  await expect(page.getByTestId("transactions-count")).toHaveText("1 of 4 transactions");
  await page.getByLabel("Category", { exact: true }).selectOption("");
  // Account and pending/posted come from the frame metadata.
  await page.getByLabel("Account").selectOption({ label: "Sandbox Savings •••• 0002" });
  await expect(page.getByTestId("transactions-count")).toHaveText("2 of 4 transactions");
  await page.getByLabel("Status").selectOption("pending");
  await expect(page.getByTestId("transactions-count")).toHaveText("1 of 4 transactions");
  await expect(table.locator("tr", { hasText: "Streamly" })).toContainText("Pending");
  await page.screenshot({ path: "test-results/transactions-account-pending.png", fullPage: true });
  await page.getByLabel("Status").selectOption("");
  await page.getByLabel("Account").selectOption("");
  await page.getByLabel("From", { exact: true }).fill("2026-10-03");
  await page.getByLabel("To", { exact: true }).fill("2026-10-04");
  await expect(page.getByTestId("transactions-count")).toHaveText("1 of 4 transactions");
  expect(await calls()).toBe(before);
  await page.screenshot({ path: "test-results/transactions-filtered.png", fullPage: true });

  // Nothing opened is kept anywhere but memory.
  const stored = await page.evaluate(async () => {
    const parts: unknown[] = [{ ...localStorage }, { ...sessionStorage }, document.cookie, location.href];
    for (const info of await indexedDB.databases()) {
      if (!info.name) continue;
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name!);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      for (const store of Array.from(db.objectStoreNames)) {
        parts.push(await new Promise((res, rej) => {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        }));
      }
      db.close();
    }
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      parts.push(name, (await cache.keys()).map((r) => r.url));
    }
    return JSON.stringify(parts, (_k, v) => (v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v as ArrayBuffer)) : v));
  });
  expect(stored).not.toMatch(/Farmers|Blue Bottle|2500|54\.2/);

  await page.goto("/accounts?linked=success");
  expect(problems).toEqual([]);
});

test("the ciphertext read failing shows an error with a retry, and a tampered row is counted and hidden", async ({ page }) => {
  await ready(page, "seed=1&sealed=500");
  await page.goto("/transactions");
  await expect(page.getByTestId("transactions-error")).toContainText("couldn't load");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();

  await page.request.get(`${STUB}/__test/reset?seed=1&keep=1&sealed=tamper`);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("transactions-open-failed")).toContainText("4 records could not be opened");
  await expect(page.getByTestId("transactions-count")).toHaveText("3 of 3 transactions");
  await expect(page.getByTestId("transactions-table")).not.toContainText("Farmers Market");
  await page.screenshot({ path: "test-results/transactions-tampered.png", fullPage: true });
});

test("a browser without the key sees why, and nothing is requested", async ({ page, request }) => {
  await page.request.get(`${STUB}/__test/reset?seed=1`);
  await signIn(page);
  // No key yet: the page is empty, not an error.
  await page.goto("/transactions");
  await expect(page.getByTestId("transactions-locked").or(page.getByTestId("no-transactions"))).toBeVisible();
  const calls = ((await (await request.get(`${STUB}/__test/sealed-calls`)).json()) as { calls: string[] }).calls;
  expect(calls).toEqual([]);
});

test("accounts show the sealed balance", async ({ page }) => {
  await ready(page, "seed=1");
  await page.request.get(`${STUB}/__test/reset?seed=1&keep=1`);
  await page.goto("/accounts");
  await expect(page.getByTestId("account-balance").first()).toHaveText("$1,520.25");
});

test("the account page shows balance history per account, opened in the browser", async ({ page }) => {
  await ready(page, "seed=1");
  await page.request.get(`${STUB}/__test/reset?seed=1&keep=1`);
  await page.goto("/accounts");
  const rows = page.getByTestId("history-table").locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("2026-10-05");
  await expect(rows.first()).toContainText("$1,520.25");
  await expect(rows.first()).toContainText("$30.25");
  await expect(page.getByTestId("balance-chart")).toBeVisible();
  await page.screenshot({ path: "test-results/balance-history.png", fullPage: true });
  // Only accounts with balance snapshots are offered.
  await expect(page.getByLabel("Account").locator("option")).toHaveText(["Sandbox Checking •••• 0001"]);
});
