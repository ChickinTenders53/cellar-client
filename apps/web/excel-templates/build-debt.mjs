// Builds the debt payoff template (PRI-1878, spec PRI-1723 §2) and its sandbox-fixture workbook.
// Deterministic (fixed timestamps, stored ZIP), no dependency. Usage: node excel-templates/build-debt.mjs
// Output: public/downloads/cellar-debt-payoff-template.xlsx and cellar-debt-payoff-sandbox-fixture.xlsx.
// Pure formulas over Cellar_Accounts plus the APR and minimum payment the user types. No macro, no query, no connection, no token, no data (fixture: synthetic only).
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { zip } from "../power-query/build-template.mjs";
import { NS, RNS, REL, PKG_REL, XML, utf8, S as S0, Sheet, str, num, fx, colLetter, STYLES as STYLES0 } from "./build-budget.mjs";
import { ACCOUNT_HEADERS, LIABILITY_SLOTS, LIABILITY_DEFAULT } from "./build-networth.mjs";

export const DEBTS = 10; // debts the template plans for
export const HORIZON = 360; // months in each schedule grid (30 years)
export const ACC_SLOTS = 60; // Accounts rows scanned for debts
export const INPUT_HEADERS = ["Account", "APR", "Minimum payment"];

const S = { ...S0, monthYear: 14, datetime: 15, inputDate: 16, inputPct: 17 };
const STYLES = STYLES0
  .replace('<numFmts count="4">', '<numFmts count="6">')
  .replace("</numFmts>", '<numFmt numFmtId="168" formatCode="mmm yyyy" /><numFmt numFmtId="169" formatCode="yyyy-mm-dd hh:mm" /></numFmts>')
  .replace('<cellXfs count="14">', '<cellXfs count="18">')
  .replace("</cellXfs>", '<xf numFmtId="168" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" /><xf numFmtId="169" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" /><xf numFmtId="165" fontId="2" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" /><xf numFmtId="10" fontId="2" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" /></cellXfs>');

const AC = "Cellar_Accounts", DI = "Debt_Inputs";
const EXTRA = "Settings!$C$2", START = "Settings!$C$6";
const D1 = 5, DN = D1 + DEBTS - 1; // Debts sheet data rows
const dr = (col) => `Debts!$${col}$${D1}:$${col}$${DN}`;

// ---- Strategy grid geometry ----
const G0 = 10, GN = G0 + HORIZON; // month 0 row .. last month row
const cM = (k) => colLetter(7 + k - 1), cP = (k) => colLetter(7 + DEBTS + k - 1), cB = (k) => colLetter(7 + 2 * DEBTS + k - 1); // k = 1..DEBTS
const MA = cM(1), MZ = cM(DEBTS), PA = cP(1), PZ = cP(DEBTS), BA = cB(1), BZ = cB(DEBTS);

function startSheet(fixture) {
  const sh = new Sheet();
  const lines = [
    [fixture ? "Cellar debt payoff: SANDBOX FIXTURE" : "Cellar debt payoff", S.title],
    [fixture ? "Every account, balance, APR and payment in this file is synthetic test data made up for this demonstration. It is not anyone's real money. The Settings sheet shows one CHECK on purpose: a debt account with no APR or minimum payment typed, left out of the plan." : "This workbook holds no data, no token and no credential. It reads only the Accounts sheet in this workbook, plus the APR and minimum payments you type.", S.bold],
    ["", S.plain],
    ["These are estimates, not advice. They use only the numbers you type, assume each APR stays fixed and each payment is made in full every month, and ignore fees, promotional rates and changes in your minimums. Your lenders' own statements are the truth.", S.bold],
    ["", S.plain],
    ["What to do", S.bold],
    ["1. Fill Accounts with the Cellar add-in (Home > Cellar > Refresh). It uses the Cellar_Accounts table already on that sheet. Debts are the accounts whose Type is a liability type (Credit card, Loan, Mortgage by default).", S.plain],
    ["2. On Debt inputs, type each debt's APR and minimum monthly payment once. Cellar does not collect them; they stay in this file. Pick the Account from the list so the name matches exactly.", S.plain],
    ["3. On Settings, type the extra amount you can add each month and the first payment month.", S.plain],
    ["4. Read the Plan sheet: snowball (smallest balance first) and avalanche (highest APR first) side by side, with a chart.", S.plain],
    ["", S.plain],
    ["What it assumes", S.bold],
    ["Interest for a month is the opening balance times APR / 12, rounded to the cent, added before that month's payment. No grace periods, no daily compounding, no fees.", S.plain],
    ["Every month you pay all minimums plus your extra amount. When a debt is paid off, its minimum rolls into the next debt in the order (the snowball effect). The order is fixed at the start, from today's balances.", S.plain],
    ["Balances are today's Current balance from Accounts, shown as an amount owed whether the bank reports it as positive or negative (absolute value). An overpaid card with a credit balance would be counted as debt.", S.plain],
    [`Up to ${DEBTS} debts and ${HORIZON} months (30 years). A debt whose minimum does not cover its monthly interest, with nothing rolled in, never reaches zero; the Plan says so.`, S.plain],
    ["Debts with no APR or minimum typed are left out of the plan, and Settings shows a CHECK. A mortgage with a long term can be included, or its type removed from the liability list on Settings to plan only your other debts.", S.plain],
    ["Needs Excel 2019 or later (SUMIFS, COUNTIF, EDATE, SUMPRODUCT and tables only; no dynamic arrays used).", S.plain],
    ["Sharing the file shares your balances and the numbers you typed; Cellar's encryption does not cover it.", S.plain],
  ];
  lines.forEach(([t, s], i) => t && sh.set(i + 1, 0, str(t, s)));
  return sh;
}

