import { test, expect, type Page } from "@playwright/test";
import { createKey } from "./keys-helpers";

// Mocked API (e2e/stub-api.mjs) with a synced synthetic connection.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;
const PASSWORD = "correct horse battery staple";

test.beforeEach(async ({ request, page }) => {
  await request.get(`${STUB}/__test/reset?seed=1`);
  await page.goto("/login");
  await page.getByLabel("Email").fill("sandbox@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/accounts$/);
});

test("accounts lists linked accounts only: name, bank, type, last 4, sync status, last sync", async ({ page }) => {
  // Name and last 4 are sealed to the tenant key and open in the browser (PRI-675).
  await createKey(page);
  await page.goto("/accounts");
  const table = page.getByTestId("accounts-table");
  await expect(table).toContainText("Sandbox Checking");
  await expect(table).toContainText("Mikomo Bank (sandbox)");
  await expect(table).toContainText("CHECKING");
  await expect(table).toContainText("•••• 0001");
  await expect(table).toContainText("Synced");
  await expect(table).toContainText("Oct 1, 2026");
  // Since PRI-789 the web app opens balances and transactions too, from the same sealed records. The
  // balance is the latest one in the account's own record; the list itself is on /transactions.
  await expect(table.getByTestId("account-balance")).toHaveText("$1,520.25");
  await expect(page.getByText("$1,234.50")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Transactions" })).toHaveCount(1);
  await expect(table.getByRole("link")).toHaveCount(0);
});

test("refresh queues once, then shows the 15-minute limit", async ({ page }) => {
  await page.goto("/connections");
  await expect(page.getByText("once every 15 minutes")).toBeVisible();
  // PRI-1558: with a bank already linked, a second one is still one click away.
  await expect(page.getByTestId("connection")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add connection" })).toHaveAttribute("href", "/connect");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("Refresh queued")).toBeVisible();
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText(/Try again in about 14 minutes/)).toBeVisible();
});

test("disconnect needs the password; wrong password is refused, right one removes the connection", async ({ page }) => {
  await page.goto("/connections");
  await page.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByText("Cellar can no longer reach this account")).toBeVisible();
  await page.getByLabel("Confirm with your Cellar password").fill("wrong");
  await page.getByRole("button", { name: /^Disconnect Mikomo/ }).click();
  await expect(page.locator("p[role=alert]")).toContainText("password isn't right");
  await expect(page.getByTestId("connection")).toBeVisible();

  await page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await page.getByRole("button", { name: /^Disconnect Mikomo/ }).click();
  await expect(page.getByTestId("onboarding")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add connection" })).toHaveAttribute("href", "/connect");
});

test("delete account says queued, never done", async ({ page }) => {
  await page.goto("/settings");
  await page.getByLabel("Confirm with your Cellar password").fill("wrong");
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.locator("p[role=alert]")).toContainText("password isn't right");
  await page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByTestId("delete-queued")).toContainText("queued");
  await expect(page.getByTestId("delete-queued")).toContainText("isn't finished yet");
});

test("data screens keep nothing in web storage", async ({ page }) => {
  for (const path of ["/accounts", "/connections", "/settings"]) await page.goto(path);
  expect(await page.evaluate(() => ({ l: localStorage.length, s: sessionStorage.length }))).toEqual({ l: 0, s: 0 });
});

test.describe("signed out", () => {
  test("landing page is the home page, with no waitlist form and no third-party requests", async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const external: string[] = [];
    page.on("request", (r) => {
      if (!r.url().startsWith("http://127.0.0.1")) external.push(r.url());
    });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your money, in your spreadsheet, kept to yourself.");
    await expect(page.getByText("Join the waitlist")).toHaveCount(0);
    await expect(page.locator("form, input")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Sign in" }).first()).toBeVisible();
    expect(external).toEqual([]);
    await ctx.close();
  });

  for (const path of ["/connections", "/settings"]) {
    test(`${path} redirects to /login`, async ({ browser }) => {
      const ctx = await browser.newContext();
      const page: Page = await ctx.newPage();
      await page.goto(path);
      await expect(page).toHaveURL(/\/login$/);
      await ctx.close();
    });
  }
});
