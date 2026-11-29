// The nested account picker's logic (PRI-641): groups, the tri-state header and per-workbook persistence.
// Pure, so the Sheets add-on and the LibreOffice extension can mirror it and the tests pin one behaviour.
import type { ApiRow } from "./model.ts";

export interface PickerAccount {
  id: string;
  label: string;
}
export interface PickerGroup {
  connectionId: string;
  institution: string;
  accounts: PickerAccount[];
}
export type GroupState = "all" | "none" | "mixed";

const ACCOUNT_TYPES: Record<string, string> = {
  CHECKING: "Checking",
  SAVINGS: "Savings",
  CREDITCARD: "Credit card",
  CREDIT_CARD: "Credit card",
  LOAN: "Loan",
  MORTGAGE: "Mortgage",
  INVESTMENT: "Investment",
  "401K": "401k",
  IRA: "IRA",
  BROKERAGE: "Brokerage",
  BROKERAGEPRODUCT: "Brokerage",
};

const str = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v));

/** D2: a known account type reads as a word; anything else is title-cased with "_" turned into spaces. */
export function accountTypeLabel(type: unknown): string {
  const t = str(type);
  const known = ACCOUNT_TYPES[t.toUpperCase()];
  if (known) return known;
  return t
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/(^|\s)\S/g, (c) => c.toUpperCase());
}

/**
 * Sandbox names carry the bank in front ("mikomo TRADITIONAL IRA"). Drops a leading institution name, a leading
 * word that is the institution's first word, or a leading provider id, case-insensitively. A name that is only the
 * institution is left alone here and falls back to the type in accountLabel.
 */
function withoutInstitution(name: string, row: ApiRow): string {
  const lead = [row.institutionName, row.institutionId, row.providerId, row.provider].map(str).filter(Boolean);
  const lower = name.toLowerCase();
  if (lead.some((c) => c.toLowerCase() === lower)) return "";
  const boundary = (n: number) => n < name.length && /[\s:\-–—]/.test(name[n]!);
  const cut = (n: number) => name.slice(n).replace(/^[\s:\-–—]+/, "");
  for (const c of lead.map((x) => x.toLowerCase())) {
    if (lower.startsWith(c) && boundary(c.length)) return cut(c.length);
  }
  const firstWord = /^\S+/.exec(name)?.[0] ?? "";
  if (firstWord && lead.some((c) => c.toLowerCase().split(/\s+/)[0] === firstWord.toLowerCase() || c.toLowerCase() === firstWord.toLowerCase())) return cut(firstWord.length);
  return name;
}

/** D1, "Personal Checking ••8282": the account name (else its type) without the institution prefix, and the last 4 digits of the mask. */
export function accountLabel(row: ApiRow): string {
  const name = withoutInstitution(str(row.name), row) || accountTypeLabel(row.accountType) || "Account";
  const last4 = str(row.mask).replace(/\D/g, "").slice(-4);
  return last4 ? `${name} ••${last4}` : name;
}

/** One group per connection (two logins at one bank are two groups), in first-seen order. */
export function groupAccounts(rows: readonly ApiRow[]): PickerGroup[] {
  const groups = new Map<string, PickerGroup>();
  for (const r of rows) {
    // An export without connectionId (older server) falls back to the institution name so nothing is dropped.
    const connectionId = str(r.connectionId) || `inst:${str(r.institutionName)}`;
    let g = groups.get(connectionId);
    if (!g) groups.set(connectionId, (g = { connectionId, institution: str(r.institutionName) || "Bank", accounts: [] }));
    g.accounts.push({ id: str(r.id), label: accountLabel(r) });
  }
  return [...groups.values()];
}

export function groupState(group: PickerGroup, selected: ReadonlySet<string>): GroupState {
  const n = group.accounts.filter((a) => selected.has(a.id)).length;
  return n === 0 ? "none" : n === group.accounts.length ? "all" : "mixed";
}

export function selectedCount(group: PickerGroup, selected: ReadonlySet<string>): number {
  return group.accounts.filter((a) => selected.has(a.id)).length;
}

export function groupHeading(group: PickerGroup, selected: ReadonlySet<string>): string {
  return `${group.institution} (${selectedCount(group, selected)} of ${group.accounts.length})`;
}

/** Checked → none; unchecked or mixed → all. */
export function toggleGroup(group: PickerGroup, selected: ReadonlySet<string>): Set<string> {
  const next = new Set(selected);
  const clear = groupState(group, selected) === "all";
  for (const a of group.accounts) clear ? next.delete(a.id) : next.add(a.id);
  return next;
}

export function toggleAccount(id: string, selected: ReadonlySet<string>): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** What is persisted: account IDs only. `known` lets a later session tell "new account" from "unticked". */
export interface StoredSelection {
  selected: string[];
  known: string[];
}

/** Stored choices apply to accounts we have seen; an account never seen before is ticked by default. */
export function reconcileSelection(stored: StoredSelection | null, currentIds: readonly string[]): Set<string> {
  if (!stored) return new Set(currentIds);
  const known = new Set(stored.known);
  const chosen = new Set(stored.selected);
  return new Set(currentIds.filter((id) => !known.has(id) || chosen.has(id)));
}

export function toStored(selected: ReadonlySet<string>, currentIds: readonly string[]): StoredSelection {
  return { selected: currentIds.filter((id) => selected.has(id)), known: [...currentIds] };
}

const SETTINGS_KEY = "pane.accountSelection";

/** The workbook's settings bag, per workbook and travelling with the file. Account IDs only: see picker-store.ts. */
export interface SettingsBag {
  get(name: string): unknown;
  set(name: string, value: unknown): void;
  saveAsync(cb?: (r: unknown) => void): void;
}

export function loadSelection(settings: Pick<SettingsBag, "get">): StoredSelection | null {
  try {
    const v = settings.get(SETTINGS_KEY) as Partial<StoredSelection> | null | undefined;
    const ok = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === "string");
    return v && ok(v.selected) && ok(v.known) ? { selected: v.selected, known: v.known } : null;
  } catch {
    return null;
  }
}

export function saveSelection(settings: SettingsBag, value: StoredSelection): void {
  settings.set(SETTINGS_KEY, value);
  settings.saveAsync();
}
