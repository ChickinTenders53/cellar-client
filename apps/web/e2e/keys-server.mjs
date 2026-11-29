// An in-memory stand-in for the key routes of apps/api (key-model spec §2.2, R1-R4, R6-R10, R13-R15),
// faithful where the web client depends on it: closed request bodies, the fresh password, a proof of
// possession the server SEALS to the TSK and later checks (single use, purpose bound), pending devices
// that expire after 15 minutes, a grant that exists only for an active device, and a recovery blob that
// is replaced. Like the real server it stores public keys, sealed grants and the blob, and nothing else.
// It also seals accounts to the TSK on read, as the worker does at ingest. Synthetic data only.
// Used by e2e/stub-api.mjs (Playwright) and by src/lib/keys/flows.test.ts (no HTTP).
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { encodeChallenge, sealChallenge, sealRecord, sodiumReady } from "@pane/seal";

export const TENANT_ID = "11111111-1111-4111-8111-111111111111";
export const PASSWORD = "correct horse battery staple";
const PENDING_MS = 15 * 60_000;

const KEYS = {
  init: ["password", "version", "tskPub", "devicePub", "client", "label", "grant", "recovery"],
  challenge: ["purpose"],
  enrol: ["password", "devicePub", "client", "label"],
  grant: ["deviceId", "version", "grant", "challengeId", "nonce", "approvedBy"],
  reject: ["deviceId"],
  revoke: ["deviceId", "challengeId", "nonce"],
  recoveryRead: ["password", "previous"],
  recoveryReplace: ["tskVersion", "salt", "opslimit", "memlimit", "blob", "challengeId", "nonce"],
  reset: ["password", "confirm"],
  recoveryObj: ["salt", "opslimit", "memlimit", "blob"],
};
const PURPOSES = ["grant", "rotate", "revoke", "recovery"];
const err = (status, error) => ({ status, body: { error } });
const ok = (body) => ({ status: 200, body });
const closed = (b, allowed) => b !== null && typeof b === "object" && !Array.isArray(b) && Object.keys(b).every((k) => allowed.includes(k));
const b64 = (v, min, max) => {
  if (typeof v !== "string" || v === "") return null;
  const buf = Buffer.from(v, "base64");
  return buf.toString("base64") === v && buf.length >= min && buf.length <= max ? buf : null;
};

