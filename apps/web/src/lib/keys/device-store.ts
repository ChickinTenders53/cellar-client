"use client";

// This browser's device key (user-key-design §2.2). The private key is stored AES-GCM-wrapped under a
// non-extractable WebCrypto key; both live in IndexedDB on our origin, one record per tenant. The wrap
// key's bytes can never be read back by script, so a copied IndexedDB profile does not carry the device
// key out in the clear. It does NOT stop script on this origin from using the key while the page is
// open: residual 2 in the design (served client code) is unchanged, and the UI says so.
//
// No session token, spreadsheet token or decrypted record is ever stored here (Frontend rule 3).

export interface StoredDevice {
  /** The server-side device id once enrolment started (R2/R4); null before. */
  deviceId: string | null;
  publicKey: Uint8Array;
  iv: Uint8Array;
  wrappedPrivate: Uint8Array;
  wrapKey: CryptoKey;
}

/** The storage the device record sits in: IndexedDB in the browser, a Map in tests. */
export interface DeviceKv {
  get(tenantId: string): Promise<StoredDevice | undefined>;
  put(tenantId: string, value: StoredDevice): Promise<void>;
  delete(tenantId: string): Promise<void>;
  /** Drops every record in this store. Used only by the add-in's own database, which holds this pane's device and nothing else. */
  clear(): Promise<void>;
}

const enc = new TextEncoder();
const aad = (tenantId: string, publicKey: Uint8Array): Uint8Array<ArrayBuffer> => {
  const t = enc.encode(`pane-device-v1:${tenantId}:`);
  const out = new Uint8Array(t.length + publicKey.length);
  out.set(t, 0);
  out.set(publicKey, t.length);
  return out;
};

export interface DeviceKeyBytes {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

/** Wrap and store a device key pair for a tenant. The wrap key is created here, non-extractable. */
export async function saveDevice(kv: DeviceKv, tenantId: string, keys: DeviceKeyBytes, deviceId: string | null = null, subtle: SubtleCrypto = crypto.subtle): Promise<void> {
  const wrapKey = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(tenantId, keys.publicKey) }, wrapKey, new Uint8Array(keys.privateKey));
  await kv.put(tenantId, { deviceId, publicKey: keys.publicKey.slice(), iv, wrappedPrivate: new Uint8Array(wrapped), wrapKey });
}

/** The stored key pair, or null when there is none or it no longer unwraps (treated as no key: re-enrol). */
export async function loadDevice(
  kv: DeviceKv,
  tenantId: string,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<{ deviceId: string | null; keys: DeviceKeyBytes } | null> {
  const rec = await kv.get(tenantId);
  if (!rec) return null;
  try {
    const plain = await subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(rec.iv), additionalData: aad(tenantId, rec.publicKey) }, rec.wrapKey, new Uint8Array(rec.wrappedPrivate));
    return { deviceId: rec.deviceId, keys: { publicKey: rec.publicKey.slice(), privateKey: new Uint8Array(plain) } };
  } catch {
    return null;
  }
}

/** Record the server-side device id after R2/R4 succeeds. */
export async function setDeviceId(kv: DeviceKv, tenantId: string, deviceId: string | null): Promise<void> {
  const rec = await kv.get(tenantId);
  if (rec) await kv.put(tenantId, { ...rec, deviceId });
}

export async function forgetDevice(kv: DeviceKv, tenantId: string): Promise<void> {
  await kv.delete(tenantId);
}

const DB_NAME = "pane-device-keys";
const STORE = "devices";

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** IndexedDB on this origin. A CryptoKey is structured-cloneable, which is what keeps it non-extractable at rest. */
export function indexedDbKv(dbName: string = DB_NAME): DeviceKv {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(dbName, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const run = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    try {
      return await idbRequest(f(db.transaction(STORE, mode).objectStore(STORE)));
    } finally {
      db.close();
    }
  };
  return {
    get: (t) => run("readonly", (s) => s.get(t)) as Promise<StoredDevice | undefined>,
    put: async (t, v) => void (await run("readwrite", (s) => s.put(v, t))),
    delete: async (t) => void (await run("readwrite", (s) => s.delete(t))),
    clear: async () => void (await run("readwrite", (s) => s.clear())),
  };
}

/** An in-memory store for tests. */
export function memoryKv(): DeviceKv & { size(): number } {
  const m = new Map<string, StoredDevice>();
  return {
    get: async (t) => m.get(t),
    put: async (t, v) => void m.set(t, v),
    delete: async (t) => void m.delete(t),
    clear: async () => m.clear(),
    size: () => m.size,
  };
}
