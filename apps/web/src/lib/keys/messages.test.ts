import assert from "node:assert/strict";
import { test } from "node:test";
import { KeysApiError } from "./api.ts";
import { keyErrorKind, keyErrorMessage, LOST_EVERYTHING, RESIDUALS, START_FRESH_EXPLAINER } from "./messages.ts";

test("API errors map by status and code", () => {
  assert.equal(keyErrorKind(new KeysApiError(401, "invalid_password")), "wrong_password");
  assert.equal(keyErrorKind(new KeysApiError(401, "unauthorized")), "signed_out");
  assert.equal(keyErrorKind(new KeysApiError(429, "rate_limited")), "rate_limited");
  assert.equal(keyErrorKind(new KeysApiError(410, "device_expired")), "expired");
  assert.equal(keyErrorKind(new KeysApiError(409, "device_limit")), "device_limit");
  assert.equal(keyErrorKind(new KeysApiError(409, "version_conflict")), "stale");
  assert.equal(keyErrorKind(new KeysApiError(403, "pop_failed")), "stale");
  assert.equal(keyErrorKind(new KeysApiError(0, "network")), "network");
  assert.equal(keyErrorKind(new KeysApiError(500, "internal_error")), "unknown");
});

test("unseal and flow errors map by code", () => {
  assert.equal(keyErrorKind({ name: "UnsealError", code: "bad_recovery_code" }), "bad_recovery_code");
  assert.equal(keyErrorKind({ name: "UnsealError", code: "bad_grant" }), "bad_recovery_code");
  assert.equal(keyErrorKind({ name: "UnsealError", code: "bad_safety_code" }), "bad_safety_code");
  assert.equal(keyErrorKind({ name: "KeyFlowError", code: "tenant_mismatch" }), "tenant_mismatch");
  assert.equal(keyErrorKind(new Error("anything")), "unknown");
  assert.equal(keyErrorKind(undefined), "unknown");
});

test("the message never echoes the error's own text", () => {
  const e = new Error("secret-value-123");
  assert.ok(!keyErrorMessage(e).includes("secret"));
});

test("privacy copy states the limits and makes no absolute claim", () => {
  const all = [...RESIDUALS, LOST_EVERYTHING, START_FRESH_EXPLAINER].join(" ");
  assert.match(all, /new data/);
  assert.match(all, /code that Cellar serves/);
  assert.doesNotMatch(all, /never see|can never|cannot ever|100%|unhackable|zero[- ]knowledge/i);
});
