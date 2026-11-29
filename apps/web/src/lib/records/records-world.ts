// A synthetic world for the record tests: the key server, the content store behind GET /v1/sealed and the four write
// routes, and an unlocked device. No HTTP, no wall clock. Sandbox-shaped data only.
import assert from "node:assert/strict";
import { createKeysApi } from "../keys/api.ts";
import { memoryKv } from "../keys/device-store.ts";
import { commitFirstDevice, draftFirstDevice, inspect, type KeysDeps } from "../keys/flows.ts";
import { createKeysServer, PASSWORD } from "../../../e2e/keys-server.mjs";
import { frame, sealedRows, tombstoneFrame } from "../../../e2e/sealed-fixtures.mjs";
import { createContentStore } from "../../../e2e/content-store.mjs";

export async function world(opts: { tamper?: boolean; failAfter?: number } = {}) {
  const fail = { after: opts.failAfter };
  const server = createKeysServer();
  const store = createContentStore(() => server, { tamper: opts.tamper });
  const calls: string[] = [];
  const writes: Array<{ path: string; body: unknown }> = [];
  let served = 0;
  const fetchFn = async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://pane.test");
    if (url.pathname === "/v1/sealed") {
      calls.push(url.search);
      if (fail.after !== undefined && served++ >= fail.after) return new Response("{}", { status: 500 });
      if (url.searchParams.get("table") === "tombstones") return new Response(tombstoneFrame(store.tombstones(Number(url.searchParams.get("after")))), { status: 200 });
      const { rows, hasMore } = sealedRows(server, url.searchParams.get("table"), Number(url.searchParams.get("after")), Number(url.searchParams.get("limit")), { tamper: opts.tamper, store });
      return new Response(frame(rows, hasMore), { status: 200 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (init?.method === "POST") {
      const written = store.handle(url.pathname, body);
      if (written) {
        writes.push({ path: url.pathname, body });
        return new Response(JSON.stringify(written.body), { status: written.status });
      }
    }
    const r = await server.handle(init?.method ?? "GET", url.pathname, url.searchParams, body);
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  const deps: KeysDeps = { api: createKeysApi(fetchFn), kv: memoryKv() };
  const status = await inspect(deps);
  await commitFirstDevice(deps, await draftFirstDevice(status.state), PASSWORD, "Test");
  const s = await inspect(deps);
  assert.equal(s.kind, "unlocked");
  return { fetchFn, calls, writes, store, fail, unlocked: (s as Extract<typeof s, { kind: "unlocked" }>).unlocked, server };
}