function settingsSheet(fixture) {
  const sh = new Sheet();
  sh.set(1, 0, str("Liability account types (these are your debts)", S.bold));
  for (let i = 0; i < LIABILITY_SLOTS; i++) sh.set(2 + i, 0, LIABILITY_DEFAULT[i] ? str(LIABILITY_DEFAULT[i], S.inputText) : { t: "e", s: S.inputText });
  sh.set(10, 0, str("Type each exactly as the Type column on Accounts shows it (case does not matter). Any other type is ignored.", S.note));
  sh.set(1, 2, str("Extra payment per month", S.bold));
  sh.set(2, 2, num(fixture ? 250 : 0, S.inputMoney));
  sh.set(3, 2, str("On top of all minimum payments. Type 0 for none.", S.note));
  sh.set(5, 2, str("First payment month", S.bold));
  sh.set(6, 2, fixture ? num(day(2026, 12, 1), S.inputDate) : fx("EOMONTH(TODAY(),0)+1", S.inputDate));
  sh.set(7, 2, str(fixture ? "Typed in this sandbox file so the dates stay put." : "Defaults to next month. Type a date to pin it.", S.note));
  sh.set(12, 0, str("Checks (each should be 0)", S.bold));
  const checks = [
    ["Debts with no APR or minimum payment typed (left out of the plan)", `COUNTIF(${dr("G")},"Needs*")`],
    [`Debt accounts beyond the ${DEBTS} this template plans for (left out)`, `MAX(0,Calc!E${2 + ACC_SLOTS}-${DEBTS})`],
    ["Debt inputs rows whose Account matches no debt on Accounts (ignored)", `SUMPRODUCT((${DI}[Account]<>"")*(COUNTIF(${dr("B")},${DI}[Account]&"")=0))`],
    ["Debts sharing a name with another debt (inputs would be ambiguous)", `SUMPRODUCT((${dr("B")}<>"")*(COUNTIF(${dr("B")},${dr("B")}&"")>1))`],
    [`Accounts beyond the ${ACC_SLOTS} this template scans (left out)`, `MAX(0,COUNTA(${AC}[Account ID])-${ACC_SLOTS})`],
    ["Strategies that do not reach zero within 30 years (Snowball + Avalanche)", `Snowball!B6+Avalanche!B6`],
  ];
  checks.forEach(([label, f], i) => { sh.set(13 + i, 0, str(label)); sh.set(13 + i, 1, fx(f)); });
  sh.set(13 + checks.length, 0, str("Overall"));
  sh.set(13 + checks.length, 1, fx(`IF(SUM(B13:B${12 + checks.length})=0,"OK","CHECK")`, S.bold));
  return sh;
}
const OVERALL = "Settings!B19";

function inputsSheet(rows) {
  const sh = new Sheet();
  sh.set(1, 0, str("Debt inputs: type your APR and minimum payment", S.title));
  sh.set(2, 0, str("Cellar does not collect these, and this file is the only place they live. Pick the Account from the list (it lists the debts found on Accounts). APR is the yearly rate, for example 19.99%. Minimum payment is what the lender asks for each month.", S.note));
  INPUT_HEADERS.forEach((h, c) => sh.set(4, c, str(h, S.bold)));
  for (let i = 0; i < Math.max(rows.length, 10); i++) {
    const r = 5 + i, m = rows[i];
    sh.set(r, 0, m ? str(m.account, S.inputText) : { t: "e", s: S.inputText });
    sh.set(r, 1, m ? num(m.apr, S.inputPct) : { t: "e", s: S.inputPct });
    sh.set(r, 2, m ? num(m.min, S.inputMoney) : { t: "e", s: S.inputMoney });
  }
  return sh;
}

function debtsSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Debts found on Accounts", S.title));
  sh.set(2, 0, str("Nothing to type here. Debts come from Accounts; APR and minimum come from Debt inputs. Columns J to O are the plan's working numbers.", S.note));
  ["#", "Account", "Type", "Balance owed", "APR", "Minimum payment", "Status", "Accounts row", "Input row", "Counted (1/0)", "Plan balance", "Plan APR", "Plan minimum", "Snowball order", "Avalanche order"].forEach((h, c) => sh.set(4, c, str(h, S.bold)));
  for (let r = D1; r <= DN; r++) {
    const k = r - D1 + 1;
    sh.set(r, 0, num(k));
    sh.set(r, 7, fx(`IFERROR(MATCH($A${r},Calc!$E$3:$E$${2 + ACC_SLOTS},0),"")`));
    sh.set(r, 1, fx(`IF($H${r}="","",INDEX(${AC}[Account],$H${r}))`));
    sh.set(r, 2, fx(`IF($H${r}="","",INDEX(${AC}[Type],$H${r}))`));
    sh.set(r, 3, fx(`IF($H${r}="","",ABS(INDEX(${AC}[Current balance],$H${r})))`, S.money));
    sh.set(r, 8, fx(`IF($H${r}="","",IFERROR(MATCH($B${r},${DI}[Account],0),""))`));
    const pick = (col) => `IF($I${r}="","",IF(INDEX(${DI}[${col}],$I${r})="","",INDEX(${DI}[${col}],$I${r})))`;
    sh.set(r, 4, fx(pick("APR"), 10 /* numFmt applied below */));
    sh.set(r, 5, fx(pick("Minimum payment"), S.money));
    sh.set(r, 9, fx(`IF($H${r}="",0,IF(AND($D${r}>0,ISNUMBER($E${r}),ISNUMBER($F${r})),IF($F${r}>0,1,0),0))`));
    sh.set(r, 6, fx(`IF($H${r}="","",IF($D${r}<=0,"No balance, not counted",IF($J${r}=1,"Counted","Needs APR and minimum payment")))`));
    sh.set(r, 10, fx(`IF($J${r}=1,$D${r},0)`, S.money));
    sh.set(r, 11, fx(`IF($J${r}=1,$E${r},0)`));
    sh.set(r, 12, fx(`IF($J${r}=1,$F${r},0)`, S.money));
    const K = `$K$${D1}:$K$${DN}`, L = `$L$${D1}:$L$${DN}`, J = `$J$${D1}:$J$${DN}`, A = `$A$${D1}:$A$${DN}`;
    sh.set(r, 13, fx(`IF($J${r}=1,SUMPRODUCT(${J}*(${K}<$K${r}))+SUMPRODUCT(${J}*(${K}=$K${r})*(${A}<$A${r}))+1,"")`));
    sh.set(r, 14, fx(`IF($J${r}=1,SUMPRODUCT(${J}*(${L}>$L${r}))+SUMPRODUCT(${J}*(${L}=$L${r})*(${K}<$K${r}))+SUMPRODUCT(${J}*(${L}=$L${r})*(${K}=$K${r})*(${A}<$A${r}))+1,"")`));
  }
  sh.set(DN + 2, 1, str("Totals, counted debts only", S.bold));
  sh.set(DN + 2, 3, fx(`SUM($K$${D1}:$K$${DN})`, S.boldMoney));
  sh.set(DN + 2, 5, fx(`SUM($M$${D1}:$M$${DN})`, S.boldMoney));
  sh.set(DN + 2, 9, fx(`SUM($J$${D1}:$J$${DN})`, S.bold));
  return sh;
}
const DT = DN + 2; // totals row on Debts (16)

function calcSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Helper sheet. Nothing to type here.", S.note));
  ["Accounts row", "Account", "Type", "Is a debt", "Debt number"].forEach((l, i) => sh.set(2, i, str(l, S.bold)));
  for (let i = 1; i <= ACC_SLOTS; i++) {
    const r = 2 + i;
    const pick = (col) => `IFERROR(IF(INDEX(${AC}[${col}],${i})="","",INDEX(${AC}[${col}],${i})),"")`;
    sh.set(r, 0, num(i));
    sh.set(r, 1, fx(pick("Account")));
    sh.set(r, 2, fx(pick("Type")));
    sh.set(r, 3, fx(`IF(C${r}="",0,IF(COUNTIF(Settings!$A$2:$A$${1 + LIABILITY_SLOTS},C${r})>0,1,0))`));
    sh.set(r, 4, fx(r === 3 ? `D${r}` : `E${r - 1}+D${r}`));
  }
  // Chart data: 61 points spread over the longer of the two payoff times.
  ["Point", "Month number", "Month", "Snowball", "Avalanche"].forEach((l, i) => sh.set(2, 6 + i, str(l, S.bold)));
  sh.set(2, 12, str("Months per chart point", S.bold));
  sh.set(3, 12, fx(`MAX(1,ROUNDUP(MAX(Snowball!$B$5,Avalanche!$B$5)/60,0))`));
  sh.set(4, 12, str("Longest payoff, months", S.bold));
  sh.set(5, 12, fx(`MAX(Snowball!$B$5,Avalanche!$B$5)`));
  for (let i = 0; i <= 60; i++) {
    const r = 3 + i;
    sh.set(r, 6, num(i));
    sh.set(r, 7, fx(`MIN($G${r}*$M$3,${HORIZON})`));
    sh.set(r, 8, fx(`EDATE(${START},$H${r}-1)`, S.monthYear));
    const val = (sheet) => `IF(($G${r}-1)*$M$3>=$M$5,NA(),INDEX(${sheet}!$D$${G0}:$D$${GN},$H${r}+1))`;
    sh.set(r, 9, fx(val("Snowball"), S.money));
    sh.set(r, 10, fx(val("Avalanche"), S.money));
  }
  return sh;
}

function strategySheet(kind) {
  const snow = kind === "Snowball";
  const ord = snow ? "N" : "O";
  const sh = new Sheet();
  sh.set(1, 0, str(`${snow ? "Snowball: smallest balance first" : "Avalanche: highest APR first"}. Month-by-month schedule`, S.title));
  sh.set(2, 0, str("Helper grid, nothing to type. Each month: interest on the opening balance, every minimum, then all remaining money (extra plus freed-up minimums) goes to the first debt in the order that still has a balance. An estimate from the numbers you typed.", S.note));
  sh.set(3, 0, str("Starting total owed"));
  sh.set(3, 1, fx(`D${G0}`, S.money));
  sh.set(4, 0, str("Monthly budget (minimums + extra)"));
  sh.set(4, 1, fx(`Debts!$F$${DT}+${EXTRA}`, S.money));
  sh.set(5, 0, str("Months to debt-free"));
  sh.set(5, 1, fx(`IF(B3<=0,0,IF(D${GN}>0,${HORIZON},COUNTIF(D${G0 + 1}:D${GN},">0")+1))`));
  sh.set(6, 0, str("Not paid off in 30 years (1 = yes)"));
  sh.set(6, 1, fx(`IF(AND(B3>0,D${GN}>0),1,0)`));
  sh.set(7, 0, str("Total interest"));
  sh.set(7, 1, fx(`G${GN}`, S.money));
  sh.set(3, 6, str("Priority", S.bold));
  sh.set(4, 6, str("Debts row", S.bold));
  sh.set(5, 6, str("Account", S.bold));
  sh.set(6, 6, str("Monthly rate", S.bold));
  sh.set(7, 6, str("Minimum", S.bold));
  const hdr = ["Month #", "Payment month", "Extra pool", "Total balance", "Total paid", "Interest", "Cumulative interest"];
  hdr.forEach((h, c) => sh.set(9, c, str(h, S.bold)));
  for (let k = 1; k <= DEBTS; k++) {
    const m = cM(k), p = cP(k), b = cB(k);
    // header rows live in the Balance block columns
    sh.set(3, 7 + 2 * DEBTS + k - 1 + 0, num(k));
    sh.set(4, 7 + 2 * DEBTS + k - 1, fx(`IFERROR(MATCH(${b}$3,Debts!$${ord}$${D1}:$${ord}$${DN},0),"")`));
    sh.set(5, 7 + 2 * DEBTS + k - 1, fx(`IFERROR(INDEX(${dr("B")},${b}$4),"")`));
    sh.set(6, 7 + 2 * DEBTS + k - 1, fx(`IFERROR(INDEX(${dr("L")},${b}$4)/12,0)`));
    sh.set(7, 7 + 2 * DEBTS + k - 1, fx(`IFERROR(INDEX(${dr("M")},${b}$4),0)`, S.money));
    sh.set(9, 7 + k - 1, fx(`"Minimum: "&${b}$5`));
    sh.set(9, 7 + DEBTS + k - 1, fx(`"Paid: "&${b}$5`));
    sh.set(9, 7 + 2 * DEBTS + k - 1, fx(`"Balance: "&${b}$5`));
    sh.set(G0, 7 + 2 * DEBTS + k - 1, fx(`IFERROR(INDEX(${dr("K")},${b}$4),0)`, S.money));
  }
  sh.set(G0, 0, num(0));
  sh.set(G0, 3, fx(`SUM(${BA}${G0}:${BZ}${G0})`, S.money));
  sh.set(G0, 6, num(0, S.money));
  for (let r = G0 + 1; r <= GN; r++) {
    sh.set(r, 0, num(r - G0));
    sh.set(r, 1, fx(`EDATE(${START},$A${r}-1)`, S.monthYear));
    sh.set(r, 2, fx(`$B$4-SUM(${MA}${r}:${MZ}${r})`, S.money));
    sh.set(r, 3, fx(`SUM(${BA}${r}:${BZ}${r})`, S.money));
    sh.set(r, 4, fx(`SUM(${PA}${r}:${PZ}${r})`, S.money));
    sh.set(r, 5, fx(`ROUND(D${r}-D${r - 1}+E${r},2)`, S.money));
    sh.set(r, 6, fx(`G${r - 1}+F${r}`, S.money));
    for (let k = 1; k <= DEBTS; k++) {
      const m = cM(k), p = cP(k), b = cB(k), prev = `${b}${r - 1}`;
      const owed = `(${prev}+ROUND(${prev}*${b}$6,2))`;
      const minPaid = k === 1 ? "0" : `SUM(${MA}${r}:${cM(k - 1)}${r})`;
      const paid = k === 1 ? "0" : `SUM(${PA}${r}:${cP(k - 1)}${r})`;
      sh.set(r, 7 + k - 1, fx(`MIN(${b}$7,${owed})`, S.money));
      sh.set(r, 7 + DEBTS + k - 1, fx(`ROUND(MIN(${owed},${m}${r}+MAX(0,$C${r}-(${paid}-${minPaid}))),2)`, S.money));
      sh.set(r, 7 + 2 * DEBTS + k - 1, fx(`ROUND(${owed}-${p}${r},2)`, S.money));
    }
  }
  return sh;
}

