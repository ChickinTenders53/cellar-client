// The only place the add-in touches the workbook's settings bag (PRI-641). It stores the account
// selection (account IDs, see picker.ts) and nothing else; T-CLIENT-1 has the credential rules.
import { loadSelection, saveSelection, type SettingsBag, type StoredSelection } from "./picker.ts";

/** `window.Office`; typed loosely because the document settings are outside the types the pane declares. */
type OfficeDoc = { context: unknown };
const bagOf = (office: OfficeDoc) => (office.context as { document?: { settings?: SettingsBag } } | undefined)?.document?.settings;

export function loadWorkbookSelection(office: OfficeDoc): StoredSelection | null {
  const bag = bagOf(office);
  return bag ? loadSelection(bag) : null;
}

export function saveWorkbookSelection(office: OfficeDoc, value: StoredSelection): void {
  const bag = bagOf(office);
  if (bag) saveSelection(bag, value);
}
