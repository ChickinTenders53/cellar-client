import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { buildTemplate } from "../../power-query/build-template.mjs";

const COMMITTED = readFileSync(new URL("../../public/downloads/cellar-power-query.xlsx", import.meta.url));

function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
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
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + compressed);
    out.set(name, buf.readUInt16LE(p + 10) === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Every part's text, including the Power Query package inside customXml/item1.xml. */
function allText(): string[] {
  const parts = unzip(COMMITTED);
  const texts: string[] = [];
  for (const [name, data] of parts) {
    if (name === "customXml/item1.xml") {
      const xml = data.subarray(2).toString("utf16le");
      const b64 = /<DataMashup[^>]*>([^<]+)</.exec(xml)?.[1] ?? "";
      const bin = Buffer.from(b64, "base64");
      const pkgLen = bin.readUInt32LE(4);
      for (const inner of unzip(bin.subarray(8, 8 + pkgLen)).values()) texts.push(inner.toString("utf8"));
      texts.push(xml);
    } else texts.push(data.toString("utf8"));
  }
  return texts;
}

test("the committed template is exactly what the build script produces", () => {
  assert.ok(Buffer.compare(COMMITTED, buildTemplate()) === 0, "run `node power-query/build-template.mjs` and commit the result");
});

test("T-CLIENT-1: the template holds no token, no Basic credential and no auth header", () => {
  const texts = allText();
  assert.ok(texts.length > 20);
  for (const t of texts) {
    assert.doesNotMatch(t, /pane_sst_/);
    assert.doesNotMatch(t, /Basic\s+[A-Za-z0-9+/=]{8,}/);
    assert.doesNotMatch(t, /Authorization/i);
    assert.doesNotMatch(t, /api_?key|access_token|[?&]token=/i);
  }
});

test("the queries use https, a relative path per route and no credential option", () => {
  const m = allText().find((t) => t.includes("section Section1;")) ?? "";
  assert.match(m, /CellarOrigin = "https:\/\//);
  for (const route of ["accounts", "balances", "transactions"]) assert.match(m, new RegExp(`RelativePath = "export/v1/${route}"`));
  assert.doesNotMatch(m, /Headers\s*=/);
  assert.doesNotMatch(m, /Excel\.CurrentWorkbook|Web\.Page|Csv\.Document/);
});
