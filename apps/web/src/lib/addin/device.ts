"use client";
// The add-in's own device key (user-key-design §2.2, §9.5). The task pane is a device of its own, enrolled through
// the spreadsheet token, so it never shares the web app's device record: a separate IndexedDB database.
//
// Storage depends on the host. Chromium hosts (Excel on the web, Excel on Windows/WebView2) use the web app's
// store: the private key AES-GCM-wrapped under a non-extractable WebCrypto key. Excel for Mac is an embedded
// WKWebView, where putting a CryptoKey into IndexedDB killed the page in the prototype (§9.5) and a crash cannot be
// caught, so detection is by host identity and Mac uses the raw-bytes fallback: the private key bytes themselves.
// That fallback weakens defence in depth against key exfiltration only (script on our origin can use the key
// either way; residual 2 is unchanged). It stays until a real Mac Excel host confirms CryptoKey persistence works.
//
// No spreadsheet token, session token or decrypted record is stored here (Frontend rule 3).
import { indexedDbKv, loadDevice, saveDevice, setDeviceId, forgetDevice, type DeviceKeyBytes, type DeviceKv } from "../keys/device-store.ts";

export const ADDIN_DB = "pane-addin-device-keys";
const RAW_DB = "pane-addin-device-keys-raw";
const STORE = "devices";

export interface AddinDeviceStore {
  load(tenantId: string): Promise<{ deviceId: string | null; keys: DeviceKeyBytes } | null>;
  save(tenantId: string, keys: DeviceKeyBytes, deviceId?: string | null): Promise<void>;
  setDeviceId(tenantId: string, deviceId: string | null): Promise<void>;
  forget(tenantId: string): Promise<void>;
  /** Every device key this pane holds, whatever the tenant: sign-out needs no network call to know which one. */
  forgetAll(): Promise<void>;
}

/** Excel for Mac reports platform "Mac". A host that reports nothing is treated the same: a crash cannot be caught, so the safe store wins. */
export function usesRawKeyStorage(platform: unknown): boolean {
  return platform === "Mac" || typeof platform !== "string";
}

export function wrappedStore(kv: DeviceKv = indexedDbKv(ADDIN_DB)): AddinDeviceStore {
  return {
    load: (t) => loadDevice(kv, t),
    save: (t, keys, deviceId = null) => saveDevice(kv, t, keys, deviceId),
    setDeviceId: (t, id) => setDeviceId(kv, t, id),
    forget: (t) => forgetDevice(kv, t),
    forgetAll: () => kv.clear(),
  };
}

interface RawRecord {
  deviceId: string | null;
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export interface RawKv {
  get(t: string): Promise<RawRecord | undefined>;
  put(t: string, v: RawRecord): Promise<void>;
  delete(t: string): Promise<void>;
  clear(): Promise<void>;
}

export function rawIndexedDbKv(): RawKv {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(RAW_DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const run = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const req = f(db.transaction(STORE, mode).objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    get: (t) => run("readonly", (s) => s.get(t)) as Promise<RawRecord | undefined>,
    put: async (t, v) => void (await run("readwrite", (s) => s.put(v, t))),
    delete: async (t) => void (await run("readwrite", (s) => s.delete(t))),
    clear: async () => void (await run("readwrite", (s) => s.clear())),
  };
}

export function rawStore(kv: RawKv = rawIndexedDbKv()): AddinDeviceStore {
  return {
    async load(t) {
      const r = await kv.get(t);
      return r ? { deviceId: r.deviceId, keys: { publicKey: r.publicKey.slice(), privateKey: r.privateKey.slice() } } : null;
    },
    save: (t, keys, deviceId = null) => kv.put(t, { deviceId, publicKey: keys.publicKey.slice(), privateKey: keys.privateKey.slice() }),
    async setDeviceId(t, deviceId) {
      const r = await kv.get(t);
      if (r) await kv.put(t, { ...r, deviceId });
    },
    forget: (t) => kv.delete(t),
    forgetAll: () => kv.clear(),
  };
}

/**
 * The Board's Mac check (PRI-857): a manifest built with PANE_ADDIN_WRAPPED_TEST=1 opens the task pane at
 * `?keystore=wrapped`, which selects the wrapped store on any host. It only ever moves to the stricter store, never
 * to the raw one, and the pane says on screen which store is in use.
 */
export function forcesWrappedStore(search: unknown): boolean {
  return typeof search === "string" && new URLSearchParams(search).get("keystore") === "wrapped";
}

/** The flag can only move a host from raw to wrapped, never the other way. */
export function storeKindFor(platform: unknown, search?: unknown): "raw" | "wrapped" {
  return usesRawKeyStorage(platform) && !forcesWrappedStore(search) ? "raw" : "wrapped";
}

export function deviceStoreFor(platform: unknown, search?: unknown): AddinDeviceStore {
  return storeKindFor(platform, search) === "raw" ? rawStore() : wrappedStore();
}
