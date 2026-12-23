import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { FIXTURE_ACCOUNTS, FIXTURE_INPUTS, buildDebtFixture, buildDebtTemplate } from "../../excel-templates/build-debt.mjs";

const file = (n: string) => readFileSync(new URL(`../../public/downloads/${n}`, import.meta.url));

function unzip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let eocd = buf.length - 22;
  while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + compressed);
    out.set(name, (buf.readUInt16LE(p + 10) === 0 ? Buffer.from(raw) : inflateRawSync(raw)).toString("utf8"));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test("committed debt payoff workbooks match a rebuild", () => {
  assert.ok(file("cellar-debt-payoff-template.xlsx").equals(buildDebtTemplate()), "run: node excel-templates/build-debt.mjs");
  assert.ok(file("cellar-debt-payoff-sandbox-fixture.xlsx").equals(buildDebtFixture()), "run: node excel-templates/build-debt.mjs");
});

for (const name of ["cellar-debt-payoff-template.xlsx", "cellar-debt-payoff-sandbox-fixture.xlsx"]) {
  test(`${name}: no external reference, connection, macro or credential`, () => {
    const all = [...unzip(file(name)).entries()];
    assert.ok(!all.some(([n]) => /connections|externalLinks|vbaProject|customXml|queryTable/i.test(n)), "unexpected part");
    const text = all.map(([, t]) => t).join("\n");
    assert.ok(!/https?:\/\/(?!schemas\.openxmlformats\.org|www\.w3\.org)/.test(text), "external URL");
    assert.ok(!/password|secret|bearer|\bsst_/i.test(text), "credential-like word");
  });

  test(`${name}: formulas read only the documented Cellar columns`, () => {
    const parts = unzip(file(name));
    const refs = new Set<string>();
    for (const [n, t] of parts) if (n.startsWith("xl/worksheets/sheet")) for (const m of t.matchAll(/Cellar_[A-Za-z]+\[[^\]]+\]/g)) refs.add(m[0]);
    assert.deepEqual([...refs].sort(), ["Cellar_Accounts[Account ID]", "Cellar_Accounts[Account]", "Cellar_Accounts[Current balance]", "Cellar_Accounts[Type]"]);
    const tables = [...parts].filter(([n]) => n.startsWith("xl/tables/")).map(([, t]) => /name="([^"]+)"/.exec(t)![1]).sort();
    assert.deepEqual(tables, ["Cellar_Accounts", "Debt_Inputs"]);
  });

  test(`${name}: opens with the estimate wording, a recalc flag and no volatile surprise`, () => {
    const parts = unzip(file(name));
    assert.match(parts.get("xl/workbook.xml")!, /fullCalcOnLoad="1"/);
    const text = [...parts.values()].join("\n");
    assert.match(text, /estimates, not advice/);
    assert.match(text, /each APR stays fixed/);
  });
}

test("fixture rows are all synthetic, and include both balance signs and a debt with no inputs", () => {
  assert.ok(FIXTURE_ACCOUNTS.every((a: { name: string }) => a.name.startsWith("Sandbox ")));
  assert.ok(FIXTURE_INPUTS.every((i: { account: string }) => i.account.startsWith("Sandbox ")));
  assert.ok(FIXTURE_ACCOUNTS.some((a: { type: string; current: number }) => a.type === "Credit card" && a.current > 0));
  assert.ok(FIXTURE_ACCOUNTS.some((a: { type: string; current: number }) => a.type === "Loan" && a.current < 0), "needs a negative-signed liability");
  assert.ok(FIXTURE_ACCOUNTS.some((a: { name: string }) => !FIXTURE_INPUTS.some((i: { account: string }) => i.account === a.name) && /no inputs/.test(a.name)));
});
