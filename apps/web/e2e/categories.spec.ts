import { test, expect, type Page } from "@playwright/test";
import { createKey, signIn } from "./keys-helpers";

// The category editor and per-transaction overrides (PRI-965). Mocked API (e2e/stub-api.mjs, with e2e/content-store.mjs
// standing in for the four categorization routes); synthetic sandbox-shaped data only. Rows are sealed in the browser.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;

async function ready(page: Page) {
  await page.request.get(`${STUB}/__test/reset?seed=1`);
  await signIn(page);
  await createKey(page);
  await page.goto("/transactions");
  await expect(page.getByTestId("transactions-table")).toBeVisible();
}

const row = (page: Page, text: string) => page.getByTestId("transactions-table").locator("tr", { hasText: text });
const categoryOf = (page: Page, text: string) => row(page, text).getByRole("combobox").locator("option:checked");

test("create a rule, see it applied, override one transaction, reload, and both persist", async ({ page, request }) => {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => m.type() === "error" && problems.push(`${m.text()} ${m.location().url}`));
  await ready(page);

  // The fixture rules apply: Streamly is uncategorized.
  await expect(page.getByTestId("category-row")).toHaveCount(2);
  await expect(categoryOf(page, "Streamly")).toHaveText("Uncategorized (rules)");

  // Create a rule. It is sealed in the browser: the request carries no name, pattern or priority.
  const posts: string[] = [];
  page.on("request", (r) => r.method() === "POST" && r.url().includes("/v1/categories/") && posts.push(r.postData() ?? ""));
  await page.getByLabel("Category name").fill("Subscriptions");
  await page.getByLabel("Text to match").fill("streaming");
  await page.getByRole("button", { name: "Add category" }).click();
  await expect(page.getByTestId("category-message")).toHaveText("Category added.");
  await expect(page.getByTestId("category-row")).toHaveCount(3);
  await expect(categoryOf(page, "Streamly")).toHaveText("Subscriptions (rule)");
  expect(posts).toHaveLength(1);
  expect(posts[0]).not.toMatch(/Subscriptions|streaming|priority/i);
  await page.screenshot({ path: "test-results/categories-rule.png", fullPage: true });

  // Override one transaction: Payroll gets Groceries by hand. Nothing else changes.
  const calls = async () => ((await (await request.get(`${STUB}/__test/content-calls`)).json()) as { calls: string[] }).calls;
  const beforeOverride = (await calls()).length;
  await row(page, "PAYROLL").getByRole("combobox").selectOption({ label: "Groceries" });
  await expect(categoryOf(page, "PAYROLL")).toHaveText("Groceries");
  expect((await calls()).slice(beforeOverride)).toEqual(["POST /v1/transactions/overrides/upsert"]);
  await expect(categoryOf(page, "Streamly")).toHaveText("Subscriptions (rule)");
  await page.screenshot({ path: "test-results/categories-override.png", fullPage: true });

  // Searching and filtering by category send nothing.
  const before = (await calls()).length;
  await page.getByLabel("Category", { exact: true }).selectOption("Groceries");
  await expect(page.getByTestId("transactions-count")).toHaveText("2 of 4 transactions");
  await page.getByLabel("Category", { exact: true }).selectOption("");
  expect((await calls()).length).toBe(before);

  // Reload: the rule and the override persist (read back from the server, opened in the browser).
  await page.reload();
  await expect(page.getByTestId("category-row")).toHaveCount(3);
  await expect(categoryOf(page, "Streamly")).toHaveText("Subscriptions (rule)");
  await expect(categoryOf(page, "PAYROLL")).toHaveText("Groceries");
  await page.getByLabel("Category", { exact: true }).selectOption("Groceries");
  await expect(page.getByTestId("transactions-count")).toHaveText("2 of 4 transactions");

  // Clear the override: Payroll follows the rules again (uncategorized).
  await page.getByLabel("Category", { exact: true }).selectOption("");
  await row(page, "PAYROLL").getByRole("combobox").selectOption({ label: "Use the rules" });
  await expect(categoryOf(page, "PAYROLL")).toHaveText("Uncategorized (rules)");
  await page.reload();
  await expect(categoryOf(page, "PAYROLL")).toHaveText("Uncategorized (rules)");
  expect(problems).toEqual([]);
});

test("reorder changes which rule wins, and deleting a category removes the overrides that pointed at it", async ({ page }) => {
  await ready(page);
  // Coffee (priority 20) is above Groceries (10). Move Groceries up: it now wins, but only where both match.
  await page.getByLabel("Category name").fill("Treats");
  await page.getByLabel("Text to match").fill("coffee");
  await page.getByRole("button", { name: "Add category" }).click();
  await expect(page.getByTestId("category-row")).toHaveCount(3);
  await expect(categoryOf(page, "Blue Bottle")).toHaveText("Coffee (rule)");
  await page.getByRole("button", { name: "Move Treats up" }).click();
  await page.getByRole("button", { name: "Move Treats up" }).click();
  await expect(categoryOf(page, "Blue Bottle")).toHaveText("Treats (rule)");

  // Hand-categorize Payroll as Treats, delete Treats: Payroll falls back to the rules.
  await row(page, "PAYROLL").getByRole("combobox").selectOption({ label: "Treats" });
  await expect(categoryOf(page, "PAYROLL")).toHaveText("Treats");
  await page.getByRole("button", { name: "Delete Treats" }).click();
  await page.getByRole("button", { name: "Confirm delete Treats" }).click();
  await expect(page.getByTestId("category-row")).toHaveCount(2);
  await expect(categoryOf(page, "Blue Bottle")).toHaveText("Coffee (rule)");
  await expect(categoryOf(page, "PAYROLL")).toHaveText("Uncategorized (rules)");
  await page.screenshot({ path: "test-results/categories-deleted.png", fullPage: true });
});

test("a rule changed on another device is refused as stale and the newer value is shown", async ({ page, request }) => {
  await ready(page);
  await page.getByRole("button", { name: "Edit Coffee" }).click();
  // The other device renames the rule first (the fixture rule id for Coffee).
  await request.get(`${STUB}/__test/touch-category?id=b0000102-0000-4000-8000-000000000000&name=Cafes&pattern=coffee&priority=20`);
  await page.getByLabel("Category name").fill("My Coffee");
  await page.getByRole("button", { name: "Save category" }).click();
  await expect(page.getByTestId("category-message")).toContainText("changed somewhere else");
  await expect(page.getByTestId("category-list")).toContainText("Cafes");
  await expect(page.getByTestId("category-list")).not.toContainText("My Coffee");
  await page.screenshot({ path: "test-results/categories-stale.png", fullPage: true });
});
