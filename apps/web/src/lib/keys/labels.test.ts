import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceLabel } from "./labels.ts";

test("device labels name the browser and system, and stay within the server limit", () => {
  assert.equal(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"), "Safari · Mac");
  assert.equal(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36 Edg/120"), "Edge · Windows");
  assert.equal(deviceLabel(""), "Browser");
  assert.ok([...deviceLabel("x".repeat(500))].length <= 40);
});
