import type { ConnectionsSummary } from "./api.ts";

export interface HeaderLine {
  key: "linked" | "stale";
  text: string;
}

/**
 * The pane header's lines from the server's numbers, as-is (PRI-1596). No summary (error, 401, not loaded yet) is no lines:
 * never a stale or guessed number. The stale line is left out at 0, so the pane never claims more than the data says.
 * "Not refreshed recently" is the server's predicate (`isConnectionStale`): not healthy, consent ended, or no sync for 72h.
 */
export function headerLines(summary: ConnectionsSummary | null): HeaderLine[] {
  if (!summary) return [];
  const lines: HeaderLine[] = [{ key: "linked", text: `${summary.linkedAccounts} linked ${summary.linkedAccounts === 1 ? "account" : "accounts"}` }];
  if (summary.staleAccounts > 0) lines.push({ key: "stale", text: `${summary.staleAccounts} ${summary.staleAccounts === 1 ? "account" : "accounts"} not refreshed recently` });
  return lines;
}
