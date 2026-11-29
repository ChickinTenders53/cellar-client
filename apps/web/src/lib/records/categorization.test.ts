// Categorization writes (PRI-965): the application order, sealing in the browser, ifSeq and key-version refusals,
// tombstones, and the rule that an override is written only from a user action. Synthetic data only; no wall clock.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createRecordCache } from "./cache.ts";
import { inApplyOrder, nextPriority, reorder, upsertCategories, validCategory, writeReorder } from "./category-writes.ts";
import type { Category, Override, Transaction } from "./models.ts";
import { categorize } from "./search.ts";
import { clearTransactionCategory, deleteCategoryAndOverrides, setTransactionCategory } from "./user-actions.ts";
import { needsReload, writeErrorMessage } from "./write-messages.ts";
import { WriteError } from "./write-api.ts";
import { world } from "./records-world.ts";
import { uuid } from "../../../e2e/sealed-fixtures.mjs";

const TX_FARMERS = uuid(1);
const TX_COFFEE = uuid(2);
const TX_PAYROLL = uuid(3);
const GROCERIES = uuid(101);
const COFFEE = uuid(102);

const tx = (id: string, description: string): Transaction => ({ id, seq: "1", accountId: null, status: null, providerTxId: null, amount: -1, currency: null, postedAt: null, transactedAt: null, description, merchant: null });
const cat = (id: string, name: string, pattern: string, priority: number | null, seq = "1"): Category => ({ id, seq, name, pattern, caseSensitive: false, priority });
const ovr = (transactionId: string, categoryId: string | null, seq = "5"): Override => ({ transactionId, seq, categoryId });

test("application order: an override wins, null means uncategorized, a missing category falls back to the rules", () => {
  const cats = [cat("c-shop", "Shopping", "shop", 1), cat("c-gift", "Gifts", "gift", 2)];
  const rows = [tx("t1", "corner shop"), tx("t2", "corner shop"), tx("t3", "corner shop"), tx("t4", "corner shop")];
  const out = categorize(rows, cats, [ovr("t1", "c-gift"), ovr("t2", null), ovr("t3", "c-deleted")]);
  assert.deepEqual(out.map((r) => [r.category, r.overridden]), [["Gifts", true], [null, true], ["Shopping", false], ["Shopping", false]]);
  assert.equal(categorize([tx("t9", "nothing")], cats, [])[0]!.category, null, "rules only, as before");
});

test("an override to a category with no usable name or pattern is ignored", () => {
  const broken = { ...cat("c1", "x", "y", 1), name: null } as Category;
  assert.equal(categorize([tx("t1", "y")], [broken], [ovr("t1", "c1")])[0]!.overridden, false);
});

test("the cache reads priority from the sealed record and applies overrides and tombstones", async () => {
  const w = await world();
  const cache = createRecordCache(w.fetchFn, () => 0);
  const first = await cache.load(w.unlocked);
  assert.deepEqual(first.categories.map((c) => [c.name, c.priority]), [["Groceries", 10], ["Coffee", 20]]);
  assert.deepEqual(first.overrides, []);

  const target = { unlocked: w.unlocked, tskVersion: 1 };
  await setTransactionCategory(w.fetchFn, target, TX_PAYROLL, GROCERIES, undefined);
  await setTransactionCategory(w.fetchFn, target, TX_COFFEE, null, undefined);
  const second = await cache.load(w.unlocked);
  assert.deepEqual(second.overrides.map((o) => [o.transactionId, o.categoryId]).sort(), [[TX_COFFEE, null], [TX_PAYROLL, GROCERIES]].sort());
  const rows = categorize(second.transactions, second.categories, second.overrides);
  assert.equal(rows.find((r) => r.id === TX_PAYROLL)!.category, "Groceries");
  assert.equal(rows.find((r) => r.id === TX_COFFEE)!.category, null, "the coffee rule is overridden to uncategorized");
  assert.equal(rows.find((r) => r.id === TX_FARMERS)!.category, "Groceries", "an untouched transaction still follows the rules");

  await clearTransactionCategory(w.fetchFn, TX_COFFEE);
  const third = await cache.load(w.unlocked);
  assert.deepEqual(third.overrides.map((o) => o.transactionId), [TX_PAYROLL], "the tombstone removes the cleared override");
  assert.equal(categorize(third.transactions, third.categories, third.overrides).find((r) => r.id === TX_COFFEE)!.category, "Coffee");

  // A later refresh asks for tombstones after the cursor it has, not from the start of the table.
  const before = w.calls.length;
  await cache.load(w.unlocked);
  const tombCalls = w.calls.slice(before).filter((q) => q.includes("table=tombstones"));
  assert.equal(tombCalls.length, 1);
  assert.ok(!tombCalls[0]!.includes("after=0&"), `tombstones read from the cursor, got ${tombCalls[0]}`);
});

