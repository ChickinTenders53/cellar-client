import { test } from "node:test";
import assert from "node:assert/strict";
import { actionFailureFrom, actionFailureMessage, connectionIsStale, DISCONNECT_EXPLAINER, DELETE_QUEUED, refreshOutcomeMessage } from "./connection-messages.ts";

test("401 distinguishes a wrong password from a dead session", () => {
  assert.equal(actionFailureFrom(401, "invalid_password"), "invalid_password");
  assert.equal(actionFailureFrom(401, "unauthorized"), "signed_out");
});

test("other statuses map to their own messages", () => {
  assert.equal(actionFailureFrom(429, "rate_limited"), "rate_limited");
  assert.equal(actionFailureFrom(409, "connection_busy"), "busy");
  assert.equal(actionFailureFrom(404, "not_found"), "gone");
  assert.equal(actionFailureFrom(503, "provider_unavailable"), "unavailable");
  assert.match(actionFailureMessage("unavailable"), /nothing was changed/);
});

test("refresh limit wording rounds up to whole minutes", () => {
  assert.match(refreshOutcomeMessage({ kind: "rate_limited", retryAfterSeconds: 61 }), /2 minutes/);
  assert.match(refreshOutcomeMessage({ kind: "rate_limited", retryAfterSeconds: null }), /few minutes/);
  assert.doesNotMatch(refreshOutcomeMessage({ kind: "queued" }), /transactions/i);
});

test("copy does not overclaim (SECURITY.md §12.1, §12)", () => {
  assert.match(DISCONNECT_EXPLAINER, /Cellar can no longer reach this account/);
  assert.doesNotMatch(DISCONNECT_EXPLAINER, /permission is removed|revoked at your bank/i);
  assert.match(DELETE_QUEUED, /queued/);
  assert.doesNotMatch(DELETE_QUEUED, /\b(deleted|complete|done)\b/i);
});

test("connectionIsStale follows the shared predicate", () => {
  const now = new Date("2026-10-26T12:00:00Z");
  const base = { status: "active", last_synced_at: "2026-10-26T06:00:00Z", consent_expires_at: "2027-10-01T00:00:00Z" };
  assert.strictEqual(connectionIsStale(base, now), false);
  assert.strictEqual(connectionIsStale({ ...base, last_synced_at: "2026-10-23T11:59:00Z" }, now), true); // over 72h
  assert.strictEqual(connectionIsStale({ ...base, status: "error" }, now), true);
  assert.strictEqual(connectionIsStale({ ...base, consent_expires_at: "2026-10-26T12:00:00Z" }, now), true);
  // Never synced: judged from created_at when the API sends it, not flagged when it does not.
  const fresh = { ...base, last_synced_at: null };
  assert.strictEqual(connectionIsStale({ ...fresh, created_at: "2026-10-26T10:00:00Z" }, now), false);
  assert.strictEqual(connectionIsStale({ ...fresh, created_at: "2026-10-22T00:00:00Z" }, now), true);
  assert.strictEqual(connectionIsStale(fresh, now), false);
  assert.strictEqual(connectionIsStale({ ...fresh, status: "consent_expired" }, now), true);
});
