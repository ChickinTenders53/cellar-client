import test from "node:test";
import assert from "node:assert";
import { createClient, parseConnectionsSummary } from "./api.ts";
import { headerLines } from "./header-counts.ts";

const ORIGIN = "https://pane.example.test";
const json = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test("header renders the server numbers as-is, with the stale line only when there are stale accounts", () => {
  assert.deepStrictEqual(headerLines({ linkedAccounts: 5, staleAccounts: 2 }), [
    { key: "linked", text: "5 linked accounts" },
    { key: "stale", text: "2 accounts not refreshed recently" },
  ]);
  assert.deepStrictEqual(headerLines({ linkedAccounts: 1, staleAccounts: 1 }).map((l) => l.text), ["1 linked account", "1 account not refreshed recently"]);
  assert.deepStrictEqual(headerLines({ linkedAccounts: 3, staleAccounts: 0 }).map((l) => l.key), ["linked"]);
});

test("no summary renders no lines, so no number", () => {
  assert.deepStrictEqual(headerLines(null), []);
});

test("connectionsSummary maps the mocked summary and sends the bearer token, no cookies", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const fake = (async (url: string, init: RequestInit) => ((seen = { url, init }), new Response(JSON.stringify({ linked_accounts: 4, stale_accounts: 1 })))) as unknown as typeof fetch;
  assert.deepStrictEqual(await createClient(ORIGIN, "0.1.0", fake).connectionsSummary("tok"), { linkedAccounts: 4, staleAccounts: 1 });
  assert.strictEqual(seen!.url, `${ORIGIN}/export/v1/connections/summary`);
  assert.strictEqual(seen!.init.credentials, "omit");
  assert.strictEqual((seen!.init.headers as Record<string, string>).authorization, "Bearer tok");
});

test("error path: 401, 5xx, offline and malformed bodies all give null", async () => {
  for (const status of [401, 429, 500]) assert.strictEqual(await createClient(ORIGIN, "0.1.0", json(status, { linked_accounts: 9, stale_accounts: 9 })).connectionsSummary("t"), null, String(status));
  const down = (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
  assert.strictEqual(await createClient(ORIGIN, "0.1.0", down).connectionsSummary("t"), null);
  for (const body of [null, "x", [], {}, { linked_accounts: 1 }, { linked_accounts: "1", stale_accounts: 0 }, { linked_accounts: -1, stale_accounts: 0 }, { linked_accounts: 1.5, stale_accounts: 0 }]) {
    assert.strictEqual(parseConnectionsSummary(body), null, JSON.stringify(body));
  }
  const notJson = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
  assert.strictEqual(await createClient(ORIGIN, "0.1.0", notJson).connectionsSummary("t"), null);
});