test("a reorder that changes more than 100 rules is refused before anything is written", async () => {
  const w = await world();
  const target = { unlocked: w.unlocked, tskVersion: 1 };
  const many = Array.from({ length: 101 }, (_, i) => cat(uuid(1000 + i), `C${i}`, `p${i}`, 200 - i, String(i + 1)));
  const changes = many.map((c, i) => ({ category: c, priority: 300 + i }));
  const before = w.writes.length;
  await assert.rejects(writeReorder(w.fetchFn, target, changes), (e) => e instanceof WriteError && e.kind === "too_many_changes");
  assert.equal(w.writes.length, before, "nothing was posted");
  assert.equal(needsReload("too_many_changes"), false);
  assert.match(writeErrorMessage(new WriteError("too_many_changes")), /Nothing was changed/);
});

test("a rule is sealed in the browser: the server stores ciphertext and the cache reads name, pattern and priority back", async () => {
  const w = await world();
  const target = { unlocked: w.unlocked, tskVersion: 1 };
  const id = uuid(500);
  const [row] = await upsertCategories(w.fetchFn, target, [{ id, input: { name: "Subscriptions", pattern: "streamly", caseSensitive: true }, priority: -3, ifSeq: null }]);
  const body = JSON.stringify(w.writes);
  assert.ok(!/Subscriptions|streamly/i.test(body), "no name or pattern in the request");
  assert.ok(!body.includes("priority"), "no priority in the request");
  assert.deepEqual(Object.keys((w.writes[0]!.body as { rows: object[] }).rows[0]!).sort(), ["id", "ifSeq", "sealed"]);
  const snap = await createRecordCache(w.fetchFn, () => 0).load(w.unlocked);
  const got = snap.categories.find((c) => c.id === id)!;
  assert.deepEqual([got.name, got.pattern, got.caseSensitive, got.priority, got.seq], ["Subscriptions", "streamly", true, -3, row!.seq]);
});

test("a stale write is refused, writes nothing, and the re-read shows the newer value", async () => {
  const w = await world();
  const target = { unlocked: w.unlocked, tskVersion: 1 };
  const cache = createRecordCache(w.fetchFn, () => 0);
  const before = (await cache.load(w.unlocked)).categories.find((c) => c.id === COFFEE)!;
  // Another device renames the rule after this tab read it.
  w.store.touch("categories", COFFEE, { name: "Cafes", pattern: "coffee", case_sensitive: false, priority: 20 });
  const posts = w.writes.length;
  await assert.rejects(
    upsertCategories(w.fetchFn, target, [{ id: COFFEE, input: { name: "My Coffee", pattern: "coffee", caseSensitive: false }, priority: 20, ifSeq: before.seq }]),
    (e) => e instanceof WriteError && e.kind === "stale" && e.id === COFFEE,
  );
  assert.equal(w.writes.length, posts + 1, "exactly one attempt: no automatic retry with the same box");
  const after = (await cache.load(w.unlocked, { force: true })).categories.find((c) => c.id === COFFEE)!;
  assert.equal(after.name, "Cafes", "the newer value is what the user sees");
  assert.equal(needsReload("stale"), true);
  assert.match(writeErrorMessage(new WriteError("stale")), /changed somewhere else/);
  // Creating over an id that exists is stale too.
  await assert.rejects(upsertCategories(w.fetchFn, target, [{ id: COFFEE, input: { name: "X", pattern: "x", caseSensitive: false }, priority: 0, ifSeq: null }]), (e) => e instanceof WriteError && e.kind === "stale");
});

