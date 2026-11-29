# Cellar Excel add-in (PRI-188)

Office.js task-pane add-in for Excel 365, 2021 and 2024. Sideloaded only; no AppSource listing (Phase 3).
The manifest requires SharedRuntime 1.1, so Excel 2016, Excel 2019 and Excel for iPad cannot install it.
Design: `docs/SECURITY.md` §20.4 (pairing), §20.5 (framing), §20.9 (formula injection).

## What lives where

| Path | What |
|---|---|
| `manifest.template.xml` | Pinned XML manifest (OfficeApp 1.1, not the unified manifest). `{{APP_ORIGIN}}` is filled in by `scripts/build-manifest.mjs`. |
| `src/` | Pure logic with no UI: pairing-message origin check, requirement-set check, export client, table writer, token store. Unit-tested. |
| `apps/web/src/app/addin/excel/{connect,taskpane}` | The two pages. They are served by the web app, so the task pane is same-origin with `/export/v1/*` (no CORS). |
| `apps/web/src/security-headers.ts` | Per-route CSP: the task pane is the only framable page, and only by Office hosts. |

## How sign-in works

1. Task pane calls `Office.context.ui.displayDialogAsync(<origin>/addin/excel/connect)`. The dialog is a top-level window, so the Cellar session cookie is first-party there. (In the task pane frame it would be third-party and blocked on Excel on the web and Mac.)
2. No session: the dialog goes to `/login?next=/addin/excel/connect` (fixed allowlist, `src/lib/safe-next.ts`).
3. The user confirms; the page requests a 10-minute single-use pairing code and returns it with `messageParent(code, { targetOrigin })`.
4. The task pane accepts the message only if `arg.origin` is its own origin, closes the dialog, revokes any old token on this device, exchanges the code at `POST /export/v1/pair`, and keeps the token in `localStorage` on our origin. Never in the workbook.
5. Sign out calls `POST /export/v1/token/revoke`, then clears `localStorage`.

Requirement sets: `ExcelApi 1.4`, `DialogApi 1.1` and `DialogOrigin 1.1` (the last is checked at runtime only, so a host without it shows the message instead of hiding the add-in). On a host without them the pane shows which one is missing and does nothing else.

## Build the manifest

```sh
PANE_APP_ORIGIN=https://<your-pane-host> pnpm --filter @pane/excel-addin build   # writes dist/manifest.xml
```

The origin must be `https` (Office refuses `http`), reachable only over Tailscale for the homelab, with a certificate the host trusts (`tailscale cert`). Cellar's `API_ORIGIN` and `/export/v1` rewrite must be running behind it. Sandbox data only.

## Sideload

**Excel on the web.** Open a workbook at office.com (with a Microsoft account you may use for this), then Home > Add-ins > More Add-ins > My Add-ins > Manage My Add-ins > Upload My Add-in, and choose `dist/manifest.xml`. The Cellar button appears on the Home tab.

**Excel for Windows (365, 2021, 2024).** Share a folder containing `manifest.xml` (a local network share path, `\\host\share`). In Excel: File > Options > Trust Center > Trust Center Settings > Trusted Add-in Catalogs, add the share's path, tick "Show in Menu", restart Excel. Then Insert > My Add-ins > Shared Folder > Cellar > Add.

**Excel for Mac.** Copy `manifest.xml` to `~/Library/Containers/com.microsoft.Excel/Data/Documents/wef/` (create `wef` if missing), restart Excel, then Insert > Add-ins > My Add-ins > Developer Add-ins > Pane.

Use `pnpm --filter @pane/web build && pnpm --filter @pane/web start` (or `dev`) and a sandbox user created with the account CLI. Never a real bank login.

## Upgrading to 0.2.0.0 (one-time re-upload)

Version `0.2.0.0` adds a shared runtime to the manifest (fill on open, below). Excel does not pick up a changed manifest by itself, so upload it once more: remove the old Cellar add-in, then sideload the new `dist/manifest.xml` as described above (on the web: Manage My Add-ins > Upload My Add-in; on Windows: replace `manifest.xml` in the shared folder, restart Excel, and add Cellar again from Shared Folder). Your sheets are untouched, and the first fill after that offers the new option.

## Refresh and automatic fill (PRI-1722)

**Refresh** is the button in the pane (labelled `Fill refreshed data`). It reads everything Cellar has for the ticked accounts, opens it here, and upserts it into the sheets, as below.

**Fill this workbook automatically** is a checkbox under the button, on by default after a workbook's first successful fill. While it is on, Excel loads the add-in hidden each time you open that workbook and runs the same fill, with no click. Microsoft's rule is that a workbook never loads an add-in the first time it is opened, so pairing and the first fill always happen in the pane. Unticking it stops the automatic fill; the workbook goes back to the button.

What the automatic fill does and does not do:

- It uses the sign-in and the device key this Excel already holds. It never signs in, never asks for a new device, and never opens a dialog. If anything is missing it writes nothing, stops for that session, and the pane says why the next time you open it: *Automatic fill is paused: sign in again.*, *This Excel needs approving again.*, or the existing device messages.
- It never creates a sheet: if the Cellar tables are gone from the workbook, it does nothing. It does not select a cell or switch sheets.
- Excel for Mac keeps the button only.
- The pane never opens by itself. From 7 days before the sign-in ends (it lasts 90 days), the pane warns you that automatic fill will pause.
- The automatic fill reads every ticked account and no date range (the From and To dates in the pane apply to the button only).
- The only thing stored for this is Office's own per-workbook startup flag. The sign-in is not put in the workbook.