// ---- Plan sheet ----
const PS = (sheet, cell) => `${sheet}!${cell}`;
function planSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Debt payoff plan", S.title));
  sh.set(2, 0, str("An estimate based on the numbers you typed, assuming each APR stays fixed and every payment is made in full each month. Not financial advice. Your lenders' statements are the truth.", S.bold));
  sh.set(3, 0, fx(`IF(${OVERALL}="OK","Checks OK","Check the Settings sheet: some debts or rows were left out, or a plan does not reach zero.")`, S.bold));
  ["", "Snowball (smallest balance first)", "Avalanche (highest APR first)", "Avalanche minus snowball"].forEach((h, c) => h && sh.set(5, c, str(h, S.bold)));
  const both = (r, label, f, style, diff) => {
    sh.set(r, 0, str(label));
    sh.set(r, 1, fx(f("Snowball"), style));
    sh.set(r, 2, fx(f("Avalanche"), style));
    if (diff) sh.set(r, 3, fx(diff, style));
  };
  both(6, "Debts counted", () => `Debts!$J$${DT}`, S.plain);
  both(7, "Monthly budget (minimums + extra)", (s) => PS(s, "$B$4"), S.money);
  both(8, "Months to debt-free", (s) => `IF(${s}!$B$3<=0,"No debts counted",IF(${s}!$B$6=1,"Over 30 years",${s}!$B$5))`, S.plain, `IF(AND(ISNUMBER(B8),ISNUMBER(C8)),C8-B8,"")`);
  both(9, "Debt-free month (month of the last payment)", () => "", S.monthYear);
  sh.set(9, 1, fx(`IF(ISNUMBER(B8),EDATE(${START},B8-1),"")`, S.monthYear));
  sh.set(9, 2, fx(`IF(ISNUMBER(C8),EDATE(${START},C8-1),"")`, S.monthYear));
  both(10, "Total interest paid (up to 30 years)", (s) => PS(s, "$B$7"), S.money, "C10-B10");
  both(11, "Total paid", (s) => `SUM(${s}!$E$${G0 + 1}:$E$${GN})`, S.money, "C11-B11");
  sh.set(13, 0, str("Payoff order and month", S.bold));
  ["Priority", "Snowball: debt", "Payoff month", "Avalanche: debt", "Payoff month"].forEach((h, c) => sh.set(14, c, str(h, S.bold)));
  for (let k = 1; k <= DEBTS; k++) {
    const r = 14 + k, b = cB(k);
    sh.set(r, 0, num(k));
    for (const [col, s] of [[1, "Snowball"], [3, "Avalanche"]]) {
      sh.set(r, col, fx(`${s}!${b}$5`));
      sh.set(r, col + 1, fx(`IF(${s}!${b}$5="","",IF(${s}!${b}${GN}>0,"Not within 30 years",EDATE(${START},COUNTIF(${s}!${b}${G0 + 1}:${b}${GN},">0"))))`, S.monthYear));
    }
  }
  sh.set(14 + DEBTS + 2, 0, str("Snowball pays the smallest balance first for quick wins. Avalanche pays the highest APR first and usually costs less interest. The order is fixed from today's balances.", S.note));
  return sh;
}