test("a stale override write is refused the same way", async () => {
  const w = await world();
  const target = { unlocked: w.unlocked, tskVersion: 1 };
  await setTransactionCategory(w.fetchFn, target, TX_PAYROLL, GROCERIES, undefined);
  const mine = (await createRecordCache(w.fetchFn, () => 0).load(w.unlocked)).overrides[0]!;
  w.store.touch("overrides", TX_PAYROLL, { category_id: null });
  await assert.rejects(setTransactionCategory(w.fetchFn, target, TX_PAYROLL, COFFEE, mine), (e) => e instanceof WriteError && e.kind === "stale" && e.id === TX_PAYROLL);
});

test("a key the server no longer calls current is a version_mismatch, once, with nothing written", async () => {
  const w = await world();
  // The server's current key moves on (another tab rotated); this device still holds, and seals to, version 1.
  const keys = w.server.state.keys as Array<{ version: number; pub: Buffer; retired: boolean }>;
  keys.find((k) => !k.retired)!.retired = true;
  keys.push({ version: 2, pub: Buffer.alloc(32, 7), retired: false });
  const posts = w.writes.length;
  w.store.read("categories"); // seeds the fixture rules
  const rows = w.store.rows.categories.size;
  await assert.rejects(
    upsertCategories(w.fetchFn, { unlocked: w.unlocked, tskVersion: 1 }, [{ id: uuid(501), input: { name: "A", pattern: "a", caseSensitive: false }, priority: 0, ifSeq: null }]),
    (e) => e instanceof WriteError && e.kind === "version_mismatch",
  );
  assert.equal(w.writes.length, posts + 1, "one attempt, refused: no automatic retry with the same box");
  assert.equal(w.store.rows.categories.size, rows);
  assert.equal(needsReload("version_mismatch"), true);
  // A device that does not hold the version the server says is current never seals to an older one.
  await assert.rejects(
    upsertCategories(w.fetchFn, { unlocked: w.unlocked, tskVersion: 2 }, [{ id: uuid(502), input: { name: "A", pattern: "a", caseSensitive: false }, priority: 0, ifSeq: null }]),
    (e) => e instanceof WriteError && e.kind === "version_mismatch",
  );
  assert.equal(w.store.rows.categories.size, rows);
});

test("deleting a category also removes the overrides that point at it, best-effort", async () => {
  const w = await world();
  const target = { unlocked: w.unlocked, tskVersion: 1 };
  const cache = createRecordCache(w.fetchFn, () => 0);
  await setTransactionCategory(w.fetchFn, target, TX_PAYROLL, COFFEE, undefined);
  await setTransactionCategory(w.fetchFn, target, TX_FARMERS, GROCERIES, undefined);
  const snap = await cache.load(w.unlocked);
  assert.deepEqual(await deleteCategoryAndOverrides(w.fetchFn, COFFEE, snap.overrides), { cleanedUp: true });
  const after = await cache.load(w.unlocked);
  assert.deepEqual(after.categories.map((c) => c.id), [GROCERIES]);
  assert.deepEqual(after.overrides.map((o) => o.transactionId), [TX_FARMERS], "only the override that pointed at the deleted category went");

  // The second request failing is harmless: the dangling override is ignored and the rules apply.
  await setTransactionCategory(w.fetchFn, target, TX_PAYROLL, GROCERIES, undefined);
  const snap2 = await cache.load(w.unlocked);
  const failing = (input: string, init?: RequestInit) => (input.includes("overrides/delete") ? Promise.resolve(new Response("{}", { status: 500 })) : w.fetchFn(input, init));
  assert.deepEqual(await deleteCategoryAndOverrides(failing, GROCERIES, snap2.overrides), { cleanedUp: false });
  const last = await cache.load(w.unlocked);
  assert.deepEqual(last.categories, []);
  assert.equal(categorize(last.transactions, last.categories, last.overrides).every((r) => !r.overridden), true, "dangling overrides fall back to the rules");
});

