# Cellar debt payoff template (PRI-1878, spec PRI-1723 §2)

Two files, both built by `node excel-templates/build-debt.mjs` (no dependency, deterministic;
`src/lib/debt-payoff-template.test.ts` fails if the committed files differ from a rebuild):

- `public/downloads/cellar-debt-payoff-template.xlsx`: the template. No data.
- `public/downloads/cellar-debt-payoff-sandbox-fixture.xlsx`: the same workbook with 8 **synthetic** accounts (two assets,
  five debts with typed APR and minimum, and one store card with none typed, so Settings shows one CHECK on purpose).
  Every name starts `Sandbox`.

Download-only (Board decision on PRI-1723, 2026-11-28). No add-in code, no macro, no query, no connection, no token.
Pure formulas. Needs Excel 2019 or later (SUMIFS, COUNTIF, EDATE, SUMPRODUCT, tables; no dynamic arrays).

## What it reads

`Cellar_Accounts`: `Account`, `Type`, `Current balance`, `Account ID`. Nothing else, and nothing is added to any Pane sheet.
Debts are the accounts whose `Type` is on Settings' liability list (Credit card, Loan, Mortgage by default).

## What you type

- **Debt inputs** (table `Debt_Inputs`): per debt, `Account` (pick from the list), `APR`, `Minimum payment`.
  **Pane does not collect APR or minimum payment** and this template does not change that; the numbers live only in your file.
- **Settings**: the extra payment per month (default 0), the first payment month (default next month), the liability types.

## What it shows

Plan sheet: snowball (smallest balance first) and avalanche (highest APR first) side by side: months to debt-free,
debt-free month, total interest, total paid, the payoff month of each debt in order, and a line chart of total debt owed.
The grids are on the Snowball and Avalanche sheets (30 years by 10 debts, no iteration, no macros).

## Model and limits (estimates only)

- **An estimate from the numbers you typed**, assuming each APR is fixed and every payment is made in full every month.
  Not advice. No fees, promotional rates, grace periods, daily compounding or changing minimums.
- Month: interest = opening balance x APR / 12, rounded to the cent; then every minimum (capped at what is owed); then the
  remaining money (extra plus freed-up minimums) goes down the order, to the first debt that still has a balance.
- The order is fixed from today's balances (snowball: balance ascending; avalanche: APR descending; ties by balance, then
  Accounts order). It does not re-sort as balances change.
- **Liability sign: not confirmed** (see `README.md` here, "Amount sign"). The template takes the absolute value, so a card
  reported as positive or negative both count as owed. An overpaid card is counted as debt.
- Up to 10 debts and 360 months. A debt with no APR or no minimum above 0 is left out and Settings says so. Duplicate debt
  names, input rows that match no debt, and a plan that does not reach zero in 30 years are all flagged on Settings.
- A long mortgage is included by default. To plan only other debts, remove `Mortgage` from Settings' liability list.
- Sharing the file shares your balances and the numbers you typed. Cellar's encryption does not cover the file.

## What was and wasn't tested

Tested: every formula in both files recalculated with HyperFormula (structured references rewritten to plain ranges): 0
formula errors outside the intended `#N/A` chart padding on Calc. For the fixture, months to debt-free (163 snowball, 162
avalanche), total interest (97,784.57 / 97,272.73) and total paid matched an independent JavaScript simulation of the same
rules, and each debt's payoff month matched. Not tested: opening the files in Excel itself or LibreOffice (neither is
available on the build machine), so the chart, table parts, data validation (including the cross-sheet list) and
`fullCalcOnLoad` are untested in a real Excel. Please open the fixture in Excel once before relying on it.
