import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPortfolio, COLUMN_KEYS as K, accountColumnKey } from "./portfolio.ts";
import type { ApiRow } from "./model.ts";

// Sandbox-shaped: no purchasedPrice, no currentUnitPriceDate, holdingId on some positions only.
const TODAY = new Date(Date.UTC(2026, 10, 12));
const acct = (id: string, name: string, inst = "Mikomo", asOf = "2026-11-10T12:00:00Z"): ApiRow => ({ id, institutionName: inst, connectionId: inst, accountType: "INVESTMENT", name, asOf });
const hold = (id: string, accountId: string, o: Record<string, unknown>): ApiRow => ({ id, accountId, ...o });

const A1 = acct("a1", "Brokerage");
const A2 = acct("a2", "IRA");
const A3 = acct("a3", "401k", "Other Bank");
const A4 = acct("a4", "Other IRA", "Third Bank");

const sec = (p: ReturnType<typeof buildPortfolio>) => p.rows.filter((r) => r.kind === "security");
const find = (p: ReturnType<typeof buildPortfolio>, key: string) => p.rows.find((r) => r.key === key)!;

test("the same security in two accounts merges into one row, shares per account", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 10, marketValue: 2000, currentUnitPrice: 200 }), hold("h2", "a2", { symbol: "vti", units: 5, marketValue: 1000, currentUnitPrice: 200 })],
    [],
    [A1, A2],
  );
  assert.equal(sec(p).length, 1);
  const r = sec(p)[0]!;
  assert.equal(r.key, "TICKER:VTI");
  assert.equal(r.cells[accountColumnKey("a1")], 10);
  assert.equal(r.cells[accountColumnKey("a2")], 5);
  assert.equal(r.cells[K.totalShares], 15);
  assert.equal(r.cells[K.totalValue], 3000);
  assert.equal(r.cells[K.lots], "None reported");
  assert.deepEqual(p.accounts.map((a) => a.id), ["a1", "a2"]);
});

test("a CUSIP-only position lands on the ticker's row", () => {
  const p = buildPortfolio(
    [
      hold("h1", "a1", { symbol: "VTI", securityId: "922908769", securityIdType: "CUSIP", units: 10, marketValue: 100 }),
      hold("h2", "a2", { securityId: "922908769", securityIdType: "CUSIP", units: 4, marketValue: 40 }),
    ],
    [],
    [A1, A2],
  );
  assert.equal(sec(p).length, 1);
  assert.equal(sec(p)[0]!.key, "TICKER:VTI");
  assert.equal(sec(p)[0]!.cells[K.totalShares], 14);
});

test("a CUSIP-only security stays on its CUSIP key when no ticker links it", () => {
  const p = buildPortfolio([hold("h1", "a1", { securityId: "111", securityIdType: "CUSIP", units: 1, marketValue: 5 })], [], [A1]);
  assert.equal(sec(p)[0]!.key, "CUSIP:111");
  // Name falls back to the Security ID when both name fields are blank.
  assert.equal(sec(p)[0]!.cells[K.name], "111");
});

test("CUSTOM ids in two institutions do not merge", () => {
  const p = buildPortfolio(
    [hold("h1", "a3", { securityId: "X1", securityIdType: "CUSTOM", units: 1, marketValue: 5 }), hold("h2", "a4", { securityId: "X1", securityIdType: "CUSTOM", units: 2, marketValue: 9 })],
    [],
    [A3, A4],
  );
  assert.equal(sec(p).length, 2);
  assert.deepEqual(sec(p).map((r) => r.key).sort(), ["CUSTOM:Other Bank:X1", "CUSTOM:Third Bank:X1"]);
  assert.match(String(sec(p)[0]!.cells[K.name]), /\((Other|Third) Bank\)/);
});

test("CUSTOM ids in one institution merge across accounts", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { securityId: "X1", securityIdType: "CUSTOM", units: 1, marketValue: 5 }), hold("h2", "a2", { securityId: "X1", securityIdType: "CUSTOM", units: 2, marketValue: 9 })],
    [],
    [A1, A2],
  );
  assert.equal(sec(p).length, 1);
});

