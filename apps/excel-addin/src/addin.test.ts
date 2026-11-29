import test from "node:test";
import assert from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { acceptDialogMessage, parsePairingCode } from "./protocol.ts";
import { checkRequirements } from "./host.ts";
import { ACCOUNT_COLUMNS, historyFor, joinBalances, planUpsert, toMatrix } from "./model.ts";
import { clearToken, loadToken, saveToken } from "./token-store.ts";
import { ApiError, buildTransactionQuery, createClient } from "./api.ts";
import { renderManifest } from "../scripts/build-manifest.mjs";

const ORIGIN = "https://pane.example.test";

// --- T-CLIENT-4: the task pane drops a dialog message whose origin is not APP_ORIGIN ---
test("dialog message from our origin with a valid code is accepted", () => {
  assert.strictEqual(acceptDialogMessage({ origin: ORIGIN, message: "abcd234efg" }, ORIGIN), "ABCD234EFG".replaceAll("O", "0"));
});
test("dialog message from any other origin is dropped, even with a valid code", () => {
  for (const origin of ["https://evil.example", "http://pane.example.test", `${ORIGIN}.evil.example`, "null", undefined, ORIGIN + "/"]) {
    assert.strictEqual(acceptDialogMessage({ origin, message: "ABCD234EFG" }, ORIGIN), null, String(origin));
  }
});
test("a malformed code is rejected", () => {
  for (const m of ["", "short", "ABCD234EFGH", "ABCD234EF!", 42, null, { code: "ABCD234EFG" }]) {
    assert.strictEqual(parsePairingCode(m), null);
    assert.strictEqual(acceptDialogMessage({ origin: ORIGIN, message: m }, ORIGIN), null);
  }
});

// --- requirement sets ---
test("requirement check names what is missing and degrades with a clear message", () => {
  assert.deepStrictEqual(checkRequirements({ isSetSupported: () => true }), { ok: true });
  const r = checkRequirements({ isSetSupported: (n) => n !== "DialogOrigin" });
  assert.ok(!r.ok && r.missing.join() === "DialogOrigin 1.1" && /does not support/.test(r.message));
  assert.ok(!checkRequirements(undefined).ok);
  assert.ok(!checkRequirements({ isSetSupported: () => { throw new Error("x"); } }).ok);
});

// T-CLIENT-2 on the written workbook, and the PRI-638 upsert tests: writer.test.ts.
test("accounts join balances and write numbers as numbers", () => {
  const m = toMatrix(ACCOUNT_COLUMNS, joinBalances([{ id: "a1", name: "=1+1" }], [{ accountId: "a1", current: 10.5, available: null, pulledAt: "2026-09-01T00:00:00Z" }]));
  const cur = ACCOUNT_COLUMNS.findIndex((c) => c.header === "Current balance");
  assert.strictEqual(m[0]![cur], 10.5);
  assert.strictEqual(m[0]![cur + 1], "");
});

// --- token store ---
test("token store round-trips, rejects wrong shape and expired tokens", () => {
  const mem = new Map<string, string>();
  const s = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const tok = "pane_sst_" + "A".repeat(43);
  saveToken(s, { token: tok, expiresAt: future });
  assert.strictEqual(loadToken(s)?.token, tok);
  saveToken(s, { token: tok, expiresAt: new Date(Date.now() - 86_400_000).toISOString() }); // a day, not a second: the CI clock steps (PRI-740)
  assert.strictEqual(loadToken(s), null);
  saveToken(s, { token: "nope", expiresAt: future });
  assert.strictEqual(loadToken(s), null);
  saveToken(s, { token: tok, expiresAt: future });
  clearToken(s);
  assert.strictEqual(loadToken(s), null);
});