// ---- fixture (synthetic only) ----
const dt = (y, m, d, h = 9) => Math.round(((Date.UTC(y, m - 1, d, h) / 86400000) + 25569) * 1e6) / 1e6;
const day = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / 86400000) + 25569;
export const FIXTURE_ACCOUNTS = [
  { id: "acct-sandbox-checking", name: "Sandbox Checking", type: "Checking", current: 3150 },
  { id: "acct-sandbox-savings", name: "Sandbox Savings", type: "Savings", current: 10600 },
  { id: "acct-sandbox-card-a", name: "Sandbox Card A", type: "Credit card", current: 3200 }, // amount owed, positive
  { id: "acct-sandbox-card-b", name: "Sandbox Card B", type: "Credit card", current: -1450.4 }, // negative sign: shows both signs work
  { id: "acct-sandbox-car", name: "Sandbox Car Loan", type: "Loan", current: -8200 },
  { id: "acct-sandbox-student", name: "Sandbox Student Loan", type: "Loan", current: 15400 },
  { id: "acct-sandbox-mortgage", name: "Sandbox Mortgage", type: "Mortgage", current: -182000 },
  { id: "acct-sandbox-store", name: "Sandbox Store Card (no inputs typed)", type: "Credit card", current: 600 },
].map((a) => ({ ...a, asOf: dt(2026, 11, 27) }));
export const FIXTURE_INPUTS = [
  { account: "Sandbox Card A", apr: 0.2499, min: 90 },
  { account: "Sandbox Card B", apr: 0.1999, min: 40 },
  { account: "Sandbox Car Loan", apr: 0.069, min: 260 },
  { account: "Sandbox Student Loan", apr: 0.055, min: 170 },
  { account: "Sandbox Mortgage", apr: 0.06, min: 1090 },
];
export const FIXTURE_EXTRA = 250;
export const FIXTURE_START = day(2026, 12, 1);

function accountsSheet(rows) {
  const sh = new Sheet();
  ACCOUNT_HEADERS.forEach((h, c) => sh.set(1, c, str(h, S.bold)));
  rows.forEach((a, i) => {
    const r = i + 2;
    sh.set(r, 0, str(a.name));
    sh.set(r, 1, str("Sandbox Bank"));
    sh.set(r, 2, str(a.type));
    sh.set(r, 3, num(a.current, S.money));
    sh.set(r, 5, num(a.asOf, S.datetime));
    sh.set(r, 6, str(a.id));
  });
  return sh;
}

const tableXml = (id, name, headers, ref) =>
  XML + `<table xmlns="${NS}" id="${id}" name="${name}" displayName="${name}" ref="${ref}" totalsRowShown="0"><autoFilter ref="${ref}" /><tableColumns count="${headers.length}">${headers.map((c, j) => `<tableColumn id="${j + 1}" name="${c}" />`).join("")}</tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0" /></table>`;

const series = (idx, col, color) =>
  `<c:ser><c:idx val="${idx}" /><c:order val="${idx}" /><c:tx><c:strRef><c:f>Calc!$${col}$2</c:f></c:strRef></c:tx><c:spPr><a:ln w="28575" cap="rnd"><a:solidFill><a:srgbClr val="${color}" /></a:solidFill><a:round /></a:ln></c:spPr><c:marker><c:symbol val="none" /></c:marker>` +
  `<c:cat><c:numRef><c:f>Calc!$I$3:$I$63</c:f></c:numRef></c:cat><c:val><c:numRef><c:f>Calc!$${col}$3:$${col}$63</c:f></c:numRef></c:val><c:smooth val="0" /></c:ser>`;