test("no ticker and no id: keyed by name; blank name keeps positions apart", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { holdingName: "Cash Fund", units: 1, marketValue: 1 }), hold("h2", "a2", { holdingName: "Cash Fund", units: 1, marketValue: 1 }), hold("h3", "a1", { units: 1, marketValue: 1 }), hold("h4", "a1", { units: 1, marketValue: 1 })],
    [],
    [A1, A2],
  );
  assert.equal(sec(p).length, 3);
  assert.ok(sec(p).some((r) => r.key === "NAME:Cash Fund" && r.cells[K.totalShares] === 2));
});

test("a partial-basis position has a blank basis, and so does its Total", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 10, marketValue: 100, holdingId: "x" }), hold("h2", "a1", { symbol: "BND", units: 5, marketValue: 50 })],
    [
      { id: "l1", holdingId: "h1", accountId: "a1", quantity: 6, costBasis: 60, originalPurchaseDate: "2025-01-02", currentValue: 60 },
      { id: "l2", holdingId: "h1", accountId: "a1", quantity: 4, originalPurchaseDate: "2026-06-01", currentValue: 40 }, // no basis, no purchasedPrice
    ],
    [A1],
    TODAY,
  );
  const vti = find(p, "TICKER:VTI");
  assert.equal(vti.cells[K.costBasis], "");
  assert.equal(vti.cells[K.gainLoss], "");
  assert.equal(find(p, "lot:l1").cells[K.costBasis], 60);
  assert.equal(find(p, "lot:l2").cells[K.costBasis], "");
  assert.equal(p.rows.at(-1)!.cells[K.costBasis], "");
});

test("Total gain/loss is blank when a security has no market value (no made-up loss)", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { symbol: "AAA", units: 10, marketValue: 100 }), hold("h2", "a1", { symbol: "BBB", units: 5 })],
    [
      { id: "l1", holdingId: "h1", accountId: "a1", quantity: 10, costBasis: 60, originalPurchaseDate: "2025-01-02" },
      { id: "l2", holdingId: "h2", accountId: "a1", quantity: 5, costBasis: 50, originalPurchaseDate: "2025-01-02" },
    ],
    [A1],
    TODAY,
  );
  assert.equal(find(p, "TICKER:BBB").cells[K.gainLoss], "");
  assert.equal(p.rows.at(-1)!.cells[K.gainLoss], "");
});

test("a position whose lots all have a basis gets a basis and gain/loss", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 10, marketValue: 100 })],
    [{ id: "l1", holdingId: "h1", accountId: "a1", quantity: 10, costBasis: 60, originalPurchaseDate: "2025-01-02", currentValue: 100 }],
    [A1],
    TODAY,
  );
  const r = find(p, "TICKER:VTI");
  assert.equal(r.cells[K.costBasis], 60);
  assert.equal(r.cells[K.gainLoss], 40);
  assert.equal(r.cells[K.lots], "1 lot");
  const total = p.rows.at(-1)!;
  assert.equal(total.kind, "total");
  assert.equal(total.cells[K.totalValue], 100);
  assert.equal(total.cells[K.pct], 1);
  assert.equal(total.cells[K.gainLoss], 40);
  assert.equal(r.cells[K.pct], 1);
});

test("lots that cover part of a position say so; lot rows sit beneath it in their account's column", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 100, marketValue: 1000 }), hold("h2", "a2", { symbol: "VTI", units: 20, marketValue: 200 })],
    [{ id: "l1", holdingId: "h1", accountId: "a1", quantity: 80, costBasis: 500, originalPurchaseDate: "2024-01-02", currentValue: 800 }],
    [A1, A2],
    TODAY,
  );
  assert.equal(find(p, "TICKER:VTI").cells[K.lots], "Lots cover 80 of 120 shares");
  const keys = p.rows.map((r) => r.key);
  assert.deepEqual(keys, ["TICKER:VTI", "lot:l1", ""]);
  const lot = find(p, "lot:l1");
  assert.equal(lot.cells[accountColumnKey("a1")], 80);
  assert.equal(lot.cells[accountColumnKey("a2")], "");
  assert.equal(lot.cells[K.term], "Long");
  assert.equal(lot.cells[K.purchaseDate], "2024-01-02");
  assert.equal(lot.cells[K.name], "Lot · Brokerage");
  assert.equal(lot.cells[K.gainLoss], 300);
});

