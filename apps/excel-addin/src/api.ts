// Calls to our own origin only (T-CLIENT-5): /export/v1/*, same-origin, bearer token, no cookies.

export type ApiFailure = "invalid_token" | "rate_limited" | "range_too_large" | "update_required" | "token_limit" | "invalid_code" | "unavailable" | "network" | "device_exists" | "key_gone" | "bad_response";

export class ApiError extends Error {
  readonly failure: ApiFailure;
  constructor(failure: ApiFailure) {
    super(failure); // code only: never a response body or a value
    this.failure = failure;
  }
}

export function failureFor(status: number): ApiFailure {
  if (status === 401) return "invalid_token";
  if (status === 429) return "rate_limited";
  if (status === 422) return "range_too_large";
  if (status === 426) return "update_required";
  return "unavailable";
}

export interface TransactionQuery {
  from?: string;
  to?: string;
  accountId?: string;
}

/** Blank From/To mean "everything Pane has": the keys are left out, so no `from`/`to` param is sent. */
export function buildTransactionQuery(from: string, to: string, accountId?: string): TransactionQuery {
  const q: TransactionQuery = {};
  if (from) q.from = from;
  if (to) q.to = to;
  if (accountId) q.accountId = accountId;
  return q;
}

export interface ConnectionsSummary {
  linkedAccounts: number;
  staleAccounts: number;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The summary body as-is, or null when it is not two non-negative integers (never a guessed number). */
export function parseConnectionsSummary(body: unknown): ConnectionsSummary | null {
  if (typeof body !== "object" || body === null) return null;
  const { linked_accounts, stale_accounts } = body as { linked_accounts?: unknown; stale_accounts?: unknown };
  return isCount(linked_accounts) && isCount(stale_accounts) ? { linkedAccounts: linked_accounts, staleAccounts: stale_accounts } : null;
}

export function createClient(origin: string, version: string, fetchImpl: typeof fetch = fetch) {
  const headers = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}`, "x-pane-client": `excel/${version}` });

  async function call(path: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetchImpl(origin + path, { ...init, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
    } catch {
      throw new ApiError("network");
    }
    return res;
  }

  return {
    async exchange(code: string): Promise<{ token: string; expiresAt: string }> {
      const res = await call("/export/v1/pair", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pane-client": `excel/${version}` },
        body: JSON.stringify({ code }),
      });
      if (res.status === 409) throw new ApiError("token_limit");
      if (res.status === 401) throw new ApiError("invalid_code");
      if (!res.ok) throw new ApiError(failureFor(res.status));
      const body = (await res.json()) as { token?: unknown; expiresAt?: unknown };
      if (typeof body.token !== "string" || typeof body.expiresAt !== "string") throw new ApiError("unavailable");
      return { token: body.token, expiresAt: body.expiresAt };
    },

    /** The two header counts, or null on any failure (401, 5xx, offline, a body that is not two counts): the pane then shows no count. */
    async connectionsSummary(token: string): Promise<ConnectionsSummary | null> {
      try {
        const res = await call("/export/v1/connections/summary", { method: "GET", headers: headers(token) });
        return res.ok ? parseConnectionsSummary(await res.json()) : null;
      } catch {
        return null;
      }
    },

    /** Whether the server was told. A token that is already dead (401) needs no revoking, so that counts as told. */
    async revoke(token: string): Promise<boolean> {
      try {
        const res = await call("/export/v1/token/revoke", { method: "POST", headers: { ...headers(token), "content-type": "application/json" }, body: "{}" });
        return res.ok || res.status === 401;
      } catch {
        return false;
      }
    },
  };
}
