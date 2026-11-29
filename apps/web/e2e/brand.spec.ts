import { test, expect } from "@playwright/test";

// PRI-1739: the product is Cellar. Rendered title and visible text on the main routes must not say "Pane"
// (the source-level guard is tests/brand-guard.test.ts (repo root, monorepo-only)). Mocked API (e2e/stub-api.mjs), synthetic data only.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;
const PASSWORD = "correct horse battery staple";
const PANE = /\bPane\b/;

const SIGNED_OUT = ["/", "/login", "/privacy"];
const SIGNED_IN = ["/accounts", "/transactions", "/connections", "/settings", "/keys", "/addin/excel/taskpane"];

async function expectNoPane(page: import("@playwright/test").Page, route: string) {
  await page.goto(route);
  await page.waitForLoadState("networkidle");
  expect(await page.title(), `${route} title`).not.toMatch(PANE);
  const text = await page.evaluate(() => document.body.innerText);
  expect(text, `${route} body text`).not.toMatch(PANE);
}

test("signed-out pages say Cellar, never Pane", async ({ page, request }) => {
  await request.get(`${STUB}/__test/reset?seed=1`);
  for (const route of SIGNED_OUT) await expectNoPane(page, route);
});

test("signed-in pages say Cellar, never Pane", async ({ page, request }) => {
  await request.get(`${STUB}/__test/reset?seed=1`);
  await page.goto("/login");
  await page.getByLabel("Email").fill("sandbox@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/accounts$/);
  for (const route of SIGNED_IN) await expectNoPane(page, route);
});