// --- API client ---
test("client maps statuses to failures without leaking bodies", async () => {
  for (const [status, failure] of [[401, "invalid_code"], [409, "token_limit"], [429, "rate_limited"], [426, "update_required"], [503, "unavailable"]] as const) {
    const c = createClient(ORIGIN, "0.1.0", (async () => new Response("secret body", { status })) as unknown as typeof fetch);
    await assert.rejects(c.exchange("code"), (e: unknown) => e instanceof ApiError && e.failure === failure && !/secret/.test(e.message));
  }
});
test("exchange and revoke send no credentials, only to our origin", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ token: "pane_sst_x", expiresAt: "2027-01-01T00:00:00Z" }), { status: 200 });
  }) as unknown as typeof fetch;
  const c = createClient(ORIGIN, "0.1.0", fake);
  assert.deepStrictEqual(await c.exchange("code"), { token: "pane_sst_x", expiresAt: "2027-01-01T00:00:00Z" });
  assert.strictEqual(await c.revoke("pane_sst_x"), true);
  assert.strictEqual(seen.length, 2);
  assert.ok(seen.every((s) => s.url.startsWith(ORIGIN + "/export/v1/") && s.init.credentials === "omit"));
  assert.strictEqual((seen[1]!.init.headers as Record<string, string>).authorization, "Bearer pane_sst_x");
});
test("revoke reports whether the server was told: ok and 401 yes; a server error or a network failure no", async () => {
  const reply = (status: number) => createClient(ORIGIN, "0.1.0", (async () => new Response("{}", { status })) as unknown as typeof fetch);
  assert.strictEqual(await reply(200).revoke("t"), true);
  assert.strictEqual(await reply(401).revoke("t"), true);
  assert.strictEqual(await reply(500).revoke("t"), false);
  const down = createClient(ORIGIN, "0.1.0", (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch);
  assert.strictEqual(await down.revoke("t"), false);
});
// --- manifest ---
test("manifest is the pinned XML format and only renders for a bare https origin", () => {
  const tpl = readFileSync(new URL("../manifest.template.xml", import.meta.url), "utf8");
  assert.match(tpl, /xsi:type="TaskPaneApp"/);
  assert.match(tpl, /VersionOverridesV1_0/);
  assert.doesNotMatch(tpl, /"MailApp"|"unifiedManifest|"developer"/);
  const out = renderManifest(tpl, ORIGIN);
  assert.doesNotMatch(out, /\{\{/);
  assert.match(out, new RegExp(`SourceLocation DefaultValue="${ORIGIN}/addin/excel/taskpane"`));
  assert.throws(() => renderManifest(tpl, "http://pane.example.test"));
  assert.throws(() => renderManifest(tpl, `${ORIGIN}/path`));
  const wrapped = renderManifest(tpl, ORIGIN, { wrappedTest: true });
  assert.equal(wrapped.match(/taskpane\?keystore=wrapped"/g)?.length, 2);
  assert.doesNotMatch(out, /keystore/);
  const hosts = new Set([...out.matchAll(/https?:\/\/[^/"\s]+/g)].map((m) => m[0]).filter((h) => !/schemas\.microsoft\.com|w3\.org/.test(h)));
  assert.deepStrictEqual([...hosts], [ORIGIN]);
});

test("PRI-1722 manifest: a long-lived shared runtime on the task pane URL, SharedRuntime 1.1 required, version 0.2.0.0", () => {
  const out = renderManifest(readFileSync(new URL("../manifest.template.xml", import.meta.url), "utf8"), ORIGIN);
  const runtime = out.match(/<Runtimes>\s*<Runtime resid="([^"]+)" lifetime="long"\s*\/>\s*<\/Runtimes>/);
  assert.ok(runtime, "Runtimes holds one long-lived Runtime");
  // The runtime is the task pane page: the same resid as the button's task pane action.
  const action = out.match(/<Action xsi:type="ShowTaskpane">([\s\S]*?)<\/Action>/);
  assert.ok(action, "ShowTaskpane action present");
  assert.doesNotMatch(action[1], /<TaskpaneId>/i, "no TaskpaneId under a long-lived runtime");
  assert.match(action[1], new RegExp(`<SourceLocation resid="${runtime[1]}"`));
  assert.match(out, new RegExp(`<bt:Url id="${runtime[1]}" DefaultValue="${ORIGIN}/addin/excel/taskpane"`));
  const base = out.slice(out.indexOf("<Requirements>"), out.indexOf("<DefaultSettings>"));
  assert.match(base, /<Set Name="SharedRuntime" MinVersion="1\.1"\/>/, "SharedRuntime 1.1 in the base Requirements");
  assert.doesNotMatch(out.slice(out.indexOf("<VersionOverrides")), /SharedRuntime/, "not in VersionOverrides");
  assert.match(out, /<Version>0\.2\.0\.0<\/Version>/);
});

// --- T-CLIENT-1 and T-CLIENT-5: static scans of the add-in sources (and the web pages that host them) ---
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "node_modules" || n === ".next" ? [] : sources(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.ts$/.test(n) ? [p] : [];
  });
}
const HERE = new URL(".", import.meta.url).pathname;
const addinFiles = [...sources(HERE), ...sources(join(HERE, "../../web/src/app/addin")), ...sources(join(HERE, "../../web/src/components/addin"))];

test("T-CLIENT-1: the token is never written into the workbook", () => {
  for (const f of addinFiles) {
    if (f.endsWith("/picker-store.ts")) continue; // the one audited exception, pinned by the next test (PRI-641)
    const s = readFileSync(f, "utf8");
    assert.doesNotMatch(s, /document\.settings|customXmlParts|\.settings\.set|names\.add|sessionStorage|indexedDB/, f);
  }
});
test("PRI-641: the only workbook-settings access stores account IDs under one key and never touches the token", () => {
  const s = readFileSync(join(HERE, "picker-store.ts"), "utf8");
  assert.doesNotMatch(s, /token|localStorage|customXmlParts|names\.add|indexedDB|sessionStorage/i);
  assert.strictEqual(s.match(/\.settings\b/g)?.length, 1); // one accessor for load and save
  assert.match(s, /loadSelection|saveSelection/);
});
test("T-CLIENT-2: no formula API is called", () => {
  for (const f of addinFiles) assert.doesNotMatch(readFileSync(f, "utf8"), /\.formulas\b|formulasLocal|\.setFormula/, f);
});
// PRI-1722: an automatic fill must not move the user's cursor or switch their sheet. Writes go to ranges by index.
test("no add-in source calls activate() or select()", () => {
  const files = [...addinFiles, ...sources(join(HERE, "../../web/src/lib/addin"))];
  assert.ok(files.length > 10);
  for (const f of files) assert.doesNotMatch(readFileSync(f, "utf8"), /\b(activate|select)\s*\(/, f);
});

test("T-CLIENT-5: no network call goes anywhere but our origin; Office.js is the only other origin", () => {
  for (const f of addinFiles) {
    const s = readFileSync(f, "utf8");
    assert.doesNotMatch(s, /XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts/, f);
    for (const m of s.matchAll(/https?:\/\/[^\s"'`)]+/g)) {
      assert.match(m[0], /^https:\/\/appsforoffice\.microsoft\.com\/lib\/1\/hosted\/office\.js$|^https:\/\/pane\.example|^https?:\/\/(localhost|127\.0\.0\.1)/, `${f}: ${m[0]}`);
    }
    for (const m of s.matchAll(/\bfetch\s*\(([^)]*)\)/g)) assert.doesNotMatch(m[1]!, /https?:\/\//, `${f}: fetch to a literal URL`);
  }
});

// --- PRI-271: a default Refresh reads all of Pane's history, so blank From/To send no date params ---
test("blank From and To send no from/to param; filled ones are sent", () => {
  assert.deepStrictEqual(buildTransactionQuery("", ""), {});
  assert.deepStrictEqual(buildTransactionQuery("2026-01-01", "2026-02-01", "a1"), { from: "2026-01-01", to: "2026-02-01", accountId: "a1" });
});

test("PRI-831: no add-in code can reach a plaintext export route", () => {
  for (const f of addinFiles) assert.doesNotMatch(readFileSync(f, "utf8"), /export\/v1\/(accounts|balances|transactions)/, f);
});

test("the task pane no longer defaults From to a rolling window", () => {
  const src = readFileSync(new URL("../../web/src/components/addin/taskpane.tsx", import.meta.url), "utf8");
  assert.match(src, /\[from, setFrom\] = useState\(""\)/);
  assert.doesNotMatch(src, /86_400_000/);
});

// --- PRI-292: Balance History upserts by Balance ID ---
test("joinBalances takes the latest balance per account from the history", () => {
  const rows = joinBalances([{ id: "a1" }], [
    { balanceId: "b2", accountId: "a1", pulledAt: "2026-09-02T00:00:00Z", current: 2 },
    { balanceId: "b1", accountId: "a1", pulledAt: "2026-09-01T00:00:00Z", current: 1 },
  ]);
  assert.strictEqual(rows[0]!.current, 2);
  assert.strictEqual(rows[0]!.asOf, "2026-09-02T00:00:00Z");
});
test("historyFor keeps only the chosen accounts", () => {
  assert.deepStrictEqual(historyFor([{ id: "a1" }], [{ accountId: "a1", balanceId: "x" }, { accountId: "a2", balanceId: "y" }]).map((r) => r.balanceId), ["x"]);
});
test("planUpsert updates known IDs, appends new ones and never duplicates", () => {
  const plan = planUpsert(["b1", "b2"], [["b2", "n"], ["b3", "n"], ["b3", "m"]]);
  assert.deepStrictEqual(plan.updates, [[1, ["b2", "n"]]]);
  assert.deepStrictEqual(plan.appends, [["b3", "m"]]);
});

// --- PRI-641: nested account picker ---
import { accountLabel, accountTypeLabel, groupAccounts, groupHeading, groupState, loadSelection, reconcileSelection, saveSelection, toStored, toggleAccount, toggleGroup } from "./picker.ts";

const ROWS = [
  { id: "a1", connectionId: "c1", institutionName: "Mikomo Bank", accountType: "CHECKING", name: "Personal Checking", mask: "8282" },
  { id: "a2", connectionId: "c1", institutionName: "Mikomo Bank", accountType: "IRA", name: "", mask: "1234" },
  { id: "a3", connectionId: "c2", institutionName: "Mikomo Bank", accountType: "SAVINGS", name: null, mask: null },
];

test("picker: one group per connection, not per institution name; labels drop the institution", () => {
  const groups = groupAccounts(ROWS);
  assert.deepStrictEqual(groups.map((g) => [g.connectionId, g.institution, g.accounts.map((a) => a.label)]), [
    ["c1", "Mikomo Bank", ["Personal Checking ••8282", "IRA ••1234"]],
    ["c2", "Mikomo Bank", ["Savings"]],
  ]);
  assert.strictEqual(accountLabel({ id: "x" }), "Account");
});

test("D1: the label drops a leading institution or provider token and shows the last 4 digits of the mask", () => {
  const bank = { institutionName: "Mikomo Bank" };
  assert.strictEqual(accountLabel({ ...bank, name: "mikomo TRADITIONAL IRA", mask: "x1234" }), "TRADITIONAL IRA ••1234");
  assert.strictEqual(accountLabel({ ...bank, name: "Mikomo Bank Personal Checking", mask: "00008282" }), "Personal Checking ••8282");
  assert.strictEqual(accountLabel({ ...bank, name: "MIKOMO - Savings", mask: "" }), "Savings");
  assert.strictEqual(accountLabel({ institutionName: "Some Bank", provider: "mikomo", name: "mikomo Brokerage", mask: "9" }), "Brokerage ••9");
  assert.strictEqual(accountLabel({ ...bank, name: "Rainy Day Fund", mask: "ending" }), "Rainy Day Fund"); // no digits, no suffix
  assert.strictEqual(accountLabel({ ...bank, name: "Mikomo Bank", accountType: "SAVINGS", mask: "1111" }), "Savings ••1111"); // nothing left: the type
  assert.strictEqual(accountLabel({ ...bank, name: "Mikomosa Checking" }), "Mikomosa Checking"); // a prefix of a longer word is not a token
});

test("D2: account types read as words; unknown types are title-cased", () => {
  const t = (accountType: string) => accountTypeLabel(accountType);
  assert.deepStrictEqual(["CHECKING", "SAVINGS", "CREDITCARD", "MORTGAGE", "401K", "IRA", "BROKERAGEPRODUCT", "BROKERAGE"].map(t), ["Checking", "Savings", "Credit card", "Mortgage", "401k", "IRA", "Brokerage", "Brokerage"]);
  assert.strictEqual(t("MONEY_MARKET"), "Money Market");
  assert.strictEqual(t("annuity"), "Annuity");
  assert.strictEqual(accountLabel({ accountType: "STUDENT_LOAN", name: "" }), "Student Loan");
});

test("picker: group state is all / none / mixed and the heading counts the selection", () => {
  const [g] = groupAccounts(ROWS);
  assert.strictEqual(groupState(g!, new Set(["a1", "a2"])), "all");
  assert.strictEqual(groupState(g!, new Set(["a3"])), "none");
  assert.strictEqual(groupState(g!, new Set(["a2", "a3"])), "mixed");
  assert.strictEqual(groupHeading(g!, new Set(["a2"])), "Mikomo Bank (1 of 2)");
});

test("picker: header click goes checked → none, unchecked or mixed → all; other groups untouched", () => {
  const [g] = groupAccounts(ROWS);
  assert.deepStrictEqual([...toggleGroup(g!, new Set(["a1", "a2", "a3"]))], ["a3"]);
  assert.deepStrictEqual([...toggleGroup(g!, new Set(["a3"]))].sort(), ["a1", "a2", "a3"]);
  assert.deepStrictEqual([...toggleGroup(g!, new Set(["a1"]))].sort(), ["a1", "a2"]);
  const one = toggleAccount("a1", new Set(["a1", "a2"]));
  assert.strictEqual(groupState(g!, one), "mixed");
  assert.strictEqual(groupState(g!, toggleAccount("a1", one)), "all");
});

test("picker: persistence keeps unticked accounts unticked and ticks new accounts by default", () => {
  assert.deepStrictEqual([...reconcileSelection(null, ["a1", "a2"])], ["a1", "a2"]);
  const stored = toStored(new Set(["a1"]), ["a1", "a2"]);
  assert.deepStrictEqual([...reconcileSelection(stored, ["a1", "a2", "a9"])].sort(), ["a1", "a9"]);
  assert.deepStrictEqual([...reconcileSelection(stored, ["a2"])], []); // a1 vanished; a2 stays unticked
});

test("picker: the settings bag round-trips account IDs only and tolerates junk", () => {
  const bag = new Map<string, unknown>();
  const settings = { get: (k: string) => bag.get(k), set: (k: string, v: unknown) => void bag.set(k, v), saveAsync: () => bag.set("saved", true) };
  assert.strictEqual(loadSelection(settings), null);
  saveSelection(settings, toStored(new Set(["a1"]), ["a1", "a2"]));
  assert.deepStrictEqual(loadSelection(settings), { selected: ["a1"], known: ["a1", "a2"] });
  assert.strictEqual(bag.get("saved"), true);
  assert.ok(!JSON.stringify([...bag.values()]).match(/Mikomo|8282/));
  bag.set("pane.accountSelection", { selected: [1], known: [] });
  assert.strictEqual(loadSelection(settings), null);
});
