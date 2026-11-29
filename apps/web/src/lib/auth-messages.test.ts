import test from "node:test";
import assert from "node:assert/strict";
import { loginFailureFromStatus, loginFailureMessage } from "./auth-messages.ts";

test("401 and 400 give the same generic message (no account enumeration)", () => {
  assert.equal(loginFailureFromStatus(401), "invalid");
  assert.equal(loginFailureFromStatus(400), "invalid");
  assert.doesNotMatch(loginFailureMessage("invalid"), /locked|unknown|no account|not found|exist/i);
});

test("429 maps to the rate-limit message, 5xx to unavailable", () => {
  assert.equal(loginFailureFromStatus(429), "rate_limited");
  assert.match(loginFailureMessage("rate_limited"), /too many/i);
  assert.equal(loginFailureFromStatus(503), "unavailable");
  assert.equal(loginFailureFromStatus(500), "unavailable");
});
