// The key flows end to end against e2e/keys-server.mjs: an in-memory server that behaves like the key
// routes of apps/api (closed bodies, fresh password, sealed single-use proof of possession, 15-minute
// pending devices). Two "browsers" are two device stores. Synthetic data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createKeysApi, KeysApiError, type FetchLike } from "./api.ts";
import { loadDevice, memoryKv } from "./device-store.ts";
import { fromBase64 } from "./encoding.ts";
import {
  approveDevice,
  commitFirstDevice,
  draftFirstDevice,
  draftRecoveryCode,
  inspect,
  pendingDevices,
  replaceRecoveryCode,
  requestEnrolment,
  restoreWithRecovery,
  revokeDevice,
  startFresh,
  type KeysDeps,
  type KeyStatus,
} from "./flows.ts";
import { keyErrorKind } from "./messages.ts";
import { openRow } from "./records.ts";
import { createKeysServer, PASSWORD, TENANT_ID } from "../../../e2e/keys-server.mjs";

function world() {
  let clock = Date.parse("2026-10-11T12:00:00Z");
  const server = createKeysServer({ now: () => clock });
  const fetchFn: FetchLike = async (input, init) => {
    const url = new URL(input, "http://pane.test");
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const r = await server.handle(init?.method ?? "GET", url.pathname, url.searchParams, body);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  };
  const browser = (): KeysDeps => ({ api: createKeysApi(fetchFn), kv: memoryKv() });
  return { server, browser, advance: (ms: number) => void (clock += ms) };
}

const setup = async (deps: KeysDeps) => {
  const status = await inspect(deps);
  assert.equal(status.kind, "no_key");
  const draft = await draftFirstDevice(status.state);
  await commitFirstDevice(deps, draft, PASSWORD, "Chrome · Mac");
  return draft;
};
const unlocked = async (deps: KeysDeps) => {
  const s = await inspect(deps);
  assert.equal(s.kind, "unlocked");
  return s as Extract<KeyStatus, { kind: "unlocked" }>;
};
const rejects = async (p: Promise<unknown>) => p.then(() => assert.fail("expected a rejection"), (e) => e);

/** Nothing secret, in base64, hex or as the recovery words, appears in any request the fake server saw. */
function assertNoLeak(w: ReturnType<typeof world>, secrets: Uint8Array[], words: string[]) {
  const dump = w.server.state.log.join("\n") + JSON.stringify([...w.server.state.devices.values()].map((d: { pub: Buffer }) => d.pub.toString("base64")));
  for (const secret of secrets) {
    for (const form of [Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("hex")]) assert.ok(!dump.includes(form), "a secret reached the server");
  }
  assert.ok(!dump.includes(words.join(" ")));
}

test("first device: the key is made, the recovery code confirmed, and nothing secret reaches the server", async () => {
  const w = world();
  const a = w.browser();
  const draft = await setup(a);
  const s = await unlocked(a);
  assert.equal(s.unlocked.tenant, TENANT_ID);
  assert.equal(s.unlocked.keyring.size, 1);

  const secrets = [draft.tsk.privateKey, draft.device.privateKey, draft.entropy, new TextEncoder().encode(draft.words.join(" "))];
  assertNoLeak(w, secrets, draft.words);
  // The device private key is only at rest wrapped, under a non-extractable key.
  assert.equal((await a.kv.get(TENANT_ID))?.wrapKey.extractable, false);
});

test("a wrong password at the end of setup creates nothing and leaves this browser with no key", async () => {
  const w = world();
  const a = w.browser();
  const status = await inspect(a);
  const draft = await draftFirstDevice(status.state);
  const e = await rejects(commitFirstDevice(a, draft, "wrong", "x"));
  assert.equal(keyErrorKind(e), "wrong_password");
  assert.equal(w.server.state.keys.length, 0);
  assert.equal(await loadDevice(a.kv, TENANT_ID), null);
  assert.equal((await inspect(a)).kind, "no_key");
});

test("new device: safety codes match on both screens, approval unlocks it, and it opens a sealed record", async () => {
  const w = world();
  const a = w.browser();
  const b = w.browser();
  const draft = await setup(a);
  const rowId = "a1111111-1111-4111-8111-111111111111";
  const sealed = w.server.seal("accounts", rowId, { name: "Sandbox Checking", mask: "0001" })!;

  assert.equal((await inspect(b)).kind, "needs_enrolment");
  await requestEnrolment(b, (await inspect(b)).state, PASSWORD, "Firefox · Linux");
  const waiting = await inspect(b);
  assert.equal(waiting.kind, "pending");
  assert.equal((waiting as Extract<KeyStatus, { kind: "pending" }>).safetyCode.length, 8);

  const sa = await unlocked(a);
  const [req] = pendingDevices(sa.state, sa.unlocked);
  assert.equal(pendingDevices(sa.state, sa.unlocked).length, 1);
  assert.deepEqual(req!.safetyCode, (waiting as Extract<KeyStatus, { kind: "pending" }>).safetyCode);

  await approveDevice(a, sa.unlocked, sa.deviceId, req!);
  const sb = await unlocked(b);
  assert.equal(sb.unlocked.tenant, TENANT_ID);
  const fields = openRow(sb.unlocked, "accounts", rowId, new Uint8Array(sealed));
  assert.deepEqual(fields, { name: "Sandbox Checking", mask: "0001" });
  assert.equal((await unlocked(a)).state.devices.filter((d) => d.status === "active").length, 2);
  assertNoLeak(w, [draft.tsk.privateKey, draft.device.privateKey, draft.entropy], draft.words);
});

