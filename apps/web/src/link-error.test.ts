import test from "node:test";
import assert from "node:assert";
import { linkErrorMessage } from "./link-error.ts";

const GENERIC_TITLE = "Something went wrong linking your bank";

const KNOWN = [
  "cancelled", "authorize_error", "link_conflict",
  "config", "input", "token", "refresh", "revoke", "id_token", "url", "data", "service_token", "consent", "subscription",
];

for (const kind of KNOWN) {
  test(`kind=${kind} has a specific message`, () => {
    const m = linkErrorMessage(kind);
    assert.notStrictEqual(m.title, GENERIC_TITLE);
    assert.ok(m.title.length > 0 && m.body.length > 0);
  });
}

test("cancelled is neutral; the rest are errors", () => {
  assert.strictEqual(linkErrorMessage("cancelled").tone, "neutral");
  for (const kind of KNOWN.filter((k) => k !== "cancelled")) assert.strictEqual(linkErrorMessage(kind).tone, "error");
});

for (const bad of [undefined, null, "", "<script>alert(1)</script>", "toString", "__proto__", "constructor", ["cancelled"]]) {
  test(`unknown/missing kind ${JSON.stringify(bad)} -> generic, nothing reflected`, () => {
    const m = linkErrorMessage(bad);
    assert.strictEqual(m.title, GENERIC_TITLE);
    const text = JSON.stringify(m);
    if (typeof bad === "string" && bad.length > 0) assert.ok(!text.includes(bad));
  });
}

test("link_conflict copy does not disclose another tenant's state", () => {
  const m = linkErrorMessage("link_conflict");
  assert.doesNotMatch(`${m.title} ${m.body}`, /another|other (Cellar )?account|someone/i);
});
