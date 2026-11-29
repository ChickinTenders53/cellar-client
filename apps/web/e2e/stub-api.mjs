// Stand-in for apps/api so the E2E suite needs no database or bank. Synthetic
// data only. It also echoes the Origin and Sec-Fetch-Site it received, proving
// the /v1 rewrite forwards the browser's same-origin headers untouched (what
// the API's CSRF check reads), and, like the real API, 403s any state-changing
// request whose Origin is missing.
import { createServer } from "node:http";
import { STUB_TOKEN } from "./stub-token.mjs";
import { createKeysServer, TENANT_ID } from "./keys-server.mjs";
import { createContentStore } from "./content-store.mjs";
import { ADDIN_ROWS, ADDIN_TOMBSTONES, addinSealedRows, frame, sealedRows, tombstoneFrame } from "./sealed-fixtures.mjs";

// The key routes (/v1/keys/*) and the sealing of accounts to the tenant key live in keys-server.mjs.
let keys = createKeysServer();
let content = createContentStore(() => keys);

const APP_PORT = Number(process.env.STUB_PORT) - 1;
const APP = `http://127.0.0.1:${APP_PORT}`;
const COOKIE = "pane_session=stub-session";
const state = { tokenRevoked: false, exportCalls: [], connections: [], syncedAt: null, seed: [], syncDelayMs: 4000, refreshedAt: 0, deleted: false, tokens: [], codes: new Map(), pairFail: null, twoLogins: false, sealedMode: null, sealedCalls: [] };
const ACCOUNT_2 = { id: "a2222222-2222-4222-8222-222222222222", connectionId: "c1", institutionName: "Mikomo Bank (sandbox)", accountType: "CREDITCARD", status: "OPEN", name: "Sandbox Card", mask: "0002" };
const ACCOUNT_3 = { id: "a3333333-3333-4333-8333-333333333333", connectionId: "c2", institutionName: "Mikomo Bank (sandbox)", accountType: "SAVINGS", status: "OPEN", name: "Second Login Savings", mask: "0003" };
const ACCOUNT = { id: "a1111111-1111-4111-8111-111111111111", connectionId: "c1", accountType: "CHECKING", status: "OPEN", name: "Sandbox Checking", mask: "0001" };
// GET /v1/accounts as apps/api returns it since PRI-672: metadata in the clear, name and mask sealed to the tenant key.
const sealedAccount = (a, seq) => ({ id: a.id, connectionId: a.connectionId, accountType: a.accountType, status: a.status, seq, sealed: keys.seal("accounts", a.id, { name: a.name, mask: a.mask, balance_current: "1520.25", balance_available: "1500.00" })?.toString("base64") });

// Mirrors isJsonContentType in apps/api/src/auth/csrf.ts: exactly application/json,
// optionally with a single charset=utf-8 parameter.
const isJsonContentType = (ct) => {
  if (ct === undefined) return false;
  const [type, ...params] = String(ct).split(";").map((p) => p.trim());
  if (type.toLowerCase() !== "application/json") return false;
  return params.length === 0 || (params.length === 1 && params[0].toLowerCase() === "charset=utf-8");
};

const json = (res, status, body, extra = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra });
  res.end(body === undefined ? undefined : JSON.stringify(body));
};