test("a device key the server swapped in shows the approver a different code, and approval is refused for a code that doesn't match", async () => {
  const w = world();
  const a = w.browser();
  const b = w.browser();
  await setup(a);
  await requestEnrolment(b, (await inspect(b)).state, PASSWORD, "Browser");
  const onB = (await inspect(b)) as Extract<KeyStatus, { kind: "pending" }>;

  // The server substitutes its own device key for the pending one.
  const [pending] = [...w.server.state.devices.values()].filter((d: { status: string }) => d.status === "pending");
  pending.pub = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));

  const sa = await unlocked(a);
  const [req] = pendingDevices(sa.state, sa.unlocked);
  assert.notDeepEqual(req!.safetyCode, onB.safetyCode, "the user would see two different codes");

  // Even if the user pressed "match" on a code that isn't the key's, the seal step refuses.
  const forged = { ...req!, safetyCode: onB.safetyCode };
  const e = await rejects(approveDevice(a, sa.unlocked, sa.deviceId, forged));
  assert.equal(keyErrorKind(e), "bad_safety_code");
  assert.equal(w.server.state.grants.has(pending.id), false);
});

test("recovery code restores a browser with no device, and a wrong code creates no device", async () => {
  const w = world();
  const a = w.browser();
  const draft = await setup(a);
  const rowId = "a2222222-2222-4222-8222-222222222222";
  const sealed = w.server.seal("accounts", rowId, { name: "Savings", mask: "0002" })!;
  const devicesBefore = w.server.state.devices.size;

  const c = w.browser();
  // Swap word 0 for a different valid word. A fixed "abandon" was a no-op whenever the mnemonic already started with it (1 in 2048).
  const wrong = draft.words.map((x, i) => (i === 0 ? (x === "abandon" ? "ability" : "abandon") : x)).join(" ");
  assert.notEqual(wrong, draft.words.join(" "));
  const e = await rejects(restoreWithRecovery(c, (await inspect(c)).state, PASSWORD, wrong, "Edge · Windows"));
  assert.equal(keyErrorKind(e), "bad_recovery_code");
  assert.equal(w.server.state.devices.size, devicesBefore, "no device was created for a wrong code");
  const typo = await rejects(restoreWithRecovery(c, (await inspect(c)).state, PASSWORD, "not a real code", "x"));
  assert.equal(keyErrorKind(typo), "bad_recovery_code");

  await restoreWithRecovery(c, (await inspect(c)).state, PASSWORD, draft.words.join(" ").toUpperCase(), "Edge · Windows");
  const sc = await unlocked(c);
  assert.deepEqual(openRow(sc.unlocked, "accounts", rowId, new Uint8Array(sealed)), { name: "Savings", mask: "0002" });
  const self = [...w.server.state.devices.values()].find((d: { id: string }) => d.id === sc.deviceId);
  assert.equal(self.approvedBy, self.id, "a recovery restore is a self-grant");
  assertNoLeak(w, [draft.tsk.privateKey, draft.device.privateKey, draft.entropy], draft.words);
});

test("a wrong password stops a recovery restore before the blob is read", async () => {
  const w = world();
  const a = w.browser();
  const draft = await setup(a);
  const c = w.browser();
  const e = await rejects(restoreWithRecovery(c, (await inspect(c)).state, "nope", draft.words.join(" "), "x"));
  assert.equal(keyErrorKind(e), "wrong_password");
});

test("regenerating the code: the old code stops working and the new one restores", async () => {
  const w = world();
  const a = w.browser();
  const first = await setup(a);
  const sa = await unlocked(a);
  const next = await draftRecoveryCode();
  await replaceRecoveryCode(a, sa.unlocked, next);

  const old = w.browser();
  const e = await rejects(restoreWithRecovery(old, (await inspect(old)).state, PASSWORD, first.words.join(" "), "x"));
  assert.equal(keyErrorKind(e), "bad_recovery_code");
  const fresh = w.browser();
  await restoreWithRecovery(fresh, (await inspect(fresh)).state, PASSWORD, next.words.join(" "), "x");
  assert.equal((await inspect(fresh)).kind, "unlocked");
});

