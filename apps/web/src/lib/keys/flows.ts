"use client";
// Key flows for the web client (key-model spec §2.4-§2.8, user-key-design §2.3 and §4). Every private
// key stays in this module's memory or in the device store; the API gets public keys, sealed grants and
// the recovery blob only. The order inside each flow is part of the design:
//   - the recovery code is shown, and confirmed, BEFORE anything is uploaded;
//   - a grant is sealed for another device only through sealGrantForDevice, which takes the safety code;
//   - every change to who can read answers a proof-of-possession challenge the server sealed to the TSK;
//   - the tenant a device belongs to comes from the grant its owner sealed, not from the server.
import {
  answerChallenge,
  generateKeyPair,
  newRecoveryCode,
  openGrant,
  openRecoveryBlob,
  parseRecoveryCode,
  safetyCode,
  sealGrantForDevice,
  sealOwnGrant,
  sealRecoveryBlob,
  sodiumReady,
  UnsealError,
  type KeyPair,
  type Unlocked,
} from "@pane/unseal";
import { createKeysApi, KeysApiError, type DeviceInfo, type KeysApi, type KeysState } from "./api.ts";
import { forgetDevice, indexedDbKv, loadDevice, saveDevice, setDeviceId, type DeviceKv } from "./device-store.ts";
import { fromBase64 } from "./encoding.ts";

export interface KeysDeps {
  api: KeysApi;
  kv: DeviceKv;
}

export function browserDeps(): KeysDeps {
  return { api: createKeysApi(), kv: indexedDbKv() };
}

/** What the page should show. `unlocked` is the only state that holds keys. */
export type KeyStatus =
  | { kind: "no_key"; state: KeysState }
  | { kind: "needs_enrolment"; state: KeysState }
  | { kind: "pending"; state: KeysState; deviceId: string; expiresAt: string; safetyCode: string[] }
  | { kind: "unlocked"; state: KeysState; deviceId: string; unlocked: Unlocked };

export class KeyFlowError extends Error {
  readonly code: "tenant_mismatch" | "next_version_unknown" | "version_mismatch" | "device_lost";
  constructor(code: KeyFlowError["code"]) {
    super(code);
    this.name = "KeyFlowError";
    this.code = code;
  }
}

const toKeyPair = (k: { publicKey: Uint8Array; privateKey: Uint8Array }): KeyPair => ({ version: 0, publicKey: k.publicKey, privateKey: k.privateKey });

/** Work out where this browser stands, and unlock it if it can be. Reads only; opens the grant locally. */
export async function inspect(deps: KeysDeps): Promise<KeyStatus> {
  await sodiumReady;
  const state = await deps.api.state();
  if (state.tsk === null) {
    // The server reporting no key does not delete the device record; the next setup overwrites it.
    return { kind: "no_key", state };
  }
  const local = await loadDevice(deps.kv, state.tenantId);
  const info = local?.deviceId ? state.devices.find((d) => d.id === local.deviceId) : undefined;
  if (!local || !local.deviceId || !info) return { kind: "needs_enrolment", state };

  if (info.status === "pending") {
    return { kind: "pending", state, deviceId: info.id, expiresAt: info.expiresAt, safetyCode: safetyCode(state.tenantId, local.keys.publicKey) };
  }
  if (info.status !== "active") {
    // Rejected, expired or revoked: this key is dead. A new device key is made on the next enrolment.
    await forgetDevice(deps.kv, state.tenantId);
    return { kind: "needs_enrolment", state };
  }
  const grant = await deps.api.readGrant(info.id);
  if (grant === null) return { kind: "needs_enrolment", state };
  const unlocked = openGrant(grant.grant, toKeyPair(local.keys));
  // The grant's owner sealed the tenant id; the server's claim must agree (user-key-design §2.3).
  if (unlocked.tenant !== state.tenantId) throw new KeyFlowError("tenant_mismatch");
  return { kind: "unlocked", state, deviceId: info.id, unlocked };
}

