// Writes of category rules: create, edit, reorder, delete. Each row is sealed in the browser (write-api.ts) and
// carries `ifSeq`: null to create, the seq this tab last read to update. A newer row elsewhere answers
// `stale`, nothing in the batch is written, and the caller re-reads and shows the newer value (no silent
// last-write-wins).
import { postWrite, sealRow, WriteError, type SealTarget } from "./write-api.ts";
import type { Category } from "./models.ts";
import type { FetchLike } from "./sealed-api.ts";

export const NAME_MAX = 100;
export const PATTERN_MAX = 200;
/** Rows per request (the route takes 1 to 100). */
export const BATCH = 100;

export interface CategoryInput {
  name: string;
  pattern: string;
  caseSensitive: boolean;
}

/** The trimmed, validated input, or null when it cannot be saved. A rule needs a name and a pattern. */
export function validCategory(i: CategoryInput): CategoryInput | null {
  const name = i.name.trim();
  const pattern = i.pattern.trim();
  if (name === "" || pattern === "" || [...name].length > NAME_MAX || [...pattern].length > PATTERN_MAX) return null;
  return { name, pattern, caseSensitive: i.caseSensitive };
}

const fields = (i: CategoryInput, priority: number) => ({ name: i.name, pattern: i.pattern, case_sensitive: i.caseSensitive, priority });

/** One row to write: a new id with `ifSeq` null, or an existing id with the seq this tab read. */
export interface CategoryWrite {
  id: string;
  input: CategoryInput;
  priority: number;
  ifSeq: string | null;
}

/** Seals and upserts rows, 100 per request. Returns the new seq of each row. */
export async function upsertCategories(fetchFn: FetchLike, target: SealTarget, writes: readonly CategoryWrite[]): Promise<Array<{ id: string; seq: string }>> {
  const out: Array<{ id: string; seq: string }> = [];
  for (let i = 0; i < writes.length; i += BATCH) {
    const rows = [];
    for (const w of writes.slice(i, i + BATCH)) {
      const input = validCategory(w.input);
      if (!input || !Number.isInteger(w.priority)) throw new WriteError("invalid");
      rows.push({ id: w.id, sealed: await sealRow(target, "categories", w.id, fields(input, w.priority)), ifSeq: w.ifSeq });
    }
    out.push(...(await postWrite<{ rows: Array<{ id: string; seq: string }> }>(fetchFn, "/v1/categories/upsert", { rows })).rows);
  }
  return out;
}

/**
 * Saves a reorder. The server applies one request of up to BATCH rows all or nothing, but two requests are not
 * atomic together, so a move that changes more rules than fit in one request is refused before anything is written
 * rather than applied partly.
 */
export async function writeReorder(fetchFn: FetchLike, target: SealTarget, changes: ReadonlyArray<{ category: Category; priority: number }>): Promise<void> {
  if (changes.length > BATCH) throw new WriteError("too_many_changes");
  await upsertCategories(fetchFn, target, changes.map(({ category: c, priority }) => ({ id: c.id, input: { name: c.name!, pattern: c.pattern!, caseSensitive: c.caseSensitive }, priority, ifSeq: c.seq })));
}

/** Deletes rules by id. The overrides that point at them are removed separately, by the caller, best-effort. */
export async function deleteCategories(fetchFn: FetchLike, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += BATCH) await postWrite(fetchFn, "/v1/categories/delete", { ids: ids.slice(i, i + BATCH) });
}

/** Rules in the order they apply: highest priority first, then oldest first (the same order search.ts matches in). */
export function inApplyOrder(categories: readonly Category[]): Category[] {
  return [...categories].sort((a, z) => (z.priority ?? 0) - (a.priority ?? 0) || (BigInt(a.seq) < BigInt(z.seq) ? -1 : 1));
}

/** The priority a new rule gets: below every existing one, so a new broad pattern never shadows a specific one. */
export function nextPriority(categories: readonly Category[]): number {
  return categories.length === 0 ? 0 : Math.min(...categories.map((c) => c.priority ?? 0)) - 1;
}

/** Moves one rule up or down and returns only the rules whose priority changes (distinct, descending integers). */
export function reorder(categories: readonly Category[], id: string, direction: "up" | "down"): Array<{ category: Category; priority: number }> {
  const order = inApplyOrder(categories);
  const from = order.findIndex((c) => c.id === id);
  const to = direction === "up" ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= order.length) return [];
  [order[from], order[to]] = [order[to]!, order[from]!];
  const top = order.length;
  return order.flatMap((c, i) => (c.priority === top - i ? [] : [{ category: c, priority: top - i }]));
}