test("revoking a device locks it out; its next visit asks to enrol again", async () => {
  const w = world();
  const a = w.browser();
  const b = w.browser();
  await setup(a);
  await requestEnrolment(b, (await inspect(b)).state, PASSWORD, "B");
  const sa0 = await unlocked(a);
  await approveDevice(a, sa0.unlocked, sa0.deviceId, pendingDevices(sa0.state, sa0.unlocked)[0]!);
  const sb = await unlocked(b);

  const sa = await unlocked(a);
  await revokeDevice(a, sa.unlocked, sb.deviceId);
  assert.equal((await inspect(b)).kind, "needs_enrolment");
  assert.equal(await loadDevice(b.kv, TENANT_ID), null, "the dead device key is forgotten");
  assert.equal((await inspect(a)).kind, "unlocked");
});

test("a pending request that is not approved in 15 minutes expires", async () => {
  const w = world();
  const a = w.browser();
  const b = w.browser();
  await setup(a);
  await requestEnrolment(b, (await inspect(b)).state, PASSWORD, "B");
  assert.equal((await inspect(b)).kind, "pending");
  w.advance(16 * 60_000);
  assert.equal((await inspect(b)).kind, "needs_enrolment");
  const sa = await unlocked(a);
  assert.equal(pendingDevices(sa.state, sa.unlocked).length, 0);
});

test("start fresh retires the key, ends every device, and the next key continues from the retired version", async () => {
  const w = world();
  const a = w.browser();
  const old = await setup(a);
  const rowId = "a3333333-3333-4333-8333-333333333333";
  const c = w.browser();
  const { nextVersion } = await startFresh(c, (await inspect(c)).state, PASSWORD);
  assert.equal(nextVersion, 2);
  assert.equal((await inspect(a)).kind, "no_key", "the server has no key for the old device");
  assert.ok(await loadDevice(a.kv, TENANT_ID), "a server claim does not delete the device key; the next setup overwrites it");

  // A reload gives the version from state alone: no carry of the reset response.
  const fresh = await inspect(c);
  assert.equal(fresh.kind, "no_key");
  assert.equal(fresh.state.nextVersion, 2);
  const draft = await draftFirstDevice(fresh.state);
  assert.equal(draft.version, 2);
  await commitFirstDevice(c, draft, PASSWORD, "C");
  const sc = await unlocked(c);
  const sealed = w.server.seal("accounts", rowId, { name: "After reset", mask: null })!;
  assert.deepEqual(openRow(sc.unlocked, "accounts", rowId, new Uint8Array(sealed)), { name: "After reset", mask: null });
  // The old recovery code opens nothing now.
  const d = w.browser();
  const e = await rejects(restoreWithRecovery(d, (await inspect(d)).state, PASSWORD, old.words.join(" "), "x"));
  assert.ok(e instanceof Error);
});

test("the API client surfaces a status and a code only", async () => {
  const w = world();
  const a = w.browser();
  const e = await rejects(a.api.enrol({ password: "x", devicePub: new Uint8Array(32).fill(7), label: "x" }));
  assert.ok(e instanceof KeysApiError);
  assert.equal(typeof e.status, "number");
  assert.equal(fromBase64("AAAA").length, 3);
});

test("draft refuses to guess the version when state does not give one", async () => {
  const w = world();
  const status = await inspect(w.browser());
  const { nextVersion: _omit, ...bare } = status.state;
  assert.equal(keyErrorKind(await rejects(draftFirstDevice(bare))), "next_version_unknown");
});

test("init sends the version the draft sealed to", async () => {
  const w = world();
  const a = w.browser();
  const status = await inspect(a);
  const draft = await draftFirstDevice(status.state);
  await commitFirstDevice(a, draft, PASSWORD, "x");
  const sent = w.server.state.log.map((l: string) => JSON.parse(l)).find((b: { tskPub?: unknown } | null) => b && b.tskPub);
  assert.equal(sent.version, draft.version);
  assert.equal(sent.version, 1);
});

test("a stale version gets version_mismatch, writes nothing, and a new draft completes", async () => {
  const w = world();
  const a = w.browser();
  const status = await inspect(a);
  const stale = await draftFirstDevice(status.state);
  stale.version = 7; // the server's next version moved under the draft
  const e = await rejects(commitFirstDevice(a, stale, PASSWORD, "x"));
  assert.equal(keyErrorKind(e), "version_mismatch");
  assert.equal(w.server.state.keys.length, 0);
  assert.equal(await loadDevice(a.kv, TENANT_ID), null, "the unused device key is forgotten");
  const again = await draftFirstDevice((await inspect(a)).state);
  await commitFirstDevice(a, again, PASSWORD, "x");
  assert.equal((await unlocked(a)).unlocked.keyring.size, 1);
});
