// Synthetic sealed rows for the GET /v1/sealed stand-in, framed exactly as apps/api/src/export/sealed.ts frames them.
// Sandbox-shaped data only: invented merchants and amounts.
export const uuid = (n) => `b${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;

export const TRANSACTIONS = [
  { n: 1, f: { provider_tx_id: "sbx-1", amount: -54.2, currency: "USD", posted_at: "2026-10-02", transacted_at: "2026-10-01", description: "CARD PURCHASE FARMERS MARKET #12", merchant: "Farmers Market" } },
  { n: 2, f: { provider_tx_id: "sbx-2", amount: -4.75, currency: "USD", posted_at: "2026-10-04", transacted_at: "2026-10-03", description: "BLUE BOTTLE COFFEE", merchant: "Blue Bottle Coffee" } },
  { n: 3, f: { provider_tx_id: "sbx-3", amount: 2500, currency: "USD", posted_at: "2026-10-05", transacted_at: null, description: "PAYROLL ACME SANDBOX", merchant: null } },
  { n: 4, f: { provider_tx_id: "sbx-4", amount: -12.5, currency: "USD", posted_at: "2026-09-28", transacted_at: "2026-09-27", description: "STREAMING SUBSCRIPTION", merchant: "Streamly" } },
];
export const CATEGORIES = [
  // Priority is sealed in the record (PRI-811 revision 2), not sent beside it; Coffee outranks Groceries though Groceries is older.
  { n: 1, f: { name: "Groceries", pattern: "market", case_sensitive: false, priority: 10 } },
  { n: 2, f: { name: "Coffee", pattern: "coffee", case_sensitive: false, priority: 20 } },
];
export const BALANCES = [
  { n: 1, f: { balance_current: "1490.00", balance_available: "1470.00" } },
  { n: 2, f: { balance_current: "1520.25", balance_available: "1500.00" } },
];
// Account ids match the stub's GET /v1/accounts account; the second is a sealed-read-only savings account.
const ACCT = "a1111111-1111-4111-8111-111111111111";
const ACCT_2 = "a2222222-2222-4222-8222-222222222222";
export const ACCOUNTS = [
  { n: 1, id: ACCT, f: { name: "Sandbox Checking", mask: "0001" } },
  { n: 2, id: ACCT_2, f: { name: "Sandbox Savings", mask: "0002" } },
];
// The per-table plaintext metadata allowlist (apps/api SEALED_META_KEYS), with invented ids.
const META = {
  transactions: (n) => ({ account_id: n === 2 || n === 4 ? ACCT_2 : ACCT, status: n === 4 ? "pending" : "posted" }),
  categories: () => ({}),
  balances: (n) => ({ account_id: ACCT, pulled_at: n === 1 ? "2026-10-03T12:00:00.000Z" : "2026-10-05T12:00:00.000Z" }),
  accounts: (n) => ({ account_type: n === 1 ? "CHECKING" : "SAVINGS", connection_id: "c1", institution_name: "Mikomo Bank (sandbox)", balance_as_of: null }),
};
export const CATEGORY_OFFSET = 100;
export const ROWS = { transactions: TRANSACTIONS, categories: CATEGORIES, balances: BALANCES, accounts: ACCOUNTS };
const OFFSET = { transactions: 0, categories: 100, balances: 200, accounts: 300 };

/** u8 2 | u8 has_more | u32 count, then u64 seq | 16-byte uuid | u32 len | bytes | u32 meta_len | meta JSON */
export function frame(rows, hasMore = false) {
  const parts = [Buffer.from([2, hasMore ? 1 : 0]), Buffer.alloc(4)];
  parts[1].writeUInt32BE(rows.length);
  for (const r of rows) {
    const head = Buffer.alloc(28);
    head.writeBigUInt64BE(BigInt(r.seq), 0);
    Buffer.from(r.id.replaceAll("-", ""), "hex").copy(head, 8);
    head.writeUInt32BE(r.sealed.length, 24);
    const meta = Buffer.from(JSON.stringify(r.meta ?? {}), "utf8");
    const metaHead = Buffer.alloc(4);
    metaHead.writeUInt32BE(meta.length);
    parts.push(head, r.sealed, metaHead, meta);
  }
  return Buffer.concat(parts);
}

/**
 * The sealed rows of `table` after `after`, sealed to the current key; empty while the tenant has none.
 * @param {{ tamper?: boolean, store?: any }} [opts] `store`: the content store, for the tables clients write.
 */
export function sealedRows(keys, table, after = 0, limit = 1000, opts = {}) {
  const { tamper = false, store = null } = opts;
  // Categories and overrides are rows clients write: they come from the content store when there is one.
  if (store && (table === "categories" || table === "overrides")) return store.read(table, after, limit);
  const storeTable = table === "balances" ? "account_balances" : table;
  const all = [];
  for (const r of ROWS[table] ?? []) {
    const off = OFFSET[table] ?? 0;
    const id = r.id ?? uuid(r.n + off);
    const sealed = keys.seal(storeTable, tamper && r.n === 1 ? uuid(999) : id, r.f); // tamper: sealed for a different row id
    if (sealed) all.push({ id, seq: r.n + off, sealed, meta: META[table]?.(r.n) ?? {} });
  }
  const page = all.filter((r) => r.seq > after).slice(0, limit + 1);
  return { rows: page.slice(0, limit), hasMore: page.length > limit };
}

// The spreadsheet-token route /export/v1/sealed (PRI-806) for the Excel add-in: accounts, balances and transactions with the
// metadata the sheets need beside the sealed fields. Invented sandbox data; ids are distinct from the session-read fixtures above.
const eid = (prefix, n) => `${prefix}${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
export const ADDIN_ACCT_1 = "a1111111-1111-4111-8111-111111111111";
export const ADDIN_ACCT_2 = "a2222222-2222-4222-8222-222222222222";
const ADDIN_ACCOUNTS = [
  { n: 1, id: ADDIN_ACCT_1, f: { provider_account_id: "sbx-acct-1", name: "Sandbox Checking", mask: "0001", balance_current: "1520.25", balance_available: "1500.00" }, meta: { account_type: "CHECKING", connection_id: "c1", institution_name: "Mikomo Bank (sandbox)", balance_as_of: "2026-10-01T12:00:00.000Z" } },
  { n: 2, id: ADDIN_ACCT_2, f: { provider_account_id: "sbx-acct-2", name: "Sandbox Card", mask: "0002", balance_current: "-42.10", balance_available: null }, meta: { account_type: "CREDITCARD", connection_id: "c1", institution_name: "Mikomo Bank (sandbox)", balance_as_of: "2026-10-01T12:00:00.000Z" } },
];
const ADDIN_BALANCES = [
  { n: 1, f: { balance_current: "1490.00", balance_available: "1470.00" }, meta: { account_id: ADDIN_ACCT_1, pulled_at: "2026-09-30T12:00:00.000Z" } },
  { n: 2, f: { balance_current: "1520.25", balance_available: "1500.00" }, meta: { account_id: ADDIN_ACCT_1, pulled_at: "2026-10-01T12:00:00.000Z" } },
  { n: 3, f: { balance_current: "-42.10", balance_available: null }, meta: { account_id: ADDIN_ACCT_2, pulled_at: "2026-10-01T12:00:00.000Z" } },
];
const tx = (n, acct, status, description, amount, posted = "2026-09-30") => ({ n, f: { provider_tx_id: `sbx-${n}`, amount, currency: "USD", posted_at: posted, transacted_at: posted, description, merchant: description }, meta: { account_id: acct, status, category_id: null } });
const itx = (n, transactionType, description, amount, inv) => {
  const base = tx(n, ADDIN_ACCT_1, "posted", description, amount, "2026-09-02");
  return { ...base, f: { ...base.f, transacted_at: "2026-09-01", transactionType, ...inv } };
};
const ADDIN_TRANSACTIONS = [
  tx(1, ADDIN_ACCT_1, "posted", '=HYPERLINK("https://example.invalid","x")', -12.5),
  tx(2, ADDIN_ACCT_2, "posted", "+1", -3),
  tx(3, ADDIN_ACCT_1, "posted", "Coffee", -4.75, "2026-08-15"),
  tx(4, ADDIN_ACCT_1, "pending", "Pending hold", -9),
  // An invented purchase (PRI-653): the ten investment keys are sealed on an investment transaction only.
  itx(5, "PURCHASED", "Buy VTI", -2504.95, { symbol: "VTI", securityId: "123456789", securityIdType: "CUSIP", units: 10, unitPrice: 250, fees: 0, commission: 4.95, incomeType: null, subAccountSec: "CASH" }),
];
// A second login at the same bank (PRI-641), served only when the stub is reset with ?logins=2.
const ADDIN_ACCOUNT_3 = { n: 3, id: "a3333333-3333-4333-8333-333333333333", f: { provider_account_id: "sbx-acct-3", name: "Second Login Savings", mask: "0003", balance_current: null, balance_available: null }, meta: { account_type: "SAVINGS", connection_id: "c2", institution_name: "Mikomo Bank (sandbox)", balance_as_of: null } };
// Invented positions (PRI-652). Holding 3 was sold: its record is still served, and a later tombstone says so.
const hold = (n, f) => ({ n, f: { holdingId: `sbx-h${n}`, securityIdType: "CUSIP", currencyCode: "USD", ...f }, meta: { account_id: ADDIN_ACCT_1 } });
const ADDIN_HOLDINGS = [
  hold(1, { symbol: "VTI", holdingName: "Total Market ETF", securityId: "123456789", holdingType: "ETF", units: 10, currentUnitPrice: 250, marketValue: 2500 }),
  hold(2, { symbol: "=1+1", holdingName: '=HYPERLINK("https://example.invalid","x")', securityId: null, holdingType: "OTHER", units: 4, currentUnitPrice: null, marketValue: 100 }),
  hold(3, { symbol: "SOLD", holdingName: "Sold Position", units: 1, marketValue: 1 }),
];
// Invented lots (PRI-654) of holding 1: one with the broker's basis, one without (derived from shares x price).
const lot = (n, f) => ({ n, f: { positionType: "LONG", currentValue: 1250, ...f }, meta: { holding_id: eid("c", 1) } });
const ADDIN_TAX_LOTS = [
  lot(1, { originalPurchaseDate: "2024-01-15", quantity: 5, purchasedPrice: 200, costBasis: 1000 }),
  lot(2, { originalPurchaseDate: "2026-09-01", quantity: 5, purchasedPrice: 240, costBasis: null }),
];
// One invented rule (PRI-1568): the "Coffee" transaction above matches it, the others do not. No overrides are served.
const ADDIN_CATEGORIES = [{ n: 1, f: { name: "Coffee", pattern: "coffee", case_sensitive: false, priority: 10 } }];
export const ADDIN_TOMBSTONES = [{ seq: 4, id: eid("c", 3), tbl: 5 }];
export const ADDIN_ROWS = { accounts: ADDIN_ACCOUNTS, balances: ADDIN_BALANCES, transactions: ADDIN_TRANSACTIONS, holdings: ADDIN_HOLDINGS, tax_lots: ADDIN_TAX_LOTS, categories: ADDIN_CATEGORIES };

/** u8 3 | u8 has_more | u32 count, then u64 seq | 16-byte uuid | u8 tbl */
export function tombstoneFrame(rows) {
  const head = Buffer.alloc(6);
  head.writeUInt8(3, 0);
  head.writeUInt32BE(rows.length, 2);
  return Buffer.concat([head, ...rows.map((r) => { const b = Buffer.alloc(25); b.writeBigUInt64BE(BigInt(r.seq), 0); Buffer.from(r.id.replaceAll("-", ""), "hex").copy(b, 8); b.writeUInt8(r.tbl, 24); return b; })]);
}

/** One page of `table` after `after`, sealed to the current key and bound to the id and table it is served under. */
export function addinSealedRows(keys, table, after = 0, limit = 1000, { tamper = false, twoLogins = false } = {}) {
  const bind = table === "balances" ? "account_balances" : table === "overrides" ? "transaction_overrides" : table;
  const prefix = { accounts: "", balances: "d", transactions: "e", holdings: "c", tax_lots: "1", categories: "2" }[table];
  const all = [];
  for (const r of [...(ADDIN_ROWS[table] ?? []), ...(table === "accounts" && twoLogins ? [ADDIN_ACCOUNT_3] : [])]) {
    const id = r.id ?? eid(prefix, r.n);
    const sealed = keys.seal(bind, tamper && r.n === 1 ? eid("f", 999) : id, r.f);
    if (sealed) all.push({ id, seq: r.n, sealed, meta: r.meta });
  }
  const page = all.filter((r) => r.seq > after).slice(0, limit + 1);
  return { rows: page.slice(0, limit), hasMore: page.length > limit };
}
