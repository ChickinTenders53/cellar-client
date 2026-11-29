import { test } from "node:test";
import assert from "node:assert/strict";
import { clientLabel, pairFailureFrom, pairFailureMessage, revokeFailureFrom } from "./spreadsheet-messages.ts";

test("pairing failures map to specific, honest messages", () => {
  assert.equal(pairFailureFrom(401, "unauthorized"), "signed_out");
  assert.equal(pairFailureFrom(403, "client_disabled"), "client_disabled");
  assert.equal(pairFailureFrom(409, "token_limit"), "token_limit");
  assert.equal(pairFailureFrom(429, "rate_limited"), "rate_limited");
  assert.equal(pairFailureFrom(503, "service_unavailable"), "unavailable");
  assert.equal(pairFailureFrom(401, "invalid_code"), "unavailable");
  assert.match(pairFailureMessage("unavailable"), /no token was made/);
});

test("revoke failures never claim the token was revoked", () => {
  assert.equal(revokeFailureFrom(404), "gone");
  assert.equal(revokeFailureFrom(500), "unavailable");
  assert.equal(clientLabel("powerquery"), "Power Query");
  assert.equal(clientLabel("future"), "future");
});
