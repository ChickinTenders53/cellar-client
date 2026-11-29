import { test } from "node:test";
import assert from "node:assert/strict";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants.js";
import { DEV_API_ORIGIN, resolveApiOrigin } from "../../next.config.js";

// PRI-627: a sandbox rebuild without API_ORIGIN baked the dev default into the /v1 rewrites.
test("next build refuses to run without API_ORIGIN", () => {
  assert.throws(() => resolveApiOrigin(PHASE_PRODUCTION_BUILD, {}), /API_ORIGIN must be set for `next build`/);
  assert.throws(() => resolveApiOrigin(PHASE_PRODUCTION_BUILD, { API_ORIGIN: "" }), /API_ORIGIN must be set/);
});

test("next build uses API_ORIGIN when set", () => {
  assert.equal(resolveApiOrigin(PHASE_PRODUCTION_BUILD, { API_ORIGIN: "http://127.0.0.1:3305" }), "http://127.0.0.1:3305");
});

test("next dev and next start keep the local default", () => {
  assert.equal(resolveApiOrigin(PHASE_DEVELOPMENT_SERVER, {}), DEV_API_ORIGIN);
  assert.equal(resolveApiOrigin(PHASE_PRODUCTION_SERVER, {}), DEV_API_ORIGIN);
});