export function createKeysServer({ now = () => Date.now() } = {}) {
  const s = {
    keys: [], // {version, pub: Buffer, retired}
    devices: new Map(), // id -> row
    grants: new Map(), // device id -> {version, box}
    blobs: [], // {generation, tskVersion, salt, opslimit, memlimit, blob, retiredAt, purgeAfter}
    resets: [],
    pop: new Map(), // challengeId -> {purpose, version, nonceHash}
    log: [], // every request body seen, for the "no secret reaches the server" assertion
  };
  const current = () => s.keys.find((k) => !k.retired) ?? null;
  const sweep = () => {
    for (const d of s.devices.values()) if (d.status === "pending" && d.expiresAt <= now()) d.status = "expired";
  };
  const list = () =>
    [...s.devices.values()].map((d) => ({
      id: d.id,
      client: d.client,
      label: d.label,
      status: d.status,
      credentialType: d.credentialType ?? "session",
      createdAt: new Date(d.createdAt).toISOString(),
      expiresAt: new Date(d.expiresAt).toISOString(),
      approvedAt: d.approvedAt ? new Date(d.approvedAt).toISOString() : null,
      approvedBy: d.approvedBy,
      revokedAt: d.revokedAt ? new Date(d.revokedAt).toISOString() : null,
      ...(d.status === "pending" ? { devicePub: d.pub.toString("base64") } : {}),
    }));
  const recovery = (b) => {
    if (!closed(b, KEYS.recoveryObj)) return null;
    const salt = b64(b.salt, 16, 16);
    const blob = b64(b.blob, 41, 16384);
    if (!salt || !blob || !Number.isInteger(b.opslimit) || b.opslimit < 2 || b.opslimit > 4) return null;
    if (!Number.isInteger(b.memlimit) || b.memlimit < 64 * 1024 * 1024 || b.memlimit > 256 * 1024 * 1024) return null;
    return { salt, opslimit: b.opslimit, memlimit: b.memlimit, blob };
  };
  const putBlob = (r, tskVersion) => {
    const generation = Math.max(0, ...s.blobs.map((x) => x.generation)) + 1;
    s.blobs = s.blobs.filter((x) => x.retiredAt !== null);
    s.blobs.push({ generation, tskVersion, ...r, retiredAt: null, purgeAfter: null });
  };
  const requirePop = (b, purpose, version) => {
    const c = s.pop.get(b.challengeId);
    s.pop.delete(b.challengeId); // single use, whether or not the answer is right
    const nonce = b64(b.nonce, 32, 32);
    const good =
      c && nonce && c.purpose === purpose && c.version === version && timingSafeEqual(createHash("sha256").update(nonce).digest(), c.nonceHash);
    return good ? null : err(403, "pop_failed");
  };
  const nextVersion = () => Math.max(0, ...s.keys.map((k) => k.version)) + 1;
  const password = (b) => (b.password === PASSWORD ? null : err(401, "invalid_password"));

  async function handle(method, path, query, body) {
    await sodiumReady;
    s.log.push(JSON.stringify(body ?? null));
    sweep();
    const route = `${method} ${path}`;
    if (route === "GET /v1/keys/state") {
      const k = current();
      const r = s.blobs.find((x) => x.retiredAt === null);
      const z = s.resets.at(-1);
      return ok({
        tenantId: TENANT_ID,
        tsk: k ? { version: k.version, pub: k.pub.toString("base64") } : null,
        devices: list(),
        recovery: r ? { generation: r.generation, tskVersion: r.tskVersion, createdAt: new Date().toISOString() } : null,
        reset: z ? { id: z.id, purgeAfter: new Date(z.purgeAfter).toISOString() } : null,
        ...(k ? {} : { nextVersion: nextVersion() }),
      });
    }
    if (route === "GET /v1/keys/devices") return ok({ devices: list() });
    if (route === "GET /v1/keys/devices/grant") {
      const d = s.devices.get(query.get("deviceId"));
      if (!d) return err(404, "not_found");
      if (d.status === "pending") return err(404, "pending");
      const g = s.grants.get(d.id);
      if (d.status !== "active" || !g) return err(410, d.status);
      return ok({ version: g.version, grant: g.box.toString("base64") });
    }
    if (method !== "POST" || body === null || typeof body !== "object") return err(404, "not_found");

    if (path === "/v1/keys/init") {
      if (!closed(body, KEYS.init)) return err(400, "bad_request");
      const bad = password(body);
      if (bad) return bad;
      const tskPub = b64(body.tskPub, 32, 32);
      const devicePub = b64(body.devicePub, 32, 32);
      const grant = b64(body.grant, 48, 16384);
      const rec = recovery(body.recovery);
      if (!tskPub || !devicePub || !grant || !rec || body.client !== "web") return err(400, "bad_request");
      if (current()) return err(409, "tsk_exists");
      if (!Number.isInteger(body.version) || body.version < 1 || body.version > 65535) return err(400, "bad_request");
      const version = nextVersion();
      if (body.version !== version) return err(409, "version_mismatch");
      s.keys.push({ version, pub: tskPub, retired: false });
      const id = randomUUID();
      s.devices.set(id, { id, pub: devicePub, client: "web", label: body.label ?? null, status: "active", createdAt: now(), expiresAt: now() + PENDING_MS, approvedAt: now(), approvedBy: id, revokedAt: null });
      s.grants.set(id, { version, box: grant });
      putBlob(rec, version);
      return ok({ deviceId: id, version });
    }
    if (path === "/v1/keys/challenge") {
      if (!closed(body, KEYS.challenge) || !PURPOSES.includes(body.purpose)) return err(400, "bad_request");
      const k = current();
      if (!k) return err(409, "no_sealing_key");
      const nonce = randomBytes(32);
      const box = sealChallenge(new Uint8Array(k.pub), encodeChallenge(TENANT_ID, body.purpose, k.version, new Uint8Array(nonce)));
      const challengeId = randomUUID();
      s.pop.set(challengeId, { purpose: body.purpose, version: k.version, nonceHash: createHash("sha256").update(nonce).digest() });
      return ok({ challengeId, version: k.version, box: Buffer.from(box).toString("base64") });
    }
    if (path === "/v1/keys/devices") {
      if (!closed(body, KEYS.enrol)) return err(400, "bad_request");
      const bad = password(body);
      if (bad) return bad;
      const pub = b64(body.devicePub, 32, 32);
      if (!pub || body.client !== "web") return err(400, "bad_request");
      if (!current()) return err(409, "no_sealing_key");
      if ([...s.devices.values()].some((d) => d.pub.equals(pub))) return err(409, "device_exists");
      if ([...s.devices.values()].filter((d) => d.status === "pending").length >= 3) return err(409, "device_limit");
      const id = randomUUID();
      s.devices.set(id, { id, pub, client: "web", label: body.label ?? null, status: "pending", createdAt: now(), expiresAt: now() + PENDING_MS, approvedAt: null, approvedBy: null, revokedAt: null });
      return ok({ deviceId: id, expiresAt: new Date(now() + PENDING_MS).toISOString() });
    }
    if (path === "/v1/keys/devices/grant") {
      if (!closed(body, KEYS.grant)) return err(400, "bad_request");
      const k = current();
      if (!k) return err(409, "no_sealing_key");
      const pop = requirePop(body, "grant", k.version);
      if (pop) return pop;
      const grant = b64(body.grant, 48, 16384);
      const d = s.devices.get(body.deviceId);
      if (!grant || !Number.isInteger(body.version)) return err(400, "bad_request");
      if (body.version !== k.version) return err(409, "version_conflict");
      if (!d) return err(404, "not_found");
      if (d.status === "expired") return err(410, "device_expired");
      if (d.status !== "pending") return err(409, "device_not_pending");
      const approver = body.approvedBy ?? d.id;
      if (approver !== d.id && s.devices.get(approver)?.status !== "active") return err(400, "bad_request");
      d.status = "active";
      d.approvedAt = now();
      d.approvedBy = approver;
      s.grants.set(d.id, { version: k.version, box: grant });
      return ok({ deviceId: d.id, version: k.version });
    }
    if (path === "/v1/keys/devices/reject") {
      if (!closed(body, KEYS.reject)) return err(400, "bad_request");
      const d = s.devices.get(body.deviceId);
      if (!d) return err(404, "not_found");
      if (d.status === "expired") return err(410, "device_expired");
      if (d.status !== "pending") return err(409, "device_not_pending");
      d.status = "rejected";
      return ok({ deviceId: d.id });
    }
    if (path === "/v1/keys/devices/revoke") {
      if (!closed(body, KEYS.revoke)) return err(400, "bad_request");
      const k = current();
      if (!k) return err(409, "no_sealing_key");
      const pop = requirePop(body, "revoke", k.version);
      if (pop) return pop;
      const d = s.devices.get(body.deviceId);
      if (!d) return err(404, "not_found");
      if (d.status !== "active") return err(409, "device_not_active");
      d.status = "revoked";
      d.revokedAt = now();
      s.grants.delete(d.id);
      return ok({ deviceId: d.id, rotationRecommended: true });
    }
    if (path === "/v1/keys/recovery/read") {
      if (!closed(body, KEYS.recoveryRead)) return err(400, "bad_request");
      const bad = password(body);
      if (bad) return bad;
      const r = s.blobs.find((x) => x.retiredAt === null);
      if (!r) return err(404, "not_found");
      return ok({ generation: r.generation, tskVersion: r.tskVersion, kdfAlg: 2, salt: r.salt.toString("base64"), opslimit: r.opslimit, memlimit: r.memlimit, blob: r.blob.toString("base64") });
    }
    if (path === "/v1/keys/recovery") {
      if (!closed(body, KEYS.recoveryReplace)) return err(400, "bad_request");
      const k = current();
      if (!k) return err(409, "no_sealing_key");
      const pop = requirePop(body, "recovery", k.version);
      if (pop) return pop;
      const rec = recovery({ salt: body.salt, opslimit: body.opslimit, memlimit: body.memlimit, blob: body.blob });
      if (!rec || body.tskVersion !== k.version) return err(rec ? 409 : 400, rec ? "version_conflict" : "bad_request");
      putBlob(rec, k.version);
      return ok({ generation: s.blobs.at(-1).generation });
    }
    if (path === "/v1/keys/reset") {
      if (!closed(body, KEYS.reset) || body.confirm !== "start-fresh") return err(400, "bad_request");
      const bad = password(body);
      if (bad) return bad;
      const k = current();
      if (!k) return err(409, "no_sealing_key");
      k.retired = true;
      for (const d of s.devices.values()) {
        if (d.status === "pending") d.status = "rejected";
        else if (d.status === "active") ((d.status = "revoked"), (d.revokedAt = now()));
      }
      s.grants.clear();
      for (const b of s.blobs) if (b.retiredAt === null) ((b.retiredAt = now()), (b.purgeAfter = now() + 30 * 86_400_000));
      const z = { id: randomUUID(), purgeAfter: now() + 30 * 86_400_000 };
      s.resets.push(z);
      return ok({ resetId: z.id, purgeAfter: new Date(z.purgeAfter).toISOString(), retiredMaxVersion: k.version });
    }
    return err(404, "not_found");
  }

  /** Seals `fields` for a row to the current TSK, as the worker does at ingest; null when the tenant has no key. */
  function seal(table, id, fields) {
    const k = current();
    return k ? Buffer.from(sealRecord({ version: k.version, publicKey: new Uint8Array(k.pub) }, { tenant: TENANT_ID, table, id }, fields)) : null;
  }

  /** R5/R11 (token routes): the spreadsheet token's own device. One live device per token, like the real route. */
  const tokenDevice = () => [...s.devices.values()].filter((d) => d.credentialType === "spreadsheet_token").at(-1) ?? null;
  async function tokenEnrol(body) {
    await sodiumReady;
    sweep();
    if (!closed(body, ["devicePub", "client", "label"])) return err(400, "bad_request");
    const pub = b64(body.devicePub, 32, 32);
    if (!pub || body.client !== "excel") return err(400, "bad_request");
    if (!current()) return err(409, "no_sealing_key");
    const live = tokenDevice();
    if (live && (live.status === "pending" || live.status === "active")) return err(409, "device_exists");
    const id = randomUUID();
    s.devices.set(id, { id, pub, client: "excel", credentialType: "spreadsheet_token", label: body.label ?? null, status: "pending", createdAt: now(), expiresAt: now() + PENDING_MS, approvedAt: null, approvedBy: null, revokedAt: null });
    return ok({ deviceId: id, expiresAt: new Date(now() + PENDING_MS).toISOString() });
  }
  function tokenState() {
    sweep();
    const k = current();
    const d = tokenDevice();
    return ok({ tenantId: TENANT_ID, tsk: k ? { version: k.version, pub: k.pub.toString("base64") } : null, device: d ? { id: d.id, status: d.status } : null });
  }

  return { handle, seal, tokenEnrol, tokenState, state: s };
}