const CHART = XML + `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${RNS}"><c:roundedCorners val="0" /><c:chart>` +
  `<c:title><c:tx><c:rich><a:bodyPr /><a:p><a:pPr><a:defRPr sz="1400" b="1" /></a:pPr><a:r><a:rPr lang="en-US" sz="1400" b="1" /><a:t>Total debt owed, estimated</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0" /></c:title><c:autoTitleDeleted val="0" />` +
  `<c:plotArea><c:layout /><c:lineChart><c:grouping val="standard" /><c:varyColors val="0" />${series(0, "J", "1F4E9E")}${series(1, "K", "D1603D")}<c:marker val="1" /><c:axId val="333333333" /><c:axId val="444444444" /></c:lineChart>` +
  `<c:catAx><c:axId val="333333333" /><c:scaling><c:orientation val="minMax" /></c:scaling><c:delete val="0" /><c:axPos val="b" /><c:numFmt formatCode="mmm yy" sourceLinked="0" /><c:majorTickMark val="out" /><c:minorTickMark val="none" /><c:tickLblPos val="low" /><c:crossAx val="444444444" /><c:crosses val="autoZero" /><c:auto val="0" /><c:lblAlgn val="ctr" /><c:lblOffset val="100" /><c:tickLblSkip val="6" /><c:noMultiLvlLbl val="1" /></c:catAx>` +
  `<c:valAx><c:axId val="444444444" /><c:scaling><c:orientation val="minMax" /></c:scaling><c:delete val="0" /><c:axPos val="l" /><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="D9D9D9" /></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="$#,##0" sourceLinked="0" /><c:majorTickMark val="none" /><c:minorTickMark val="none" /><c:tickLblPos val="nextTo" /><c:crossAx val="333333333" /><c:crosses val="autoZero" /><c:crossBetween val="between" /></c:valAx>` +
  `</c:plotArea><c:legend><c:legendPos val="b" /><c:overlay val="0" /></c:legend><c:plotVisOnly val="1" /><c:dispBlanksAs val="gap" /></c:chart></c:chartSpace>`;
const DRAWING = XML + `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:twoCellAnchor><xdr:from><xdr:col>6</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>4</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>17</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>26</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Debt balance chart" descr="Line chart of the estimated total debt owed over time under the snowball and the avalanche order" /><xdr:cNvGraphicFramePr /></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0" /><a:ext cx="0" cy="0" /></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${RNS}" r:id="rId1" /></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData /></xdr:twoCellAnchor></xdr:wsDr>`;

