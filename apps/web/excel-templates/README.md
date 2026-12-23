# Cellar monthly budget template (PRI-1876, spec PRI-1723 §3)

Two files, both built by `node excel-templates/build-budget.mjs` (no dependency, deterministic;
`src/lib/budget-template.test.ts` fails if the committed files differ from a rebuild):

- `public/downloads/cellar-budget-template.xlsx`: the template. No data.
- `public/downloads/cellar-budget-sandbox-fixture.xlsx`: the same workbook with 28 **synthetic** transactions
  (every description starts `SANDBOX`), so you can see it work without connecting anything.

Download-only (Board decision on PRI-1723, 2026-11-28). No add-in code, no macro, no query, no connection, no token.
Pure formulas over the `Cellar_Transactions` table. Needs Excel 2019 or later (SUMIFS, EDATE, tables; no dynamic arrays).

## Amount sign (confirmed) and liability balance sign (not confirmed)

- **`Amount`: money in is positive, money out is negative, for every account type.** `signedAmount` in
  `packages/akoya/src/index.ts` signs from Akoya's `DEBIT`/`CREDIT` memo only; `packages/akoya/src/data.test.ts`
  asserts a credit-card purchase (`DEBIT 54.21`) becomes `-54.21` and a card or mortgage payment (`CREDIT`) becomes positive.
  The template relies on this: spending = minus the sum, shown as a positive number.
- **Liability `Balance` (net worth and debt templates): not confirmed.** The code reads `principalBalance` (loan) and
  `currentBalance` (line of credit) as the provider sends them and does not flip the sign (`BALANCE_FIELDS`, same file);
  `balanceType` (`ASSET`/`LIABILITY`) is carried separately. The repo holds no recorded sandbox balance response, and this
  ticket ran against no live sandbox, so whether a card balance arrives as a positive amount owed or a negative number is
  still open. The budget template does not read balances. The net worth build must check one sandbox liability account first
  and use `Type` to flip the sign if needed.

## What it reads

`Cellar_Transactions`: `Date`, `Amount`, `Category Mapping`. Nothing else, and nothing is added to any Pane sheet.
The template ships a `Transactions` sheet holding an empty `Cellar_Transactions` table with Pane's headers, so the
Excel add-in's refresh fills that table (it adopts a `Cellar_*` table already on the sheet).

## What you type

- **Budget!B2**: the year.
- **Budget, yellow cells**: your monthly budget per category. Budgets live only in this file; Pane has no budget concept.
- **Categories**: up to 8 income and 30 spending category names, and the one transfer category name (default `Transfer`).
  Type each exactly as the `Category Mapping` column spells it (matching ignores case).

## What it shows

Summary, then Budget, Actual and Difference blocks (categories down, 12 months across, plus a year total).
Spending is positive. Difference is positive when you are ahead of budget (income above, spending below).
Reconciliation, so totals match the sum of all transactions in the month:
`Net = Income - Spending + Uncategorised + Not in your category list`, and `Net + Transfers = every transaction`,
with a per-month `OK`/`CHECK`. **Uncategorised** is rows with a blank `Category Mapping`. **Not in your category list** is
rows whose category is on neither list. **Transfers** are excluded from income, spending and net, and shown on their own line.

## Limits

- Category names are typed, not discovered (no dynamic arrays, so it also works in Excel 2019). A new category in your
  rules shows up under "Not in your category list" until you add it to Categories.
- A duplicate name (or the transfer name also listed as a category) is flagged on Categories and breaks the totals until fixed.
- No category groups or sub-categories: `Category Mapping` is one flat text value.
- A pending transaction can move a month's actual when it posts under a different date (no pending column).
- Transfers are only excluded if your rules map them to the named transfer category.
- A category name containing `*`, `?` or `~`, or starting with `<`, `>` or `=`, acts as a SUMIFS wildcard or operator and can mis-match.
- Sharing the file shares the budget and the transactions in it. Cellar's encryption does not cover the file.

## What was and wasn't tested

Tested: every formula in the fixture recalculated with HyperFormula (structured references rewritten to plain
ranges for the check), 0 formula errors, and each month's Income, Spending, Uncategorised, Not-in-list and Transfers
matched an independent calculation from the fixture rows (0 mismatches). Not tested: opening the file in Excel itself or
LibreOffice (neither is available on the build machine), so the table part, styles and `fullCalcOnLoad` are untested
in a real Excel. Please open the fixture in Excel once before relying on it.
