// Regenerates sealed-v1.json (PRI-959). Run: node --experimental-strip-types packages/unseal/vectors/gen-sealed-v1.mts
// Sealing is randomised, so the committed file is the vector; regenerate only on purpose. CI does not regenerate it, it
// opens it (packages/unseal/integration/sealed-vectors.test.ts in TypeScript, apps/libreoffice-ext/tests/test_vectors.py
// in Python). Synthetic data only. The TSK is key-model-v1.json grant.tsk[0]. Frames come from the test-only encoder in packages/seal/test-support.
import { writeFileSync } from "node:fs";
import { sealRecord, sodiumReady } from "../../seal/src/index.ts";
import { encodeSealedFrame, encodeTombstoneFrame, type FixtureSealedRow as SealedRow } from "../../seal/test-support/frames.ts";

await sodiumReady;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const tsk = { version: 2, publicKey: new Uint8Array(Buffer.from("64b101b1d0be5a8704bd078f9895001fc03e8e9f9522f188dd128d9846d48466", "hex")) };
const T1 = "00000000-0000-4000-8000-000000000001";
const T2 = "00000000-0000-4000-8000-000000000002";
const id = (n: number) => `00000000-0000-4000-8000-0000000b${String(n).padStart(4, "0")}`;
// The table name a record is bound to inside its ciphertext: balances live in account_balances.
const BINDING: Record<string, string> = { accounts: "accounts", balances: "account_balances", transactions: "transactions" };
const TBL: Record<string, number> = { accounts: 1, balances: 2, transactions: 3 };

type Row = { table: string; id: string; seq: number; batch: number; meta: Record<string, string | number | null>; fields: Record<string, string | number | boolean | null> };
const acct = (n: number, name: string, mask: string, cur: number, avail: number | null, inst: string): Row => ({
  table: "accounts", id: id(n), seq: n, batch: 1,
  meta: { account_type: "checking", connection_id: id(900), institution_name: inst, balance_as_of: "2026-03-01T12:00:00.000Z" },
  fields: { name, mask, balance_current: cur, balance_available: avail },
});
const tx = (n: number, seq: number, batch: number, date: string, description: string, amount: number): Row => ({
  table: "transactions", id: id(n), seq, batch,
  meta: { account_id: id(1), status: "posted" },
  fields: { posted_at: date, description, amount },
});
const rows: Row[] = [
  acct(1, "Synthetic Checking", "8282", 1234.56, 1200, "Sandbox Bank"),
  acct(2, "=HYPERLINK(\"x\")", "0042", 50000, null, "Sandbox Bank"),
  { table: "balances", id: id(10), seq: 3, batch: 1, meta: { account_id: id(1), pulled_at: "2026-03-01T12:00:00.000Z" }, fields: { balance_current: "1234.56", balance_available: "1200.00" } },
  tx(21, 4, 1, "2026-03-01", "SYNTHETIC COFFEE", -4.5),
  tx(22, 5, 1, "2026-03-02", "SYNTHETIC RENT (deleted in batch 2)", -1500),
  tx(23, 6, 1, "2026-03-03", "=1+1 formula-like description", -20),
  tx(24, 7, 2, "2026-03-04", "SYNTHETIC GROCERIES Café", -61.25),
];
const tombstones = [{ seq: 100, id: id(22), tbl: TBL.transactions!, batch: 2 }];

const sealed = rows.map((r) => ({
  ...r,
  binding: BINDING[r.table]!,
  sealedHex: hex(sealRecord(tsk, { tenant: T1, table: BINDING[r.table]!, id: r.id }, r.fields)),
}));

// Frames exactly as GET /export/v1/sealed serves them: key "<table>@<after>#<batch>" = the page a client at that cursor
// gets once the server has reached that batch. Cursors are the ones a correct client sends.
const frames: Record<string, string> = {};
const page = (table: string, after: number, batch: number) =>
  sealed.filter((r) => r.table === table && r.seq > after && r.batch <= batch);
for (const [table, after, batch] of [["accounts", 0, 1], ["balances", 0, 1], ["transactions", 0, 1], ["accounts", 0, 2], ["balances", 3, 2], ["transactions", 6, 2]] as const) {
  const out: SealedRow[] = page(table, after, batch).map((r) => ({ id: r.id, seq: r.seq, sealed: Buffer.from(r.sealedHex, "hex"), meta: r.meta }));
  frames[`${table}@${after}#${batch}`] = hex(encodeSealedFrame(out, false));
}
frames["tombstones@0#1"] = hex(encodeTombstoneFrame([], false));
frames["tombstones@0#2"] = hex(encodeTombstoneFrame(tombstones.map(({ seq, id: i, tbl }) => ({ seq, id: i, tbl })), false));
frames["tombstones@100#2"] = hex(encodeTombstoneFrame([], false));

// Negative cases: each must fail to open, with the code shown. Built from one good record.
const good = sealed[3]!;
const tampered = Buffer.from(good.sealedHex, "hex");
tampered[tampered.length - 1] ^= 0x80;
const otherTenant = hex(sealRecord(tsk, { tenant: T2, table: "transactions", id: good.id }, good.fields));
const otherKey = hex(sealRecord({ version: 2, publicKey: new Uint8Array(Buffer.from("07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c", "hex")) }, { tenant: T1, table: "transactions", id: good.id }, good.fields));
const negative = [
  { name: "tampered ciphertext", expect: "open_failed", tenant: T1, table: "transactions", id: good.id, sealedHex: hex(tampered) },
  { name: "sealed for another tenant, opened as this tenant", expect: "context_mismatch", tenant: T1, table: "transactions", id: good.id, sealedHex: otherTenant },
  { name: "sealed to a different key", expect: "open_failed", tenant: T1, table: "transactions", id: good.id, sealedHex: otherKey },
  { name: "a good record opened as another row", expect: "context_mismatch", tenant: T1, table: "transactions", id: id(99), sealedHex: good.sealedHex },
];

writeFileSync(new URL("./sealed-v1.json", import.meta.url), JSON.stringify({
  "//": "Sealed rows, frames, tombstones and must-fail cases (PRI-959). Synthetic data. Rows open with the TSK in key-model-v1.json grant.tsk[0] (version 2), through the grant in that file. Sealing is randomised, so these bytes are fixed on purpose. Generated by gen-sealed-v1.mts; frames by packages/seal/test-support/frames.ts (pinned to the server encoder by apps/api/src/export/sealed-fixture-parity.test.ts). batch 2 is what the server holds after the first Refresh: a new transaction and a tombstone.",
  tenant: T1,
  tskVersion: 2,
  rows: sealed.map((r) => ({ table: r.table, binding: r.binding, id: r.id, seq: r.seq, batch: r.batch, meta: r.meta, fields: r.fields, sealedHex: r.sealedHex })),
  tombstones,
  frames,
  negative,
}, null, 2) + "\n");
