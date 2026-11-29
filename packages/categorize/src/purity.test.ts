import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// Structural backing for the "pure, nothing leaves the caller, no cache" guarantee in index.ts. The package is
// also bundled into the Excel add-in, so it must stay free of imports, I/O and module-level state.
const dir = new URL("./", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

test("the package has source files to scan", () => {
  assert.ok(files.includes("index.ts"));
});

for (const f of files) {
  const code = strip(readFileSync(new URL(f, dir), "utf8"));

  test(`${f} has no imports`, () => {
    assert.ok(!/^\s*(import|export)\b[^;]*\sfrom\s/m.test(code), "static import/re-export");
    assert.ok(!/^\s*import\s*["']/m.test(code), "side-effect import");
    assert.ok(!/\brequire\s*\(/.test(code), "require");
    assert.ok(!/\bimport\s*\(/.test(code), "dynamic import");
  });

  test(`${f} reaches no network, storage or process globals`, () => {
    assert.ok(!/\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|postMessage|localStorage|indexedDB|globalThis)\b|\bprocess\./.test(code));
  });

  test(`${f} holds no module-level state`, () => {
    assert.ok(!/^(export\s+)?(let|var)\b/m.test(code), "module-level let/var");
    assert.ok(!/^(export\s+)?(const\s+[^=\n]+=\s*)?new\s+(Map|Set|WeakMap|WeakSet)\b/m.test(code), "module-level Map/Set");
  });
}
