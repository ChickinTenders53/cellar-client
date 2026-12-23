import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { buildBudgetFixture, buildBudgetTemplate } from "../../excel-templates/build-budget.mjs";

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

test("committed budget workbooks match a rebuild", () => {
  assert.ok(file("cellar-budget-template.xlsx").equals(buildBudgetTemplate()), "run: node excel-templates/build-budget.mjs");
  assert.ok(file("cellar-budget-sandbox-fixture.xlsx").equals(buildBudgetFixture()), "run: node excel-templates/build-budget.mjs");
});

for (const name of ["cellar-budget-template.xlsx", "cellar-budget-sandbox-fixture.xlsx"]) {
  test(`${name}: no external reference, connection, macro or credential`, () => {
    const parts = unzip(file(name));
    const all = [...parts.entries()];
    assert.ok(!all.some(([n]) => /connections|externalLinks|vbaProject|customXml|queryTable/i.test(n)), "unexpected part");
    const text = all.map(([, t]) => t).join("\n");
    assert.ok(!/https?:\/\/(?!schemas\.openxmlformats\.org|www\.w3\.org)/.test(text), "external URL");
    assert.ok(!/password|secret|bearer|\bsst_/i.test(text), "credential-like word");
  });

  test(`${name}: formulas read only Cellar_Transactions Date, Amount and Category Mapping`, () => {
    const parts = unzip(file(name));
    const refs = new Set<string>();
    for (const [n, t] of parts) if (n.startsWith("xl/worksheets/sheet")) for (const m of t.matchAll(/Cellar_[A-Za-z]+\[[^\]]+\]/g)) refs.add(m[0]);
    assert.deepEqual([...refs].sort(), ["Cellar_Transactions[Amount]", "Cellar_Transactions[Category Mapping]", "Cellar_Transactions[Date]"]);
    assert.match(parts.get("xl/tables/table1.xml")!, /name="Cellar_Transactions"/);
  });
}

test("fixture rows are all synthetic", () => {
  const sheet = unzip(file("cellar-budget-sandbox-fixture.xlsx")).get("xl/worksheets/sheet4.xml")!;
  const descriptions = [...sheet.matchAll(/<c r="B(\d+)"[^>]*><is><t[^>]*>(.*?)<\/t>/g)].filter((m) => m[1] !== "1").map((m) => m[2]);
  assert.ok(descriptions.length >= 20);
  assert.ok(descriptions.every((d) => d.startsWith("SANDBOX ")), "a fixture row is not marked SANDBOX");
});