function build(fixture) {
  const accounts = fixture ? FIXTURE_ACCOUNTS : [];
  const inputs = fixture ? FIXTURE_INPUTS : [];
  const inputRows = Math.max(inputs.length, 10);
  const dvInputs = `<dataValidations count="3"><dataValidation type="list" allowBlank="1" showErrorMessage="1" errorTitle="Not a debt on Accounts" error="Pick an account from the list." sqref="A5:A200"><formula1>Debts!$B$${D1}:$B$${DN}</formula1></dataValidation>` +
    `<dataValidation type="decimal" operator="between" allowBlank="1" showErrorMessage="1" errorTitle="APR" error="Type the yearly rate as a percentage, for example 19.99%." sqref="B5:B200"><formula1>0</formula1><formula2>1</formula2></dataValidation>` +
    `<dataValidation type="decimal" operator="greaterThanOrEqual" allowBlank="1" showErrorMessage="1" errorTitle="Minimum payment" error="Type a monthly amount of 0 or more." sqref="C5:C200"><formula1>0</formula1></dataValidation></dataValidations>`;
  const dvSettings = `<dataValidations count="1"><dataValidation type="decimal" operator="greaterThanOrEqual" allowBlank="0" showErrorMessage="1" errorTitle="Extra payment" error="Type an amount of 0 or more." sqref="C2"><formula1>0</formula1></dataValidation></dataValidations>`;
  const grid = (kind) => strategySheet(kind).xml({ cols: [[1, 1, 28], [2, 7, 14], [8, 7 + 3 * DEBTS, 13]], freeze: { x: 2, y: 9 } });
  const sheets = [
    ["Start", startSheet(fixture).xml({ cols: [[1, 1, 150]] })],
    ["Plan", planSheet().xml({ cols: [[1, 1, 40], [2, 5, 26]], extra: `<drawing r:id="rId1" />` })],
    ["Debt inputs", inputsSheet(inputs).xml({ cols: [[1, 1, 40], [2, 3, 18]], tableRid: "rId1", extra: dvInputs })],
    ["Settings", settingsSheet(fixture).xml({ cols: [[1, 1, 70], [2, 2, 12], [3, 3, 30]], extra: dvSettings })],
    ["Debts", debtsSheet().xml({ cols: [[1, 1, 5], [2, 2, 36], [3, 3, 14], [4, 6, 16], [7, 7, 30], [8, 15, 14]], freeze: { x: 0, y: 4 } })],
    ["Snowball", grid("Snowball")],
    ["Avalanche", grid("Avalanche")],
    ["Calc", calcSheet().xml({ cols: [[1, 5, 16], [7, 11, 14], [13, 13, 24]] })],
    ["Accounts", accountsSheet(accounts).xml({ cols: [[1, 1, 36], [2, 2, 16], [3, 3, 14], [4, 5, 14], [6, 6, 18], [7, 7, 24]], tableRid: "rId1", freeze: { x: 0, y: 1 } })],
  ];
  // percent style for the Debts APR column: patch cell style id after the fact
  sheets[4][1] = sheets[4][1].replace(/(<c r="E\d+") s="10"/g, '$1 s="18"');
  const entries = [];
  const add = (n, c) => entries.push([n, Buffer.isBuffer(c) ? c : utf8(c)]);
  const ct = (p, t) => `<Override PartName="${p}" ContentType="application/vnd.openxmlformats-officedocument.${t}+xml" />`;
  add("[Content_Types].xml", XML + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" /><Default Extension="xml" ContentType="application/xml" />${ct("/xl/workbook.xml", "spreadsheetml.sheet.main")}${ct("/xl/styles.xml", "spreadsheetml.styles")}${sheets.map((_, i) => ct(`/xl/worksheets/sheet${i + 1}.xml`, "spreadsheetml.worksheet")).join("")}${[1, 2].map((i) => ct(`/xl/tables/table${i}.xml`, "spreadsheetml.table")).join("")}${ct("/xl/drawings/drawing1.xml", "drawing")}${ct("/xl/charts/chart1.xml", "drawingml.chart")}</Types>`);
  add("_rels/.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml" /></Relationships>`);
  add("xl/workbook.xml", XML + `<workbook xmlns="${NS}" xmlns:r="${RNS}"><sheets>${sheets.map(([n], i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}" />`).join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1" /></workbook>`);
  add("xl/_rels/workbook.xml.rels", XML + `<Relationships xmlns="${PKG_REL}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml" />`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml" /></Relationships>`);
  add("xl/styles.xml", XML + STYLES.replace('<cellXfs count="18">', '<cellXfs count="19">').replace("</cellXfs>", '<xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" /></cellXfs>'));
  sheets.forEach(([, x], i) => add(`xl/worksheets/sheet${i + 1}.xml`, x));
  const rel = (n, type, target) => add(`xl/worksheets/_rels/sheet${n}.xml.rels`, XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/${type}" Target="${target}" /></Relationships>`);
  rel(2, "drawing", "../drawings/drawing1.xml");
  rel(3, "table", "../tables/table1.xml");
  rel(9, "table", "../tables/table2.xml");
  add("xl/drawings/drawing1.xml", DRAWING);
  add("xl/drawings/_rels/drawing1.xml.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/chart" Target="../charts/chart1.xml" /></Relationships>`);
  add("xl/charts/chart1.xml", CHART);
  add("xl/tables/table1.xml", tableXml(1, DI, INPUT_HEADERS, `A4:C${4 + inputRows}`));
  add("xl/tables/table2.xml", tableXml(2, AC, ACCOUNT_HEADERS, `A1:G${Math.max(accounts.length, 1) + 1}`));
  return zip(entries);
}

export const buildDebtTemplate = () => build(false);
export const buildDebtFixture = () => build(true);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = (n) => fileURLToPath(new URL(`../public/downloads/${n}`, import.meta.url));
  writeFileSync(out("cellar-debt-payoff-template.xlsx"), buildDebtTemplate());
  writeFileSync(out("cellar-debt-payoff-sandbox-fixture.xlsx"), buildDebtFixture());
  process.stdout.write("wrote cellar-debt-payoff-template.xlsx and cellar-debt-payoff-sandbox-fixture.xlsx\n");
}
