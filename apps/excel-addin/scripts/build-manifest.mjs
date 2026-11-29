// Renders dist/manifest.xml from manifest.template.xml for one https origin.
// PANE_APP_ORIGIN=https://pane.example.ts.net pnpm --filter @pane/excel-addin build
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// wrappedTest: open the task pane at ?keystore=wrapped (the Board's Mac CryptoKey check, PRI-857). Sandbox only.
export function renderManifest(template, rawOrigin, { wrappedTest = false } = {}) {
  const url = new URL(rawOrigin);
  if (url.protocol !== "https:") throw new Error("PANE_APP_ORIGIN must be an https origin (Office refuses http)");
  if (url.origin !== rawOrigin) throw new Error("PANE_APP_ORIGIN must be a bare origin: scheme, host and optional port");
  const out = template.replaceAll("{{APP_ORIGIN}}", url.origin);
  return wrappedTest ? out.replaceAll(`${url.origin}/addin/excel/taskpane"`, `${url.origin}/addin/excel/taskpane?keystore=wrapped"`) : out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const origin = process.env.PANE_APP_ORIGIN;
  mkdirSync(new URL("../dist/", import.meta.url), { recursive: true });
  if (!origin) {
    process.stdout.write("PANE_APP_ORIGIN not set: skipping manifest render (see apps/excel-addin/README.md)\n");
  } else {
    const template = readFileSync(new URL("../manifest.template.xml", import.meta.url), "utf8");
    writeFileSync(new URL("../dist/manifest.xml", import.meta.url), renderManifest(template, origin, { wrappedTest: process.env.PANE_ADDIN_WRAPPED_TEST === "1" }));
    process.stdout.write(`wrote dist/manifest.xml for ${origin}\n`);
  }
}