// --- First device ---------------------------------------------------------------------------------

/** Everything for the first device, made in memory. Nothing is uploaded until `commitFirstDevice`. */
export interface FirstDeviceDraft {
  tenantId: string;
  version: number;
  tsk: KeyPair;
  device: KeyPair;
  words: string[];
  entropy: Uint8Array;
}

export async function draftFirstDevice(state: KeysState): Promise<FirstDeviceDraft> {
  await sodiumReady;
  // The server numbers the key (1, or the retired maximum + 1 after a start-fresh, spec §2.8); never guess it.
  const version = state.nextVersion;
  if (version === undefined) throw new KeyFlowError("next_version_unknown");
  const code = newRecoveryCode();
  return { tenantId: state.tenantId, version, tsk: generateKeyPair(version), device: generateKeyPair(), words: code.words, entropy: code.entropy };
}

/** The user has saved the code: seal the grant and recovery blob, store the device key, then R2. */
export async function commitFirstDevice(deps: KeysDeps, draft: FirstDeviceDraft, password: string, label: string): Promise<void> {
  await sodiumReady;
  const unlocked: Unlocked = { tenant: draft.tenantId, keyring: new Map([[draft.version, draft.tsk]]) };
  const grant = sealOwnGrant(unlocked, draft.device);
  const recovery = sealRecoveryBlob(unlocked, draft.entropy);
  await saveDevice(deps.kv, draft.tenantId, draft.device);
  try {
    const r = await deps.api.init({ password, version: draft.version, tskPub: draft.tsk.publicKey, devicePub: draft.device.publicKey, label, grant, recovery });
    if (r.version !== draft.version) {
      // The server numbered the key differently from the grant: records would not open. Never leave that half-done.
      await forgetDevice(deps.kv, draft.tenantId);
      throw new KeyFlowError("next_version_unknown");
    }
    await setDeviceId(deps.kv, draft.tenantId, r.deviceId);
  } catch (e) {
    if (!(e instanceof KeyFlowError)) await forgetDevice(deps.kv, draft.tenantId);
    // The server's next version moved since the draft: the sealed material is for the wrong number. Never retry it.
    if (e instanceof KeysApiError && e.status === 409 && e.code === "version_mismatch") throw new KeyFlowError("version_mismatch");
    throw e;
  }
}

// --- New device -----------------------------------------------------------------------------------

/** R4: generate this browser's device key and ask to be approved. Needs the fresh password. */
export async function requestEnrolment(deps: KeysDeps, state: KeysState, password: string, label: string): Promise<void> {
  await sodiumReady;
  const device = generateKeyPair();
  await saveDevice(deps.kv, state.tenantId, device);
  try {
    const r = await deps.api.enrol({ password, devicePub: device.publicKey, label });
    await setDeviceId(deps.kv, state.tenantId, r.deviceId);
  } catch (e) {
    await forgetDevice(deps.kv, state.tenantId);
    throw e;
  }
}

/** The user gave up waiting, or wants the recovery code instead. */
export async function cancelEnrolment(deps: KeysDeps, state: KeysState, deviceId: string): Promise<void> {
  try {
    await deps.api.reject(deviceId);
  } catch {
    // Already terminal: the server list is the truth next time.
  }
  await forgetDevice(deps.kv, state.tenantId);
}

// --- Approving another device -----------------------------------------------------------------------

export interface PendingDevice {
  info: DeviceInfo;
  /** Computed here from the devicePub the server sent, with the tenant from our own grant. */
  safetyCode: string[];
}

export function pendingDevices(state: KeysState, unlocked: Unlocked): PendingDevice[] {
  return state.devices
    .filter((d) => d.status === "pending" && d.devicePub !== undefined)
    .map((info) => ({ info, safetyCode: safetyCode(unlocked.tenant, fromBase64(info.devicePub!)) }));
}

async function proof(deps: KeysDeps, unlocked: Unlocked, purpose: "grant" | "revoke" | "recovery") {
  const c = await deps.api.challenge(purpose);
  const nonce = answerChallenge(unlocked, { version: c.version, box: c.box }, { purpose });
  return { challengeId: c.challengeId, version: c.version, nonce };
}

