// The user-action handlers: the ONLY place an override is written or removed (PRI-811 design memo, principle 3).
// Each function is called from an onClick or onSubmit on one explicit choice by the user, with the transaction
// or category they chose. Nothing in categorize, search, the cache or any filter calls anything here, and this
// module takes no match result: a planted rule cannot make the client report which transactions it matches.
import { removeOverrides, putOverride } from "./override-writes.ts";
import { deleteCategories } from "./category-writes.ts";
import type { Override } from "./models.ts";
import type { FetchLike } from "./sealed-api.ts";
import type { SealTarget } from "./write-api.ts";

/** "Categorize this transaction": a category id, or null for "uncategorized". One transaction, one request. */
export async function setTransactionCategory(fetchFn: FetchLike, target: SealTarget, transactionId: string, categoryId: string | null, existing: Override | undefined): Promise<void> {
  await putOverride(fetchFn, target, transactionId, categoryId, existing?.seq ?? null);
}

/** "Use the rules for this transaction": clears its override. */
export async function clearTransactionCategory(fetchFn: FetchLike, transactionId: string): Promise<void> {
  await removeOverrides(fetchFn, [transactionId]);
}

/**
 * "Delete this category": the rule row first; then the overrides that point at it, best-effort, in a second
 * request. The ids come from the opened overrides (a stored reference), never from a rule match. A failure of
 * the second request is harmless: a reference to a missing category is ignored and the rules apply.
 */
export async function deleteCategoryAndOverrides(fetchFn: FetchLike, categoryId: string, overrides: readonly Override[]): Promise<{ cleanedUp: boolean }> {
  await deleteCategories(fetchFn, [categoryId]);
  const pointing = overrides.filter((o) => o.categoryId === categoryId).map((o) => o.transactionId);
  if (pointing.length === 0) return { cleanedUp: true };
  try {
    await removeOverrides(fetchFn, pointing);
    return { cleanedUp: true };
  } catch {
    return { cleanedUp: false };
  }
}
