import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// SECURITY.md §15: "cannot open" may appear only on a page that also carries the four-point caveat.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;
const PASSWORD = "correct horse battery staple";
const LIMITS = ["New data, and the bank token.", "The app we serve.", "Your spreadsheet is yours.", "Not quantum-resistant yet."];

async function expectLimits(page: import("@playwright/test").Page) {
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole("heading", { name: "What Cellar protects, and what it doesn't" })).toBeVisible();
  for (const l of LIMITS) await expect(page.getByText(l, { exact: true })).toBeVisible();
}

test("/privacy shows the four limits when signed out", async ({ page }) => {
  await page.goto("/privacy");
  await expectLimits(page);
});

test("/privacy shows the four limits when signed in, with no redirect", async ({ page, request }) => {
  await request.get(`${STUB}/__test/reset?seed=1`);
  await page.goto("/login");
  await page.getByLabel("Email").fill("sandbox@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/accounts$/);
  await page.goto("/privacy");
  await expectLimits(page);
});

test("only the landing page, /privacy and their shared component say the server cannot open records", () => {
  const src = join(process.cwd(), "src");
  const allowed = new Set(["app/page.tsx", "app/privacy/page.tsx", "components/privacy-limits.tsx"]);
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(tsx?|mdx?)$/.test(n) && !/\.test\./.test(n)) files.push(p);
    }
  };
  walk(join(src, "app"));
  walk(join(src, "components"));
  const offenders = files
    .filter((f) => !allowed.has(relative(src, f)))
    .filter((f) => /can(?:not|'t|&apos;t|’t) open/i.test(readFileSync(f, "utf8")));
  expect(offenders.map((f) => relative(src, f))).toEqual([]);
});