createServer((req, res) => {
  const url = new URL(req.url, "http://stub");
  const echo = {
    "x-stub-api": "1",
    "x-seen-origin": String(req.headers.origin ?? ""),
    "x-seen-sec-fetch-site": String(req.headers["sec-fetch-site"] ?? ""),
  };
  const send = (status, body, extra) => json(res, status, body, { ...echo, ...extra });
  const authed = String(req.headers.cookie ?? "").includes(COOKIE);

  // Mock "bank" authorize page: top-level navigation target, 302s back like the real callback.
  if (url.pathname === "/bank") {
    const mode = url.searchParams.get("mode");
    if (mode === "success") {
      const fresh = { id: "c1", institution_name: "Mikomo Bank (sandbox)", status: "active", last_synced_at: null, consent_expires_at: null };
      state.connections = [...state.seed, fresh];
      setTimeout(() => (fresh.last_synced_at = new Date().toISOString()), state.syncDelayMs);
    }
    const dest = mode === "success" ? "/accounts?linked=success" : "/accounts?linked=error&kind=cancelled";
    res.writeHead(302, { location: APP + dest });
    return res.end();
  }

  // Token-authenticated export routes (SECURITY.md §20.2): synthetic rows, cookies ignored. The plaintext
  // routes answer 410 like the real API since PRI-673; the add-in reads /export/v1/sealed and opens locally.
  if (req.method === "GET" && url.pathname.startsWith("/export/v1/")) {
    if (req.headers.authorization !== `Bearer ${STUB_TOKEN}` || state.tokenRevoked) return send(401, { error: "invalid_token" });
    state.exportCalls.push(url.pathname + url.search);
    if (["/export/v1/accounts", "/export/v1/balances", "/export/v1/transactions"].includes(url.pathname)) return send(410, { error: "gone" });
    // Synthetic counts (PRI-1596): the same two integers the real route sends.
    if (url.pathname === "/export/v1/connections/summary") return send(200, { linked_accounts: 3, stale_accounts: 1 });
    if (url.pathname === "/export/v1/keys/state") {
      const r = keys.tokenState();
      return send(r.status, r.body);
    }
    if (url.pathname === "/export/v1/keys/devices/grant") {
      keys.handle("GET", "/v1/keys/devices/grant", url.searchParams, null).then((r) => send(r.status, r.body));
      return;
    }
    if (url.pathname === "/export/v1/sealed") {
      if (state.sealedMode === "500") return send(500, { error: "internal_error" });
      if (url.searchParams.get("table") === "tombstones") {
        res.writeHead(200, { ...echo, "content-type": "application/octet-stream", "cache-control": "no-store" });
        return res.end(tombstoneFrame(ADDIN_TOMBSTONES.filter((t) => t.seq > Number(url.searchParams.get("after") ?? 0))));
      }
      const { rows, hasMore } = addinSealedRows(keys, url.searchParams.get("table"), Number(url.searchParams.get("after") ?? 0), Number(url.searchParams.get("limit") ?? 1000), { tamper: state.sealedMode === "tamper", twoLogins: state.twoLogins });
      res.writeHead(200, { ...echo, "content-type": "application/octet-stream", "cache-control": "no-store" });
      return res.end(frame(rows, hasMore));
    }
    return send(404, { error: "not_found" });
  }
  if (req.method === "GET" && url.pathname === "/__test/keys") return send(200, { keys: keys.state.keys.length, devices: keys.state.devices.size });
  if (req.method === "GET" && url.pathname === "/__test/keys-bump") {
    // Moves the server's next key version without a live key, as if another tab had set up and started fresh.
    keys.state.keys.push({ version: Math.max(0, ...keys.state.keys.map((k) => k.version)) + 1, pub: Buffer.alloc(32), retired: true });
    return send(200, { keys: keys.state.keys.length });
  }
  if (req.method === "GET" && url.pathname === "/__test/content-calls") return send(200, { calls: content.calls });
  if (req.method === "GET" && url.pathname === "/__test/touch-category") {
    // Another device edits a rule: this tab's copy of it is now stale.
    const id = url.searchParams.get("id");
    return send(200, { seq: content.touch("categories", id, { name: url.searchParams.get("name"), pattern: url.searchParams.get("pattern"), case_sensitive: false, priority: Number(url.searchParams.get("priority") ?? 0) }) });
  }
  if (req.method === "GET" && url.pathname === "/__test/add-addin-transaction") {
    // A new synthetic posted transaction arrives for the add-in (PRI-1724): the next check sees a higher seq.
    const n = Math.max(...ADDIN_ROWS.transactions.map((r) => r.n)) + 1;
    ADDIN_ROWS.transactions.push({ n, f: { provider_tx_id: `sbx-${n}`, amount: -7.25, currency: "USD", posted_at: "2026-10-02", transacted_at: "2026-10-02", description: "Late arrival", merchant: "Late arrival" }, meta: { account_id: "a1111111-1111-4111-8111-111111111111", status: "posted", category_id: null } });
    return send(200, { seq: n });
  }
  if (req.method === "GET" && url.pathname === "/__test/sealed-calls") return send(200, { calls: state.sealedCalls });
  if (req.method === "GET" && url.pathname === "/__test/export-calls") return send(200, { calls: state.exportCalls });

  if (req.method === "GET" && url.pathname === "/__test/reset") {
    state.tokenRevoked = false;
    ADDIN_ROWS.transactions.length = Math.min(ADDIN_ROWS.transactions.length, 5); // drop transactions a test added
    state.twoLogins = url.searchParams.get("logins") === "2"; // PRI-641: a second connection at the same bank
    state.exportCalls = [];
    state.sealedCalls = [];
    state.sealedMode = url.searchParams.get("sealed"); // "500": the ciphertext read fails; "tamper": one row sealed to another id
    // ?seed=synced pre-links an already-synced bank; ?delay=ms slows the new bank's import.
    state.seed =
      url.searchParams.get("seed") === "synced"
        ? [{ id: "c0", institution_name: "Older Bank (sandbox)", status: "active", last_synced_at: "2026-01-01T00:00:00.000Z", consent_expires_at: null }]
        : [];
    state.syncDelayMs = Number(url.searchParams.get("delay") ?? 4000);
    // ?seed=<anything else> pre-links one synced Mikomo bank (c1).
    const seeded = url.searchParams.get("seed");
    state.connections = seeded && seeded !== "synced"
      ? [{ id: "c1", institution_name: "Mikomo Bank (sandbox)", status: "active", last_synced_at: "2026-10-01T12:00:00.000Z", consent_expires_at: null }]
      : [...state.seed];
    state.refreshedAt = 0;
    state.logoutStatus = Number(url.searchParams.get("logout") ?? 204);
    state.deleted = false;
    state.tokens = [];
    state.codes = new Map();
    state.pairFail = url.searchParams.get("pairfail");
    state.nextMode = url.searchParams.get("next") ?? "success";
    if (url.searchParams.get("keep") !== "1") keys = createKeysServer();
    content = createContentStore(() => keys, { tamper: state.sealedMode === "tamper" });
    return send(200, { ok: true });
  }

  if (req.method === "POST") {
    if (!req.headers.origin) return send(403, { error: "csrf" });
    if (!isJsonContentType(req.headers["content-type"])) return send(415, { error: "unsupported_media_type" });
    if (url.pathname === "/v1/auth/login") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const b = JSON.parse(raw || "{}");
        if (b.email === "limited@example.com") return send(429, { error: "rate_limited" }, { "retry-after": "60" });
        if (b.email === "down@example.com") return send(503, { error: "service_unavailable" });
        if (b.email === "sandbox@example.com" && b.password === "correct horse battery staple") {
          return send(200, { ok: true }, { "set-cookie": `${COOKIE}; Path=/; HttpOnly; SameSite=Strict` });
        }
        return send(401, { error: "invalid_credentials" });
      });
      return;
    }
    // Token exchange: no cookie, the pairing code is the credential (SECURITY.md §20.4).
    if (url.pathname === "/export/v1/keys/devices") {
      if (req.headers.authorization !== `Bearer ${STUB_TOKEN}` || state.tokenRevoked) return send(401, { error: "invalid_token" });
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        state.exportCalls.push("POST /export/v1/keys/devices");
        const r = await keys.tokenEnrol(JSON.parse(raw || "{}"));
        send(r.status, r.body);
      });
      return;
    }
    if (url.pathname === "/export/v1/token/revoke") {
      state.tokenRevoked = true;
      return send(200, { status: "revoked" });
    }
    if (url.pathname === "/export/v1/pair") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const client = state.codes.get(JSON.parse(raw || "{}").code);
        state.codes.delete(JSON.parse(raw || "{}").code);
        if (!client) return send(401, { error: "invalid_code" });
        if (state.pairFail === "token_limit") return send(409, { error: "token_limit" });
        const id = `0f${String(state.tokens.length + 1).padStart(6, "0")}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
        state.tokens.push({ id, shortId: id.slice(0, 8), client, createdAt: new Date().toISOString(), lastUsedAt: null, expiresAt: new Date(Date.now() + 90 * 86400_000).toISOString() });
        return send(200, { token: STUB_TOKEN, expiresAt: state.tokens.at(-1).expiresAt });
      });
      return;
    }
    if (!authed) return send(401, { error: "unauthorized" });
    if (url.pathname.startsWith("/v1/keys/")) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        const r = await keys.handle("POST", url.pathname, url.searchParams, JSON.parse(raw || "{}"));
        send(r.status, r.body);
      });
      return;
    }
    if (url.pathname.startsWith("/v1/categories/") || url.pathname.startsWith("/v1/transactions/overrides/")) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        let b;
        try {
          b = JSON.parse(raw || "{}");
        } catch {
          return send(400, { error: "bad_request" });
        }
        const r = content.handle(url.pathname, b);
        send(r ? r.status : 404, r ? r.body : { error: "not_found" });
      });
      return;
    }
    if (url.pathname === "/v1/spreadsheet-tokens/pairing-codes" || url.pathname === "/v1/spreadsheet-tokens/revoke") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const b = JSON.parse(raw || "{}");
        if (url.pathname === "/v1/spreadsheet-tokens/revoke") {
          const before = state.tokens.length;
          state.tokens = state.tokens.filter((t) => t.id !== b.tokenId);
          return state.tokens.length < before ? (res.writeHead(204, echo), res.end()) : send(404, { error: "not_found" });
        }
        if (state.pairFail === "client_disabled") return send(403, { error: "client_disabled" });
        const code = `7K3M9X2P${String(state.codes.size % 100).padStart(2, "0")}`; // valid Crockford shape (no I, L, O, U)
        state.codes.set(code, b.client);
        return send(200, { code, expiresInSeconds: 600 });
      });
      return;
    }
    if (url.pathname === "/v1/connections/refresh" || url.pathname === "/v1/connections/disconnect" || url.pathname === "/v1/account/delete") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const b = JSON.parse(raw || "{}");
        if (url.pathname === "/v1/connections/refresh") {
          if (Date.now() - state.refreshedAt < 15 * 60_000) return send(429, { error: "rate_limited" }, { "retry-after": "840" });
          state.refreshedAt = Date.now();
          return send(202, { status: "queued" });
        }
        if (b.password !== "correct horse battery staple") return send(401, { error: "invalid_password" });
        if (url.pathname === "/v1/account/delete") return send(202, { status: "queued" });
        state.connections = state.connections.filter((c) => c.id !== b.connectionId);
        return send(200, { status: "disconnected" });
      });
      return;
    }
    if (url.pathname === "/v1/auth/logout") {
      if (state.logoutStatus === 500) return send(500, { error: "internal_error" });
      res.writeHead(204, { ...echo, "set-cookie": "pane_session=; Path=/; Max-Age=0; HttpOnly" });
      return res.end();
    }
    if (url.pathname === "/v1/akoya/link") {
      return send(200, { authorizeUrl: `http://127.0.0.1:${process.env.STUB_PORT}/bank?mode=${state.nextMode ?? "success"}` });
    }
    return send(404, { error: "not_found" });
  }

  if (url.pathname === "/v1/session" || url.pathname.startsWith("/v1/")) {
    if (!authed) return send(401, { error: "unauthorized" });
    if (url.pathname.startsWith("/v1/keys/")) {
      keys.handle("GET", url.pathname, url.searchParams, null).then((r) => send(r.status, r.body));
      return;
    }
    if (url.pathname === "/v1/session") return send(200, { userId: "u1", tenantId: TENANT_ID, email: "sandbox@example.com", createdAt: new Date().toISOString() });
    if (url.pathname === "/v1/sealed") {
      // Session cookie only, like the real route; an Authorization header is never read.
      state.sealedCalls.push(url.search);
      if (state.sealedMode === "500") return send(500, { error: "internal_error" });
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 1000);
      if (url.searchParams.get("table") === "tombstones") {
        res.writeHead(200, { ...echo, "content-type": "application/octet-stream", "cache-control": "no-store" });
        return res.end(tombstoneFrame(content.tombstones(after)));
      }
      const { rows, hasMore } = sealedRows(keys, url.searchParams.get("table"), after, limit, { tamper: state.sealedMode === "tamper", store: content });
      res.writeHead(200, { ...echo, "content-type": "application/octet-stream", "cache-control": "no-store" });
      return res.end(frame(rows, hasMore));
    }
    if (url.pathname === "/v1/institutions") return send(200, { institutions: [{ id: "mikomo", name: "Mikomo Bank (sandbox)" }] });
    if (url.pathname === "/v1/accounts") return send(200, { accounts: state.connections.some((c) => c.last_synced_at) && keys.state.keys.length > 0 ? [sealedAccount(ACCOUNT, 1)] : [] });
    if (url.pathname === "/v1/spreadsheet-tokens") return send(200, { tokens: state.tokens });
    if (url.pathname === "/v1/connections") return send(200, { connections: state.connections });
  }
  return send(401, { error: "unauthenticated" });
}).listen(Number(process.env.STUB_PORT), "127.0.0.1");
