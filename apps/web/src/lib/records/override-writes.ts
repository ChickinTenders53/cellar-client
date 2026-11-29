// Writes of per-transaction overrides. DO NOT import this module from anywhere but user-actions.ts.
//
// An override is written only by an explicit user action on one transaction. The sealed box has no sender
// authenticity (SECURITY.md section 5.6), so the server can plant a rule; if rule matches became override
// rows, a planted pattern would make this client tell the server which transactions contain it. So nothing
// that matches, counts or filters ever reaches this module: the import-boundary test in categorization.test.ts
// ("the override writer module is imported by the user-action handlers only") holds that line.
import { postWrite, sealRow, WriteError, type SealTarget } from "./write-api.ts";
import type { FetchLike } from "./sealed-api.ts";

const BATCH = 100;

/** Sets the override of ONE transaction: a category id, or null for "uncategorized". `ifSeq` null creates. */
export async function putOverride(fetchFn: FetchLike, target: SealTarget, transactionId: string, categoryId: string | null, ifSeq: string | null): Promise<string> {
  const sealed = await sealRow(target, "transaction_overrides", transactionId, { category_id: categoryId });
  const r = await postWrite<{ rows: Array<{ transactionId: string; seq: string }> }>(fetchFn, "/v1/transactions/overrides/upsert", { rows: [{ transactionId, sealed, ifSeq }] });
  const seq = r.rows[0]?.seq;
  if (typeof seq !== "string") throw new WriteError("unknown");
  return seq;
}

/** Removes overrides by transaction id, so the transactions fall back to the rules. */
export async function removeOverrides(fetchFn: FetchLike, transactionIds: readonly string[]): Promise<void> {
  for (let i = 0; i < transactionIds.length; i += BATCH) await postWrite(fetchFn, "/v1/transactions/overrides/delete", { transactionIds: transactionIds.slice(i, i + BATCH) });
}
