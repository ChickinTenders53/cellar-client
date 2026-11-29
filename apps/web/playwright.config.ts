import { defineConfig } from "@playwright/test";

// Smoke test runs against a production build (`next start`): the dev server
// relaxes CSP ('unsafe-eval'), which must not be what we assert on.
// /v1 is rewritten to API_ORIGIN, pointed here at e2e/stub-api.mjs.
const PORT = Number(process.env.E2E_PORT ?? 3187);
const STUB_PORT = PORT + 1;
export default defineConfig({
  testDir: "./e2e",
  // The mock API holds one in-memory session; tests reset and share it, so they run one at a time.
  workers: 1,
  webServer: [
    {
      command: "node e2e/stub-api.mjs",
      url: `http://127.0.0.1:${STUB_PORT}`,
      env: { STUB_PORT: String(STUB_PORT) },
      reuseExistingServer: false,
    },
    {
      command: `next build && next start -p ${PORT}`,
      url: `http://127.0.0.1:${PORT}`,
      env: { API_ORIGIN: `http://127.0.0.1:${STUB_PORT}` },
      reuseExistingServer: false,
      timeout: 240_000,
    },
  ],
  use: { baseURL: `http://127.0.0.1:${PORT}` },
});
