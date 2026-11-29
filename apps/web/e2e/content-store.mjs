// An in-memory stand-in for the four categorization write routes of apps/api (PRI-964, apps/api/src/categorization/routes.ts)
// and for the rows they store. Faithful where the web client depends on it: closed bodies, 1-100 rows,
// `sealed` judged by shape and key version only (it holds ciphertext it cannot read), `ifSeq` (null creates;
// a different seq is 409 stale and nothing in the batch is written), a transaction that is not the tenant's
// is a 404 for the whole batch, a delete of an unknown id is a 404, and every delete leaves a tombstone.
// Seeds the fixture rules the first time the tenant has a key. Synthetic data only.
// Used by e2e/stub-api.mjs (Playwright) and by src/lib/records/*.test.ts (no HTTP).
import { CATEGORIES, TRANSACTIONS, CATEGORY_OFFSET, uuid } from "./sealed-fixtures.mjs";

const TBL = { categories: 4, overrides: 7 };
const STORE = { categories: "categories", overrides: "transaction_overrides" };
const ROW_KEYS = { categories: ["id", "sealed", "ifSeq"], overrides: ["transactionId", "sealed", "ifSeq"] };
const SEAL_OVERHEAD = 48;
const PAD = 64;
const err = (status, error, extra = {}) => ({ status, body: { error, ...extra } });
const closed = (b, allowed) => b !== null && typeof b === "object" && !Array.isArray(b) && Object.keys(b).every((k) => allowed.includes(k));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `getKeys` returns the current keys-server (the stub replaces it on reset). */
export function createContentStore(getKeys, { tamper = false } = {}) {
  const rows = { categories: new Map(), overrides: new Map() }; // id -> { seq, sealed: Buffer }
  const tombstones = []; // { seq, id, tbl }
  const calls = []; // "POST /path" for each write route reached
  let seq = 1000;
  let seeded = false;
  const txIds = new Set(TRANSACTIONS.map((t) => uuid(t.n)));

  const current = () => getKeys().state.keys.find((k) => !k.retired) ?? null;

  function seed() {
    if (seeded || !current()) return;
    seeded = true;
    for (const c of CATEGORIES) {
      const id = uuid(c.n + CATEGORY_OFFSET);
      const sealed = getKeys().seal("categories", tamper && c.n === 1 ? uuid(999) : id, c.f);
      rows.categories.set(id, { seq: c.n + CATEGORY_OFFSET, sealed });
    }
  }

  function shapeOk(b64) {
    if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
    const buf = Buffer.from(b64, "base64");
    if (buf.toString("base64") !== b64 || buf.length < 3 + SEAL_OVERHEAD + PAD || buf.length > 4096 || buf[0] !== 1) return null;
    return (buf.length - 3 - SEAL_OVERHEAD) % PAD === 0 ? buf : null;
  }

  function upsert(kind, body) {
    const idKey = kind === "categories" ? "id" : "transactionId";
    if (!closed(body, ["rows"]) || !Array.isArray(body.rows) || body.rows.length < 1 || body.rows.length > 100) return err(400, "bad_request");
    const batch = [];
    for (const r of body.rows) {
      if (!closed(r, ROW_KEYS[kind]) || !("ifSeq" in r) || !UUID.test(String(r[idKey])) || (r.ifSeq !== null && !/^[1-9][0-9]{0,15}$/.test(String(r.ifSeq)))) return err(400, "bad_request");
      const sealed = shapeOk(r.sealed);
      if (!sealed) return err(400, "bad_request");
      batch.push({ id: r[idKey], sealed, ifSeq: r.ifSeq });
    }
    if (new Set(batch.map((r) => r.id)).size !== batch.length) return err(400, "bad_request");
    const key = current();
    if (!key) return err(409, "no_sealing_key");
    if (batch.some((r) => r.sealed.readUInt16BE(1) !== key.version)) return err(409, "version_mismatch");
    if (kind === "overrides" && batch.some((r) => !txIds.has(r.id))) return err(404, "not_found");
    // All or nothing: validate every row against the stored seq before writing any.
    for (const r of batch) {
      const found = rows[kind].get(r.id);
      if (r.ifSeq === null ? found : !found) return found ? err(409, "stale", { [idKey]: r.id }) : err(404, "not_found");
      if (found && String(found.seq) !== r.ifSeq) return err(409, "stale", { [idKey]: r.id });
    }
    const out = batch.map((r) => {
      rows[kind].set(r.id, { seq: ++seq, sealed: r.sealed });
      return kind === "categories" ? { id: r.id, seq: String(seq) } : { transactionId: r.id, seq: String(seq) };
    });
    return { status: 200, body: { rows: out } };
  }

  function remove(kind, body) {
    const key = kind === "categories" ? "ids" : "transactionIds";
    if (!closed(body, [key]) || !Array.isArray(body[key]) || body[key].length < 1 || body[key].length > 100 || !body[key].every((i) => UUID.test(String(i)))) return err(400, "bad_request");
    const ids = body[key];
    if (new Set(ids).size !== ids.length) return err(400, "bad_request");
    if (!ids.every((i) => rows[kind].has(i))) return err(404, "not_found");
    for (const i of ids) {
      rows[kind].delete(i);
      tombstones.push({ seq: ++seq, id: i, tbl: TBL[kind] });
    }
    return { status: 200, body: { deleted: ids.length } };
  }

  return {
    /** Handles a write route; null when the path is not one of the four. Cookie and origin are the caller's. */
    handle(path, body) {
      seed();
      const m = {
        "/v1/categories/upsert": () => upsert("categories", body),
        "/v1/categories/delete": () => remove("categories", body),
        "/v1/transactions/overrides/upsert": () => upsert("overrides", body),
        "/v1/transactions/overrides/delete": () => remove("overrides", body),
      }[path];
      if (!m) return null;
      calls.push(`POST ${path}`);
      return m();
    },
    read(kind, after = 0, limit = 1000) {
      seed();
      const all = [...rows[kind]].map(([id, r]) => ({ id, seq: r.seq, sealed: r.sealed, meta: {} })).filter((r) => r.seq > after).sort((a, z) => a.seq - z.seq);
      return { rows: all.slice(0, limit), hasMore: all.length > limit };
    },
    tombstones: (after = 0) => tombstones.filter((t) => t.seq > after),
    calls,
    /** Test hook: another device writes a row, so this tab's seq is stale. Returns the new seq. */
    touch(kind, id, fields) {
      const sealed = getKeys().seal(STORE[kind], id, fields);
      rows[kind].set(id, { seq: ++seq, sealed });
      return seq;
    },
    rows,
  };
}
