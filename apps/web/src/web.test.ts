import test from "node:test";
import assert from "node:assert";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

test("apps/web contains no direct database or vault dependencies", () => {
  const pkgPath = existsSync("package.json") ? "package.json" : "apps/web/package.json";
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));

  const allDeps = {
    ...pkg.dependencies,
    ...pkg.devDependencies,
  };

  assert.strictEqual(allDeps["pg"], undefined, "web must not depend on pg");
  assert.strictEqual(allDeps["@pane/vault"], undefined, "web must not depend on @pane/vault");
  assert.strictEqual(allDeps["@pane/db"], undefined, "web must not depend on @pane/db");
});
