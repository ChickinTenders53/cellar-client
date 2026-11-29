import { test, expect } from "@playwright/test";

// Mocked API (e2e/stub-api.mjs), synthetic user and a stub token. Settings > Spreadsheet connections.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;
import { STUB_TOKEN as TOKEN } from "./stub-token.mjs";

async function signInToSettings(page: import("@playwright/test").Page, reset = "") {
  const res = await page.request.get(`${STUB}/__test/reset${reset}`);
  expect(res.ok()).toBe(true);
  await page.goto("/login");
  await page.getByLabel("Email").fill("sandbox@example.com");
  await page.getByLabel("Password").fill("correct horse battery staple");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/accounts$/);
  await page.goto("/settings");
}

test("empty state, then a Power Query token is shown once and listed with no secret", async ({ page }) => {
  await signInToSettings(page);
  await expect(page.getByText("No spreadsheet is connected")).toBeVisible();

  await page.getByRole("button", { name: "Create token" }).click();
  const reveal = page.getByTestId("reveal");
  await expect(reveal.getByLabel("Your Power Query token")).toHaveValue(TOKEN);
  await expect(reveal.getByText("only time Cellar shows this token")).toBeVisible();
  await expect(reveal.getByTestId("pane-origin")).toHaveText(/^http:\/\/127\.0\.0\.1:/);
  await expect(reveal.getByText("Basic", { exact: true })).toBeVisible();
  await expect(reveal.getByText("Private", { exact: true })).toBeVisible();

  // Listed by client, short id and times only: the token is not in the list, the URL or any browser storage.
  const row = page.getByTestId("spreadsheet-token");
  await expect(row).toContainText("Power Query");
  await expect(row).toContainText("Last used never");
  await expect(row).not.toContainText("pane_sst_");
  expect(page.url()).not.toContain("pane_sst_");
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
  expect(stored).not.toContain("pane_sst_");

  await reveal.getByRole("button", { name: /hide it/ }).click();
  await expect(page.getByTestId("reveal")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("pane_sst_")).toHaveCount(0);
  await expect(page.getByTestId("spreadsheet-token")).toHaveCount(1);
});

test("pairing codes for Sheets and LibreOffice; the client's exchange lists a token, which revokes in one click", async ({ page }) => {
  await signInToSettings(page);
  const exchange = async (client: string) => {
    await page.getByRole("button", { name: "Show pairing code" }).nth(client === "sheets" ? 0 : 1).click();
    const reveal = page.getByTestId("reveal");
    await expect(reveal).toContainText(client === "sheets" ? "Google Sheets pairing code" : "LibreOffice pairing code");
    await expect(reveal).toContainText("expires in 10 minutes");
    const code = await reveal.locator("input").inputValue();
    // What the add-on or extension does with the code. No cookie: the code is the credential.
    const res = await page.request.post(`${STUB}/export/v1/pair`, { headers: { origin: "http://sheets.invalid", "content-type": "application/json" }, data: { code } });
    expect(res.status()).toBe(200);
    return reveal;
  };
  await exchange("sheets");
  const lo = await exchange("libreoffice");
  await expect(lo).toContainText("master password");
  await page.reload();
  await expect(page.getByTestId("spreadsheet-token")).toHaveCount(2);

  await page.getByRole("button", { name: /^Revoke Google Sheets token/ }).click();
  await expect(page.getByTestId("spreadsheet-token")).toHaveCount(1);
  await expect(page.getByTestId("spreadsheet-token")).toContainText("LibreOffice");
});

test("a full token list and a disabled client each get their own message", async ({ page }) => {
  await signInToSettings(page, "?pairfail=token_limit");
  await page.getByRole("button", { name: "Create token" }).click();
  await expect(page.locator("p[role=alert]")).toContainText("already have 10 active tokens");
  await expect(page.getByTestId("reveal")).toHaveCount(0);

  await page.request.get(`${STUB}/__test/reset?pairfail=client_disabled`);
  await page.getByRole("button", { name: "Show pairing code" }).first().click();
  await expect(page.locator("p[role=alert]")).toContainText("isn't turned on");
});

test("the template downloads with strict headers and is a workbook, not data", async ({ page }) => {
  await signInToSettings(page);
  const res = await page.request.get("/downloads/cellar-power-query.xlsx");
  expect(res.status()).toBe(200);
  const body = await res.body();
  expect(body.subarray(0, 2).toString()).toBe("PK");
  expect(body.includes(Buffer.from("pane_sst_"))).toBe(false);
  expect(res.headers()["x-content-type-options"]).toBe("nosniff");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
});

test("signed-out visitors are sent to /login from Settings", async ({ page }) => {
  await page.goto("/settings");
  await expect(page).toHaveURL(/\/login$/);
});