/**
 * The user compared the two screens and pressed "They match". `confirmedCode` is the code shown to them;
 * sealGrantForDevice recomputes it from the devicePub and refuses on any difference.
 */
export async function approveDevice(deps: KeysDeps, unlocked: Unlocked, approverDeviceId: string, p: PendingDevice): Promise<void> {
  await sodiumReady;
  const grant = sealGrantForDevice(unlocked, fromBase64(p.info.devicePub!), p.safetyCode);
  const pop = await proof(deps, unlocked, "grant");
  await deps.api.grant({ deviceId: p.info.id, version: pop.version, grant, challengeId: pop.challengeId, nonce: pop.nonce, approvedBy: approverDeviceId });
}

export async function rejectDevice(deps: KeysDeps, deviceId: string): Promise<void> {
  await deps.api.reject(deviceId);
}

export async function revokeDevice(deps: KeysDeps, unlocked: Unlocked, deviceId: string): Promise<void> {
  const pop = await proof(deps, unlocked, "revoke");
  await deps.api.revoke({ deviceId, challengeId: pop.challengeId, nonce: pop.nonce });
}

// --- Recovery ---------------------------------------------------------------------------------------

/** "Restore with my recovery code": no device left. The code is checked before any device is created. */
export async function restoreWithRecovery(deps: KeysDeps, state: KeysState, password: string, codeInput: string, label: string): Promise<void> {
  await sodiumReady;
  const entropy = parseRecoveryCode(codeInput);
  const rec = await deps.api.readRecovery(password);
  const unlocked = openRecoveryBlob(rec.blob, rec, entropy);
  if (unlocked.tenant !== state.tenantId) throw new KeyFlowError("tenant_mismatch");

  const device = generateKeyPair();
  await saveDevice(deps.kv, state.tenantId, device);
  let deviceId: string | null = null;
  try {
    deviceId = (await deps.api.enrol({ password, devicePub: device.publicKey, label })).deviceId;
    await setDeviceId(deps.kv, state.tenantId, deviceId);
    const pop = await proof(deps, unlocked, "grant");
    await deps.api.grant({ deviceId, version: pop.version, grant: sealOwnGrant(unlocked, device), challengeId: pop.challengeId, nonce: pop.nonce, approvedBy: deviceId });
  } catch (e) {
    if (deviceId !== null) await deps.api.reject(deviceId).catch(() => undefined);
    await forgetDevice(deps.kv, state.tenantId);
    throw e;
  }
}

export interface RecoveryDraft {
  words: string[];
  entropy: Uint8Array;
}

export async function draftRecoveryCode(): Promise<RecoveryDraft> {
  await sodiumReady;
  const c = newRecoveryCode();
  return { words: c.words, entropy: c.entropy };
}

/** R14, after the user confirmed they saved the new code: the old blob is destroyed by this call. */
export async function replaceRecoveryCode(deps: KeysDeps, unlocked: Unlocked, draft: RecoveryDraft): Promise<void> {
  await sodiumReady;
  const recovery = sealRecoveryBlob(unlocked, draft.entropy);
  const pop = await proof(deps, unlocked, "recovery");
  await deps.api.replaceRecovery({ tskVersion: pop.version, recovery, challengeId: pop.challengeId, nonce: pop.nonce });
}

/**
 * "Start fresh" (R15). The device key here is dead afterwards. Returns the version the next key must
 * have, so setting up straight away does not depend on the state route knowing it.
 */
export async function startFresh(deps: KeysDeps, state: KeysState, password: string): Promise<{ nextVersion: number; purgeAfter: string }> {
  const r = await deps.api.reset(password);
  await forgetDevice(deps.kv, state.tenantId);
  return { nextVersion: r.retiredMaxVersion + 1, purgeAfter: r.purgeAfter };
}

export { KeysApiError, UnsealError };
