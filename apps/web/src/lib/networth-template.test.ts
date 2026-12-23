import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { FIXTURE_ACCOUNTS, FIXTURE_BALANCES, buildNetWorthFixture, buildNetWorthTemplate } from "../../excel-templates/build-networth.mjs";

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

test("committed net worth workbooks match a rebuild", () => {
  assert.ok(file("cellar-networth-template.xlsx").equals(buildNetWorthTemplate()), "run: node excel-templates/build-networth.mjs");
  assert.ok(file("cellar-networth-sandbox-fixture.xlsx").equals(buildNetWorthFixture()), "run: node excel-templates/build-networth.mjs");
});

for (const name of ["cellar-networth-template.xlsx", "cellar-networth-sandbox-fixture.xlsx"]) {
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
    assert.deepEqual([...refs].sort(), [
      "Cellar_Accounts[Account ID]",
      "Cellar_Accounts[Account]",
      "Cellar_Accounts[Type]",
      "Cellar_BalanceHistory[Account ID]",
      "Cellar_BalanceHistory[Balance]",
      "Cellar_BalanceHistory[Date]",
    ]);
    const tables = [...parts].filter(([n]) => n.startsWith("xl/tables/")).map(([, t]) => /name="([^"]+)"/.exec(t)![1]).sort();
    assert.deepEqual(tables, ["Cellar_Accounts", "Cellar_BalanceHistory", "Manual_Accounts"]);
  });
}

test("fixture rows are all synthetic, and include a liability and a disconnected account", () => {
  const parts = unzip(file("cellar-networth-sandbox-fixture.xlsx"));
  const names = [...parts.get("xl/worksheets/sheet4.xml")!.matchAll(/<c r="A(\d+)"[^>]*><is><t[^>]*>(.*?)<\/t>/g)].filter((m) => +m[1] > 4).map((m) => m[2]);
  assert.ok(names.length >= 3);
  assert.ok(names.every((d) => d.startsWith("SANDBOX ")), "a manual row is not marked SANDBOX");
  assert.ok(FIXTURE_ACCOUNTS.every((a: { name: string }) => a.name.startsWith("Sandbox ")));
  assert.ok(FIXTURE_BALANCES.every((b: { account: string }) => b.account.startsWith("Sandbox ")));
  assert.ok(FIXTURE_ACCOUNTS.some((a: { type: string }) => a.type === "Credit card"));
  assert.ok(FIXTURE_ACCOUNTS.some((a: { type: string; current: number }) => a.type === "Mortgage" && a.current < 0), "needs a negative-signed liability");
});