test("lots that cover a position fully say N lots", () => {
  const p = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 10, marketValue: 100 })],
    [
      { id: "l1", holdingId: "h1", quantity: 4, costBasis: 1, originalPurchaseDate: "2026-06-01" },
      { id: "l2", holdingId: "h1", quantity: 6, costBasis: 1, originalPurchaseDate: "2026-07-01" },
    ],
    [A1],
    TODAY,
  );
  assert.equal(find(p, "TICKER:VTI").cells[K.lots], "2 lots");
  assert.equal(find(p, "lot:l1").cells[K.term], "Short");
});

test("price: reported beats derived, then the latest date; derived when nothing reported", () => {
  const a = acct("a1", "Brokerage", "Mikomo", "2026-11-01T00:00:00Z");
  const b = acct("a2", "IRA", "Mikomo", "2026-11-09T00:00:00Z");
  const reported = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 10, marketValue: 1000, currentUnitPrice: 99 }), hold("h2", "a2", { symbol: "VTI", units: 10, marketValue: 1100 })],
    [],
    [a, b],
  );
  assert.equal(sec(reported)[0]!.cells[K.price], 99);
  assert.equal(sec(reported)[0]!.cells[K.priceSource], "Reported");

  const latest = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 10, marketValue: 1000, currentUnitPrice: 99 }), hold("h2", "a2", { symbol: "VTI", units: 10, marketValue: 1000, currentUnitPrice: 101 })],
    [],
    [a, b],
  );
  assert.equal(sec(latest)[0]!.cells[K.price], 101); // a2's as-of date is later
  const dated = buildPortfolio(
    [hold("h1", "a1", { symbol: "VTI", units: 10, currentUnitPrice: 99, currentUnitPriceDate: "2026-11-11" }), hold("h2", "a2", { symbol: "VTI", units: 10, currentUnitPrice: 101 })],
    [],
    [a, b],
  );
  assert.equal(sec(dated)[0]!.cells[K.price], 99);

  const derived = buildPortfolio([hold("h1", "a1", { symbol: "VTI", units: 10, marketValue: 1000 })], [], [a]);
  assert.equal(sec(derived)[0]!.cells[K.price], 100);
  assert.equal(sec(derived)[0]!.cells[K.priceSource], "Derived");
});

test("sandbox-shaped mix: 7 of 14 tickers, 6 of 14 holdingId, no purchasedPrice", () => {
  const held: ApiRow[] = [];
  const accounts = [A1, A2];
  for (let i = 0; i < 14; i++) {
    held.push(hold(`h${i}`, i % 2 ? "a1" : "a2", {
      units: i + 1,
      marketValue: (i + 1) * 10,
      ...(i < 7 ? { symbol: `T${i}` } : {}),
      ...(i % 2 === 0 && i < 12 ? { holdingId: `x${i}` } : {}),
      ...(i >= 7 ? { securityId: `ID${i}`, securityIdType: i % 3 === 0 ? "CUSTOM" : "CUSIP" } : {}),
    }));
  }
  const p = buildPortfolio(held, [], accounts, TODAY);
  assert.equal(sec(p).length, 14);
  assert.equal(p.rows.filter((r) => r.kind === "security" && r.cells[K.name] === "" && r.cells[K.ticker] === "").length, 0, "every row has a name or a ticker");
  const total = p.rows.at(-1)!;
  assert.equal(total.cells[K.totalValue], 10 * (14 * 15) / 2);
  assert.equal(total.cells[K.costBasis], "");
  const pct = sec(p).reduce((a, r) => a + (r.cells[K.pct] as number), 0);
  assert.ok(Math.abs(pct - 1) < 1e-9);
  assert.ok(sec(p).every((r) => r.cells[K.lots] === "None reported"));
});

test("account columns are in label order and only for accounts that hold something", () => {
  const p = buildPortfolio([hold("h1", "a2", { symbol: "X", units: 1, marketValue: 1 }), hold("h2", "a1", { symbol: "X", units: 1, marketValue: 1 })], [], [A2, A1, A3]);
  assert.deepEqual(p.accounts.map((a) => a.label.toLowerCase().includes("brokerage") ? "a1" : "a2"), ["a1", "a2"]);
  assert.deepEqual(p.accounts.map((a) => a.key), ["acct:a1", "acct:a2"]);
});

test("empty input still gives a Total row", () => {
  const p = buildPortfolio([], [], []);
  assert.deepEqual(p.rows.map((r) => r.kind), ["total"]);
  const cells = p.rows[0]!.cells;
  for (const v of Object.values(cells)) assert.ok(typeof v === "string" || typeof v === "number");
  assert.equal(cells[K.gainLoss], "");
});
