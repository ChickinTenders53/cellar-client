// The "Category Mapping" column (PRI-1568): the shared resolver from @pane/categorize applied to opened rows, in the
// task pane. Names go to the sheet as text; nothing here is sent anywhere. A user's own "Category" column is not involved.

import { categorize, type CategoryDef, type CategoryOverride } from "@pane/categorize";
import type { ApiRow } from "@pane/excel-addin";

const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Each row gains `paneCategory`: the category name, or "" when no override or rule gives one. */
export function withPaneCategory(txns: readonly ApiRow[], categories: readonly CategoryDef[], overrides: readonly CategoryOverride[]): ApiRow[] {
  const items = txns.map((t) => ({ id: String(t.id), merchant: text(t.merchant), description: text(t.rawDescription) }));
  const out = categorize(items, categories, overrides);
  return txns.map((t, i) => ({ ...t, paneCategory: out[i]!.category ?? "" }));
}
