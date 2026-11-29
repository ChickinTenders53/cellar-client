// The spreadsheet token lives in localStorage on our own origin, inside the task pane (§20.4).
// Never in the workbook: not its settings bag, a custom XML part, a cell or a defined name (T-CLIENT-1).

const KEY = "pane.spreadsheet-token";

export interface StoredToken {
  token: string;
  expiresAt: string;
}

export function loadToken(storage: Pick<Storage, "getItem">): StoredToken | null {
  try {
    const raw = storage.getItem(KEY);
    if (raw === null) return null;
    const v = JSON.parse(raw) as Partial<StoredToken>;
    if (typeof v.token !== "string" || typeof v.expiresAt !== "string") return null;
    if (!v.token.startsWith("pane_sst_") || Date.parse(v.expiresAt) <= Date.now()) return null;
    return { token: v.token, expiresAt: v.expiresAt };
  } catch {
    return null;
  }
}

export function saveToken(storage: Pick<Storage, "setItem">, t: StoredToken): void {
  storage.setItem(KEY, JSON.stringify(t));
}

export function clearToken(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(KEY);
}
