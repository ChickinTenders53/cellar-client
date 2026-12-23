# Cellar net worth over time template (PRI-1877, spec PRI-1723 §1)

Two files, both built by `node excel-templates/build-networth.mjs` (no dependency, deterministic;
`src/lib/networth-template.test.ts` fails if the committed files differ from a rebuild):

- `public/downloads/cellar-networth-template.xlsx`: the template. No data.
- `public/downloads/cellar-networth-sandbox-fixture.xlsx`: the same workbook with 6 **synthetic** accounts (checking,
  savings, brokerage, a credit card, a mortgage, a disconnected savings), 32 balance rows and 4 manual rows. Every name
  starts `Sandbox` / `SANDBOX`. Settings shows one CHECK on purpose (a history row for an account not on Accounts).

Download-only (Board decision on PRI-1723, 2026-11-28). No add-in code, no macro, no query, no connection, no token.
Pure formulas. Needs Excel 2019 or later (MAXIFS, SUMIFS, COUNTIFS, EOMONTH, SUMPRODUCT, tables; no dynamic arrays).

## What it reads

- `Cellar_BalanceHistory`: `Date`, `Account ID`, `Balance`.
- `Cellar_Accounts`: `Account ID`, `Account`, `Type`.

The template ships empty `Accounts` and `Balance History` sheets holding those tables with Pane's headers, so the Excel
add-in's refresh fills them. Nothing is added to any Pane sheet.

## What you type

- **Settings, Liability account types**: the `Type` values that count as liabilities (default Credit card, Loan, Mortgage).
  Any other type counts as an asset.
- **Manual accounts** (optional, a table named `Manual_Accounts`): `Name`, `Kind` (Asset or Liability), `Value`, `Since`
  (blank = from the start), `Until` (blank = still counted; the value stops counting on that date). To revalue, end the
  old row and add a new one. This is your own data in your file; Cellar does not collect it.
- **Settings, Last month shown** (optional): defaults to the month of your latest sync.

## What it shows

36 month-end rows ending at the last month shown: Cellar assets, manual assets, Cellar liabilities, manual liabilities,
total assets, total liabilities and net worth, plus a line chart (total assets, total liabilities, net worth).
Liabilities are a positive amount owed. Net worth = total assets - total liabilities.

## Rules and limits

- **History starts at the first sync.** Cellar has no balances before it, so rows before the first sync month show `#N/A`
  (hidden by a conditional format, skipped by the chart). Accounts you connect later appear from their first sync, so net
  worth steps up that month; it is not backfilled.
- **Each month-end uses the last balance on or before that day**, per account. A month with no sync repeats the previous
  balance. Balance History is a sync log, so this is the last sync, not a true end-of-day balance.
- **Disconnected accounts: carry forward.** An account that stops syncing keeps its last balance in every later month.
  To stop counting a closed account, delete its row from Accounts (its history is then left out and the Settings check
  counts it), or offset it with a manual row. The template cannot tell "disconnected" from "closed".
- **Liability sign: not confirmed.** The repo holds no recorded sandbox balance response (see
  `README.md` here, "Amount sign"), so whether a card or loan balance arrives positive or negative is open. The template
  uses the absolute value for liability types, so both work. A liability account with a real credit balance (overpaid
  card) is therefore counted as debt, not as an asset.
- Up to 60 accounts on `Accounts`; more are left out and the Settings check says so.
- An account whose `Type` is not in the liability list counts as an asset, including types the add-in title-cases that you
  did not expect. Check the Type column once.
- A manual row with a text `Value` makes the manual totals `#VALUE!`. Type numbers only.
- Sharing the file shares your balances and manual accounts. Cellar's encryption does not cover the file.

## What was and wasn't tested

Tested: every formula in both files recalculated with HyperFormula (structured references rewritten to plain ranges):
0 formula errors outside the intended `#N/A` rows; for each of the 7 fixture months, Cellar assets, manual assets,
Cellar liabilities, manual liabilities, totals and net worth matched an independent calculation from the fixture rows
(0 mismatches); all XML parts are well-formed. Not tested: opening the files in Excel itself or LibreOffice (neither is
available on the build machine), so the chart, table parts, conditional format, data validation and `fullCalcOnLoad` are
untested in a real Excel. Please open the fixture in Excel once before relying on it.
