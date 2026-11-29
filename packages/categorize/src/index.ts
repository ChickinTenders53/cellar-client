/**
 * @pane/categorize
 * Rule-based categorization engine.
 *
 * NON-NEGOTIABLE SECURITY GUARANTEE:
 * Must remain purely functional with NO process-global or cross-request caches.
 * The legacy RollingMemory cache in Python was deleted because caching decrypted
 * payee strings globally across requests leaks data across tenant boundaries.
 */

export interface CategoryRule {
  id: string;
  category: string;
  pattern: string;
  priority: number;
  caseSensitive?: boolean;
}

/**
 * Matches a transaction description against user-defined rules.
 * Pure function: operates strictly within the function call scope.
 * Zero global caching or persistent state.
 */
export function matchCategory(
  description: string,
  rules: readonly CategoryRule[],
): string | null {
  // Sort rules descending by priority
  const sorted = [...rules].sort((a, b) => b.priority - a.priority);

  for (const rule of sorted) {
    if (rule.caseSensitive) {
      if (description.includes(rule.pattern)) {
        return rule.category;
      }
    } else {
      if (description.toLowerCase().includes(rule.pattern.toLowerCase())) {
        return rule.category;
      }
    }
  }

  return null;
}

/** The part of a user category the resolver reads. `seq` is a decimal string (it may exceed 2^53). */
export interface CategoryDef {
  id: string;
  seq: string;
  name: string | null;
  pattern: string | null;
  caseSensitive: boolean;
  /** Higher wins. Null when the sealed record carries none (treated as 0). */
  priority: number | null;
}

/** A hand-made category for one transaction. `categoryId` null means "uncategorized, ignore the rules". */
export interface CategoryOverride {
  transactionId: string;
  categoryId: string | null;
}

/** The part of a transaction the resolver reads. */
export interface CategorizableTransaction {
  id: string;
  merchant: string | null;
  description: string | null;
}

export type Categorized<T extends CategorizableTransaction> = T & {
  category: string | null;
  /** True when the category (or "uncategorized") comes from the user's override, not from a rule. */
  overridden: boolean;
};

/** Higher `priority` wins; equal or missing priorities fall back to seq order, earlier first. */
export function rulesFrom(categories: readonly CategoryDef[]): CategoryRule[] {
  const usable = categories
    .filter((c) => c.name !== null && c.pattern !== null)
    .sort((a, z) => (z.priority ?? 0) - (a.priority ?? 0) || (BigInt(a.seq) < BigInt(z.seq) ? -1 : 1));
  // The matcher sorts descending by priority and is stable, so a tie keeps the order above.
  return usable.map((c) => ({ id: c.id, category: c.name!, pattern: c.pattern!, priority: c.priority ?? 0, caseSensitive: c.caseSensitive }));
}

/**
 * Applies the user's categories to transactions, in memory. Order: an override wins (its `null` means
 * uncategorized and stops the rules); an override pointing at a category that is gone or unusable is ignored
 * and the rules apply; otherwise the rules apply (merchant and description are matched as one text).
 * Pure and read-only: no writes, no caches. Nothing it derives leaves the caller; a rule match is never
 * turned into an override.
 */
export function categorize<T extends CategorizableTransaction>(
  transactions: readonly T[],
  categories: readonly CategoryDef[],
  overrides: readonly CategoryOverride[] = [],
): Categorized<T>[] {
  const rules = rulesFrom(categories);
  const names = new Map(categories.filter((c) => c.name !== null && c.pattern !== null).map((c) => [c.id, c.name!]));
  const byTx = new Map(overrides.map((o) => [o.transactionId, o]));
  return transactions.map((t) => {
    const o = byTx.get(t.id);
    if (o) {
      if (o.categoryId === null) return { ...t, category: null, overridden: true };
      const name = names.get(o.categoryId);
      if (name !== undefined) return { ...t, category: name, overridden: true };
    }
    const text = [t.merchant, t.description].filter((s): s is string => s !== null).join(" ");
    return { ...t, category: text === "" ? null : matchCategory(text, rules), overridden: false };
  });
}
