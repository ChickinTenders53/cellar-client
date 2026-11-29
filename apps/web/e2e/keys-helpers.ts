import { expect, type Page } from "@playwright/test";

export const PASSWORD = "correct horse battery staple";

export async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("sandbox@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/accounts$/);
}

/** Creates the tenant's key from /keys and returns the 12 recovery words. Ends on the unlocked screen. */
export async function createKey(page: Page): Promise<string[]> {
  await page.goto("/keys");
  await page.getByRole("button", { name: "Create my key" }).click();
  const words = await page.getByTestId("recovery-code").locator("li").allTextContents();
  expect(words).toHaveLength(12);
  await page.getByLabel(/Type word 12/).fill(words[11]!);
  await page.getByRole("button", { name: "I've saved it" }).click();
  await page.getByLabel("Confirm with your Cellar password").fill(PASSWORD);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByTestId("unlocked")).toBeVisible();
  return words;
}
