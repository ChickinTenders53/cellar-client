import "server-only";
import { cookies } from "next/headers";

// Server components read the API directly (same host as the /v1 rewrite in
// next.config.js) and forward the browser's own cookie. Read-only GETs only:
// every state-changing call is made by the browser, same-origin, so the API's
// CSRF check sees the real Origin.
const API_ORIGIN = process.env.API_ORIGIN ?? "http://127.0.0.1:3005";

export type ApiGet<T> = { ok: true; data: T } | { ok: false; status: number };

export async function apiGet<T>(path: string): Promise<ApiGet<T>> {
  const cookieHeader = (await cookies()).toString();
  try {
    const res = await fetch(`${API_ORIGIN}${path}`, { headers: { cookie: cookieHeader }, cache: "no-store" });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, data: (await res.json()) as T };
  } catch {
    return { ok: false, status: 0 };
  }
}

export interface Session {
  userId: string;
  tenantId: string;
  email: string;
  createdAt: string;
}

/** The signed-in user, or null (no cookie, expired, or API unreachable). */
export async function getSession(): Promise<Session | null> {
  const res = await apiGet<Session>("/v1/session");
  return res.ok ? res.data : null;
}

export interface Connection {
  id: string;
  institution_name: string;
  status: string;
  last_synced_at: string | null;
  consent_expires_at: string | null;
  /** Not sent by `GET /v1/connections` yet: needed to judge a never-synced connection (see `connectionIsStale`). */
  created_at?: string;
}

/** `GET /v1/accounts` (PRI-672): cleartext metadata plus the sealed record. Name and mask are inside `sealed`. */
export interface Account {
  id: string;
  connectionId: string;
  accountType: string;
  status: string;
  seq: number;
  /** Base64 of the sealed record. Only a browser that holds the tenant's key can open it. */
  sealed: string;
}

export interface SpreadsheetToken {
  id: string;
  shortId: string;
  client: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}