test("validation: a rule needs a name and a pattern within the limits; reordering writes only what changed", () => {
  assert.equal(validCategory({ name: " ", pattern: "x", caseSensitive: false }), null);
  assert.equal(validCategory({ name: "n", pattern: "", caseSensitive: false }), null);
  assert.equal(validCategory({ name: "n".repeat(101), pattern: "x", caseSensitive: false }), null);
  assert.equal(validCategory({ name: "n", pattern: "p".repeat(201), caseSensitive: false }), null);
  assert.deepEqual(validCategory({ name: " Rent ", pattern: " landlord ", caseSensitive: true }), { name: "Rent", pattern: "landlord", caseSensitive: true });

  const cs = [cat("a", "A", "a", 3, "1"), cat("b", "B", "b", 2, "2"), cat("c", "C", "c", 1, "3")];
  assert.deepEqual(inApplyOrder(cs).map((c) => c.id), ["a", "b", "c"]);
  assert.deepEqual(reorder(cs, "c", "up").map((m) => [m.category.id, m.priority]), [["c", 2], ["b", 1]], "swap with the neighbour; a stays");
  assert.deepEqual(reorder(cs, "a", "up"), [], "the top rule cannot go up");
  const tied = [cat("a", "A", "a", 5, "1"), cat("b", "B", "b", 5, "2")];
  assert.deepEqual(reorder(tied, "b", "up").map((m) => [m.category.id, m.priority]), [["b", 2], ["a", 1]], "a tie becomes a strict order");
  assert.equal(nextPriority(cs), 0);
  assert.equal(nextPriority([]), 0);
});

// --- the security rule: an override is written only from an explicit user action on one transaction ---------

test("a full categorize, search and cache cycle with a planted rule writes nothing and posts nothing", async () => {
  const w = await world();
  // A planted rule that matches every transaction: the server can forge one, since a sealed box has no sender authenticity.
  w.store.touch("categories", uuid(600), { name: "Planted", pattern: " ", case_sensitive: false, priority: 999 });
  w.store.touch("categories", uuid(601), { name: "Everything", pattern: "a", case_sensitive: false, priority: 1000 });
  const before = w.writes.length;
  const cache = createRecordCache(w.fetchFn, () => 0);
  const snap = await cache.load(w.unlocked);
  const rows = categorize(snap.transactions, snap.categories, snap.overrides);
  assert.ok(rows.some((r) => r.category === "Everything"), "the planted rule does match");
  await cache.load(w.unlocked, { force: true });
  assert.equal(w.writes.length, before, "matching sent no write");
  assert.equal(w.store.rows.overrides.size, 0, "and created no override");
  // Reads are GETs on /v1/sealed only.
  assert.ok(w.calls.every((c) => c.startsWith("?table=")));
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sourceFiles(p) : /\.(ts|tsx)$/.test(n) && !/\.test\.ts$/.test(n) && !p.includes("/e2e/") ? [p] : [];
  });
}

test("the override writer module is imported by the user-action handlers only, and they by components only", () => {
  const root = new URL("../../", import.meta.url).pathname;
  const files = sourceFiles(root);
  const importers = (module: string) => files.filter((f) => new RegExp(`from\\s+["'][^"']*${module}(\\.ts)?["']`).test(readFileSync(f, "utf8"))).map((f) => f.slice(root.length));
  assert.deepEqual(importers("override-writes"), ["lib/records/user-actions.ts"]);
  assert.deepEqual(importers("user-actions").sort(), ["components/records/category-editor.tsx", "components/records/transactions-view.tsx"]);
  // Nothing that matches, counts or reads records is among them, and neither does the search or the cache reach the network for writes.
  for (const f of ["lib/records/search.ts", "lib/records/cache.ts", "lib/records/models.ts", "lib/records/history.ts"]) {
    const src = readFileSync(join(root, f), "utf8");
    assert.ok(!/write-api|override-writes|category-writes|user-actions|method:\s*"POST"/.test(src), `${f} must not write`);
  }
  // The handlers take a transaction or category id the user chose, never a match result or a count.
  const actions = readFileSync(join(root, "lib/records/user-actions.ts"), "utf8");
  const code = actions.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.ok(!/categorize|searchTransactions|matchCategory/.test(code));
});
