// Typed calls to the key routes (key-model spec §2.2, R1-R15). Same origin, session cookie, JSON.
// Nothing here sees a private key: the callers pass public keys, sealed grants and the recovery blob,
// exactly the values the server is allowed to store. An error carries a status and a code only.
import { fromBase64, toBase64 } from "./encoding.ts";

export class KeysApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.name = "KeysApiError";
    this.status = status;
    this.code = code;
  }
}

export type DeviceStatus = "pending" | "active" | "rejected" | "expired" | "revoked";
export type DeviceClientKind = "web" | "excel" | "libreoffice" | "cli";

export interface DeviceInfo {
  id: string;
  client: DeviceClientKind;
  label: string | null;
  status: DeviceStatus;
  credentialType: "session" | "spreadsheet_token";
  createdAt: string;
  expiresAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  revokedAt: string | null;
  /** Present for pending devices only (spec R1). */
  devicePub?: string;
}

export interface KeysState {
  tenantId: string;
  tsk: { version: number; pub: string } | null;
  devices: DeviceInfo[];
  recovery: { generation: number; tskVersion: number; createdAt: string } | null;
  reset: { id: string; purgeAfter: string } | null;
  /**
   * The version the next key must have. Present whenever `tsk` is null: 1 on a fresh tenant, the retired
   * maximum + 1 after a start-fresh. The grant the client seals names it, and R2 init asserts it back.
   */
  nextVersion?: number;
}

export interface RecoveryPayload {
  salt: Uint8Array;
  opslimit: number;
  memlimit: number;
  blob: Uint8Array;
}

export interface Challenge {
  challengeId: string;
  version: number;
  box: Uint8Array;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const recoveryJson = (r: RecoveryPayload) => ({ salt: toBase64(r.salt), opslimit: r.opslimit, memlimit: r.memlimit, blob: toBase64(r.blob) });

export function createKeysApi(fetchFn: FetchLike = (input, init) => fetch(input, init)) {
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetchFn(path, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch {
      throw new KeysApiError(0, "network");
    }
    if (!res.ok) {
      let code = "error";
      try {
        const j = (await res.json()) as { error?: unknown };
        if (typeof j.error === "string") code = j.error;
      } catch {
        // no body
      }
      throw new KeysApiError(res.status, code);
    }
    return (await res.json()) as T;
  }

  return {
    state: () => call<KeysState>("GET", "/v1/keys/state"),

    /** R2: the first device. */
    init: (a: { password: string; version: number; tskPub: Uint8Array; devicePub: Uint8Array; label: string; grant: Uint8Array; recovery: RecoveryPayload }) =>
      call<{ deviceId: string; version: number }>("POST", "/v1/keys/init", {
        password: a.password,
        version: a.version,
        tskPub: toBase64(a.tskPub),
        devicePub: toBase64(a.devicePub),
        client: "web",
        label: a.label,
        grant: toBase64(a.grant),
        recovery: recoveryJson(a.recovery),
      }),

    /** R3 */
    async challenge(purpose: "grant" | "rotate" | "revoke" | "recovery"): Promise<Challenge> {
      const r = await call<{ challengeId: string; version: number; box: string }>("POST", "/v1/keys/challenge", { purpose });
      return { challengeId: r.challengeId, version: r.version, box: fromBase64(r.box) };
    },

    /** R4: a new pending device for this session. */
    enrol: (a: { password: string; devicePub: Uint8Array; label: string }) =>
      call<{ deviceId: string; expiresAt: string }>("POST", "/v1/keys/devices", {
        password: a.password,
        devicePub: toBase64(a.devicePub),
        client: "web",
        label: a.label,
      }),

    /** R7: pending -> active, and the self-grant after recovery. */
    grant: (a: { deviceId: string; version: number; grant: Uint8Array; challengeId: string; nonce: Uint8Array; approvedBy?: string }) =>
      call<{ deviceId: string; version: number }>("POST", "/v1/keys/devices/grant", {
        deviceId: a.deviceId,
        version: a.version,
        grant: toBase64(a.grant),
        challengeId: a.challengeId,
        nonce: toBase64(a.nonce),
        ...(a.approvedBy === undefined ? {} : { approvedBy: a.approvedBy }),
      }),

    /** R8 */
    reject: (deviceId: string) => call<{ deviceId: string }>("POST", "/v1/keys/devices/reject", { deviceId }),

    /** R9 */
    revoke: (a: { deviceId: string; challengeId: string; nonce: Uint8Array }) =>
      call<{ rotationRecommended?: boolean }>("POST", "/v1/keys/devices/revoke", {
        deviceId: a.deviceId,
        challengeId: a.challengeId,
        nonce: toBase64(a.nonce),
      }),

    /** R10: `null` while pending (404 pending). A terminal state throws KeysApiError(410, status). */
    async readGrant(deviceId: string): Promise<{ version: number; grant: Uint8Array } | null> {
      try {
        const r = await call<{ version: number; grant: string }>("GET", `/v1/keys/devices/grant?deviceId=${encodeURIComponent(deviceId)}`);
        return { version: r.version, grant: fromBase64(r.grant) };
      } catch (e) {
        if (e instanceof KeysApiError && e.status === 404 && e.code === "pending") return null;
        throw e;
      }
    },

    /** R13 */
    async readRecovery(password: string, previous = false): Promise<RecoveryPayload & { tskVersion: number }> {
      const r = await call<{ salt: string; opslimit: number; memlimit: number; blob: string; tskVersion: number }>("POST", "/v1/keys/recovery/read", {
        password,
        ...(previous ? { previous: true } : {}),
      });
      return { salt: fromBase64(r.salt), opslimit: r.opslimit, memlimit: r.memlimit, blob: fromBase64(r.blob), tskVersion: r.tskVersion };
    },

    /** R14: regenerate the code. */
    replaceRecovery: (a: { tskVersion: number; recovery: RecoveryPayload; challengeId: string; nonce: Uint8Array }) =>
      call<{ generation: number }>("POST", "/v1/keys/recovery", {
        tskVersion: a.tskVersion,
        ...recoveryJson(a.recovery),
        challengeId: a.challengeId,
        nonce: toBase64(a.nonce),
      }),

    /** R15: start fresh. */
    reset: (password: string) =>
      call<{ resetId: string; purgeAfter: string; retiredMaxVersion: number }>("POST", "/v1/keys/reset", { password, confirm: "start-fresh" }),
  };
}

export type KeysApi = ReturnType<typeof createKeysApi>;
