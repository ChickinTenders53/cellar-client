import { test, expect, type Page } from "@playwright/test";

// Mocked API (e2e/stub-api.mjs), synthetic user. The real-sandbox run is a manual
// Playwright MCP session whose screenshots are attached to the PR.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;

test.beforeEach(async ({ request }) => {
  await request.get(`${STUB}/__test/reset`);
});

async function signIn(page: Page, email = "sandbox@example.com", password = "correct horse battery staple") {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("signed-out visitors are sent to /login from protected pages", async ({ page }) => {
  for (const path of ["/accounts", "/connect"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login$/);
  }
});

test("login form is password-manager friendly and pastes work", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByLabel("Email")).toHaveAttribute("autocomplete", "username");
  await expect(page.getByLabel("Password")).toHaveAttribute("autocomplete", "current-password");
  await expect(page.getByLabel("Password")).toHaveAttribute("type", "password");
});

test("bad credentials: one generic message, password cleared", async ({ page }) => {
  await signIn(page, "nobody@example.com", "wrong");
  await expect(page.locator("#login-error")).toHaveText(/don't match/);
  await expect(page.getByLabel("Password")).toHaveValue("");
  await expect(page).toHaveURL(/\/login$/);
});

test("rate limit and outage have their own messages", async ({ page }) => {
  await signIn(page, "limited@example.com", "x");
  await expect(page.locator("#login-error")).toHaveText(/too many/i);
  await signIn(page, "down@example.com", "x");
  await expect(page.locator("#login-error")).toHaveText(/unavailable/i);
});

test("login → onboarding → connect → syncing → synced → logout; nothing stored in web storage", async ({ page }) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/accounts$/);
  await expect(page.getByTestId("session-email")).toHaveText("sandbox@example.com");

  // Onboarding: explainer + one call to action.
  const onboarding = page.getByTestId("onboarding");
  await expect(onboarding.getByText("You sign in at your bank, not here.")).toBeVisible();
  await expect(onboarding.getByText("Cellar never sees your bank password.")).toBeVisible();
  await onboarding.getByRole("link", { name: "Connect a bank" }).click();

  // Picker → mock bank → callback landing.
  await expect(page.getByRole("heading", { name: "Connect a bank" })).toBeVisible();
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page).toHaveURL(/\/accounts\?linked=success/);
  await expect(page.getByTestId("sync-status")).toContainText("Connected, importing your history");
  await expect(page.getByRole("list", { name: "Connected banks" })).toContainText("Importing your history");
  // The mock finishes its import after ~4s; the poller picks it up.
  await expect(page.getByRole("list", { name: "Connected banks" })).toContainText("Last synced", { timeout: 15_000 });

  // Never keep session or data in web storage (Frontend rule 3).
  const storage = await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }));
  expect(storage).toEqual({ local: 0, session: 0 });
  expect(await page.evaluate(() => document.cookie)).not.toContain("pane_session");

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/accounts");
  await expect(page).toHaveURL(/\/login$/);
});

test("logout failure: error shown, user stays on /accounts", async ({ page, request }) => {
  await request.get(`${STUB}/__test/reset?logout=500`);
  await signIn(page);
  await expect(page).toHaveURL(/\/accounts$/);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Couldn't sign you out. Try again." })).toBeVisible();
  await expect(page).toHaveURL(/\/accounts$/);
});

test("linking a second bank keeps showing the import until the NEW connection has synced", async ({ page, request }) => {
  // One bank is already synced; the new one takes ~9s. The first poll (3s) must not end the import.
  await request.get(`${STUB}/__test/reset?seed=synced&delay=9000`);
  await signIn(page);
  // Wait for the login to land before navigating, or the goto aborts the login request.
  await expect(page).toHaveURL(/\/accounts$/);
  await page.goto("/connect");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page).toHaveURL(/\/accounts\?linked=success/);
  const status = page.getByTestId("sync-status");
  await expect(status).toContainText("We're importing your accounts and transactions now");
  await page.waitForTimeout(4_500); // past the first poll
  await expect(status).toBeVisible();
  await expect(status).not.toContainText("Import finished");
  await expect(status).toContainText("We're importing your accounts and transactions now");
  // Once the new connection syncs, the import ends.
  await expect(status).toBeHidden({ timeout: 15_000 });
  await expect(page.getByRole("list", { name: "Connected banks" })).not.toContainText("Importing your history");
});

test("cancelled bank link shows the cancel message and a way back", async ({ page, request }) => {
  await request.get(`${STUB}/__test/reset?next=cancel`);
  await signIn(page);
  // Wait for the login to land before navigating, or the goto aborts the login request.
  await expect(page).toHaveURL(/\/accounts$/);
  await page.goto("/connect");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page).toHaveURL(/linked=error&kind=cancelled/);
  await expect(page.getByRole("status")).toContainText("Bank link cancelled");
  await expect(page.getByRole("link", { name: "Try again" })).toHaveAttribute("href", "/connect");
});