### While the workbook stays open (PRI-1724)

With **Fill this workbook automatically** on, the add-in also looks for new data every 5 minutes (give or take 30 seconds) for as long as the workbook is open, whether or not the pane is showing.

- **What a check does.** It asks Cellar for records newer than the last ones it saw: eight small requests, about 96 an hour. Nothing is stored for this; the position it remembers lives in memory and is gone when the workbook closes. If anything is new it runs the same fill as the button, including `Category Mapping`, so a rule you edit in the web app reaches old rows at the next check. If nothing is new it writes nothing.
- **Typing is left alone.** All reading and decrypting finishes before Excel is touched, and only rows that differ are written. If you changed or selected a cell on a Cellar sheet in the last 20 seconds, the write waits and tries again; after 10 minutes of waiting it is put off to the next check. Writes use Excel's own wait for cell editing, and on Excel with ExcelApi 1.20 one fill is one undo step. The automatic path never selects a cell or sheet, and never changes a table style or column width.
- **The pane footer** shows *Updated hh:mm* (the last successful fill or check), or *Not updated since hh:mm (offline)*. Nothing is written into the workbook.
- **When Cellar or the network is unavailable**, the next checks wait 10, then 20, then 30 minutes (the longest), and coming back online checks at once.
- **It stops for the session** if Cellar no longer accepts the sign-in or this device, or the keys do not belong to your account. The opened keys are dropped from memory, and the pane says why the next time you open it.
- **It pauses for the session** if Excel refuses the same write three checks in a row. The pane shows the Excel error code and where it happened, never the contents of a cell. The button still works, and a successful click fills and restarts the interval, since it shows the write works. A click while an automatic fill is waiting for you to stop typing cancels that wait and fills straight away with your own choices.

The button and the automatic fill share one fill engine and run one at a time: an automatic check while a fill is running joins it; a click cancels a waiting automatic fill and runs with its own choices. Both write `Category Mapping` the same way.

## Not covered by automated tests

The Playwright test (`apps/web/e2e/excel-addin.spec.ts`) replaces Office.js with a fake host. It proves our pages, headers, pairing, paging and writer ordering, not that real Excel accepts the manifest, honours `frame-ancestors`, or delivers `messageParent` across the COOP policy. Those need one manual run per host; record it in the PR.

Refresh reads every transaction Cellar has for you. The optional From and To dates in the task pane start blank; fill them only to limit the range. The Google Sheets sidebar and the Power Query template behave the same way.

## The sheets (PRI-643)

Refresh writes three sheets, each an Excel table (banded rows, header row frozen, widths set when Cellar creates it). Dates are real Excel dates, money has a currency format, and text columns are Text-formatted. The layout is the same in every Cellar client.

| Sheet | Columns, in order |
|---|---|
| **Transactions** | Date (`yyyy-mm-dd`), Description, Amount (inflow +, outflow −), Account, Institution, Transaction ID, Account ID |
| **Accounts** | Account, Institution, Type, Current balance, Available, Last synced (`yyyy-mm-dd hh:mm`), Account ID |
| **Balance History** | Date (`yyyy-mm-dd hh:mm`), Account, Institution, Balance, Available, Balance ID, Account ID |

- **Account** reads like `Personal Checking ••8282`: the account's name without the bank's name in front, then the last 4 digits of its mask. With no name it shows the type. Type reads as Checking, Savings, Credit card, Mortgage, 401k, IRA, Brokerage; anything else is title-cased. The same helper (`accountLabel` in `src/picker.ts`) labels the picker.
- **Posted transactions only.** A pending item is not written. It appears on a later refresh, once it posts, under the same Transaction ID. A row an earlier refresh wrote stays as it is.
- Posted dates are calendar dates (no time zone shift). Last synced and the balance Date are shown in your local time.
- A column you add beside or inside a table (for example Notes) survives every refresh: Cellar never writes into a column whose header it does not own.

## How Refresh writes (PRI-638, PRI-643)

Every sheet is upserted by its ID column (Transaction ID, Account ID on Accounts, Balance ID). Cellar finds each of its columns **by header text**, wherever it is, so you can sort the table, drag columns around or insert your own, and Refresh still matches every row and writes only under Cellar's headers. A known ID is updated in place, a new ID is appended, and nothing is ever deleted or cleared, so a row Cellar no longer exports stays in the sheet. Appended rows get a blank cell in your own columns. Writes go in chunks of 500 rows per Excel request. Text columns are formatted as Text before any value is written (§20.9).

If Excel rejects a write part-way, the task pane says the sheets may be partly updated (each row is either as it was or already updated, and none is deleted) and shows the Office error code and API location (for example `InvalidArgument at Range.values`), never cell content. App code does not log to the console (SECURITY.md §9). Refresh again to finish.

Refresh stops before writing a sheet, and says why, when:

- **A Cellar header is missing** (renamed or deleted): *The Transactions sheet is missing Cellar's "Description" column. Restore it, or rename the sheet to start a fresh one.*
- **The sheet uses the old layout** (raw headers such as `postedDate` or `balanceId`, from before PRI-643): *This sheet uses Cellar's old layout. Rename or delete the Transactions sheet, then refresh to create the new one.* Nothing is migrated or deleted automatically, because moving columns of yours that Cellar cannot identify would not be safe.
- **A sheet named Accounts, Balance History or Transactions holds other data but no Cellar table.** Rename or delete it.

Other sheets are still updated. New tables are named `Pane_Transactions`, `Pane_Accounts` and `Pane_BalanceHistory` (with a number after them if the workbook already has one, for example on a renamed old sheet).
