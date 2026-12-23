// Builds the monthly budget template (PRI-1876, spec PRI-1723 §3) and its sandbox-fixture workbook.
// Deterministic (fixed timestamps, stored ZIP), no dependency. Usage: node excel-templates/build-budget.mjs
// Output: public/downloads/cellar-budget-template.xlsx and cellar-budget-sandbox-fixture.xlsx.
// Pure formulas over the Cellar_Transactions table. No macro, no query, no connection, no token, no data (fixture: synthetic only).
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { zip } from "../power-query/build-template.mjs";

export const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
export const RNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const REL = RNS;
export const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
export const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const utf8 = (s) => Buffer.from(s, "utf8");

export const YEAR = 2026;
export const INCOME_SLOTS = 8;
export const SPEND_SLOTS = 30;
export const TRANSACTION_HEADERS = ["Date", "Description", "Amount", "Category Mapping", "Account", "Institution", "Transaction ID", "Account ID"];
const INCOME_DEFAULT = ["Paycheck", "Interest", "Other income"];
const SPEND_DEFAULT = ["Rent", "Utilities", "Groceries", "Restaurants", "Transport", "Health", "Subscriptions", "Shopping", "Travel", "Entertainment"];

// Style ids (cellXfs order in styles.xml).
export const S = { plain: 0, bold: 1, money: 2, inputMoney: 3, date: 4, month: 5, boldMoney: 6, wrap: 7, title: 8, inputText: 9, note: 10, diff: 11, boldDiff: 12, year: 13 };

export const colLetter = (i) => {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
export const str = (v, s = S.plain) => ({ t: "s", v, s });
export const num = (v, s = S.plain) => ({ t: "n", v, s });
export const fx = (f, s = S.plain) => ({ t: "f", f, s });

/** rows: Map<rowNumber, Map<colIndex, cell>> */
export class Sheet {
  rows = new Map();
  set(r, c, cell) {
    if (!this.rows.has(r)) this.rows.set(r, new Map());
    this.rows.get(r).set(c, cell);
  }
  xml({ cols = [], tableRid = null, freeze = null, extra = "" } = {}) {
    const body = [...this.rows.keys()].sort((a, b) => a - b).map((r) => {
      const cells = [...this.rows.get(r).keys()].sort((a, b) => a - b).map((c) => {
        const cell = this.rows.get(r).get(c);
        const ref = `${colLetter(c)}${r}`;
        if (cell.t === "e") return `<c r="${ref}" s="${cell.s}" />`;
        if (cell.t === "s") return `<c r="${ref}" s="${cell.s}" t="inlineStr"><is><t xml:space="preserve">${esc(cell.v)}</t></is></c>`;
        if (cell.t === "n") return `<c r="${ref}" s="${cell.s}"><v>${cell.v}</v></c>`;
        return `<c r="${ref}" s="${cell.s}"><f>${esc(cell.f)}</f></c>`;
      });
      return `<row r="${r}">${cells.join("")}</row>`;
    });
    const pane = freeze ? `<sheetViews><sheetView workbookViewId="0"><pane xSplit="${freeze.x}" ySplit="${freeze.y}" topLeftCell="${colLetter(freeze.x)}${freeze.y + 1}" activePane="bottomRight" state="frozen" /></sheetView></sheetViews>` : "";
    const colXml = cols.length ? `<cols>${cols.map(([min, max, w]) => `<col min="${min}" max="${max}" width="${w}" customWidth="1" />`).join("")}</cols>` : "";
    return XML + `<worksheet xmlns="${NS}" xmlns:r="${RNS}">${pane}${colXml}<sheetData>${body.join("")}</sheetData>${extra}${tableRid ? `<tableParts count="1"><tablePart r:id="${tableRid}" /></tableParts>` : ""}</worksheet>`;
  }
}

const TX = "Cellar_Transactions";
const AMOUNT = `${TX}[Amount]`, CAT = `${TX}[Category Mapping]`, DATE = `${TX}[Date]`;
const sumMonth = (col, catCrit) => `SUMIFS(${AMOUNT},${CAT},${catCrit},${DATE},">="&${col}$3,${DATE},"<"&EDATE(${col}$3,1))`;
const sumAllMonth = (col) => `SUMIFS(${AMOUNT},${DATE},">="&${col}$3,${DATE},"<"&EDATE(${col}$3,1))`;
const MONTH_COLS = Array.from({ length: 12 }, (_, i) => i + 1); // B..M
const TOTAL_COL = 13; // N

// ---- row plan on the Budget sheet ----
const R = {};
R.sumHead = 5; // 5 header title, 6.. rows
R.sum = { income: 6, spend: 7, blank: 8, unlisted: 9, net: 10, transfer: 11, check: 12 };
let row = 14;
for (const key of ["budget", "actual", "diff"]) {
  R[key] = { title: row, incomeFirst: row + 1, incomeTotal: row + 1 + INCOME_SLOTS, spendFirst: row + 2 + INCOME_SLOTS, spendTotal: row + 2 + INCOME_SLOTS + SPEND_SLOTS };
  row = R[key].spendTotal + 3;
}

function budgetSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Monthly budget", S.title));
  sh.set(2, 0, str("Year (type it)", S.bold));
  sh.set(2, 1, num(YEAR, S.year));
  sh.set(2, 2, str("Budget: you type it, under Budget. Actual: from your Transactions sheet. Spending is shown as a positive number; Difference is positive when you are ahead (income above budget, spending below it).", S.note));
  sh.set(3, 0, str("Month", S.bold));
  for (const m of MONTH_COLS) sh.set(3, m, fx(`DATE($B$2,${m},1)`, S.month));
  sh.set(3, TOTAL_COL, str("Year", S.bold));

  // Summary
  sh.set(R.sumHead, 0, str("Summary (actual)", S.bold));
  const A = R.actual;
  const labels = {
    income: "Income",
    spend: "Spending",
    blank: "Uncategorised (no category)",
    unlisted: "Not in your category list",
    net: "Net, excluding transfers",
    transfer: "Transfers (excluded from the net, shown so it reconciles)",
    check: "Check: net + transfers = every transaction in the month",
  };
  for (const [k, r] of Object.entries(R.sum)) sh.set(r, 0, str(labels[k], k === "net" ? S.bold : S.plain));
  for (const m of MONTH_COLS) {
    const c = colLetter(m);
    sh.set(R.sum.income, m, fx(`${c}${A.incomeTotal}`, S.money));
    sh.set(R.sum.spend, m, fx(`${c}${A.spendTotal}`, S.money));
    sh.set(R.sum.blank, m, fx(sumMonth(c, '""'), S.money));
    // Whatever is left after the listed categories, blank and transfer: a category the list does not name. Negative or odd values here point at a duplicate or misspelt name.
    sh.set(R.sum.unlisted, m, fx(`${sumAllMonth(c)}-(${c}${R.sum.income}-${c}${R.sum.spend})-${c}${R.sum.blank}-${c}${R.sum.transfer}`, S.money));
    sh.set(R.sum.net, m, fx(`${c}${R.sum.income}-${c}${R.sum.spend}+${c}${R.sum.blank}+${c}${R.sum.unlisted}`, S.boldMoney));
    sh.set(R.sum.transfer, m, fx(sumMonth(c, "Categories!$E$2"), S.money));
    sh.set(R.sum.check, m, fx(`IF(ROUND(${c}${R.sum.net}+${c}${R.sum.transfer}-${sumAllMonth(c)},2)=0,"OK","CHECK")`, S.plain));
  }
  for (const r of [R.sum.income, R.sum.spend, R.sum.blank, R.sum.unlisted, R.sum.net, R.sum.transfer]) sh.set(r, TOTAL_COL, fx(`SUM(B${r}:M${r})`, r === R.sum.net ? S.boldMoney : S.money));
  sh.set(R.sum.check, TOTAL_COL, fx(`IF(COUNTIF(B${R.sum.check}:M${R.sum.check},"OK")=12,"OK","CHECK")`, S.bold));

  const block = (key, title) => {
    const b = R[key];
    sh.set(b.title, 0, str(title, S.bold));
    for (const m of MONTH_COLS) sh.set(b.title, m, fx(`${colLetter(m)}$3`, S.month));
    sh.set(b.title, TOTAL_COL, str("Year", S.bold));
    const lists = [
      { first: b.incomeFirst, slots: INCOME_SLOTS, total: b.incomeTotal, src: (i) => `Categories!$A${2 + i}`, label: "Income", income: true },
      { first: b.spendFirst, slots: SPEND_SLOTS, total: b.spendTotal, src: (i) => `Categories!$C${2 + i}`, label: "Spending", income: false },
    ];
    for (const L of lists) {
      for (let i = 0; i < L.slots; i++) {
        const r = L.first + i;
        // The name always comes from the Categories sheet, so all three blocks stay row-aligned.
        sh.set(r, 0, key === "budget" ? fx(`IF(${L.src(i)}="","",${L.src(i)})`) : fx(`$A${R.budget.incomeFirst + (r - b.incomeFirst)}`));
        for (const m of MONTH_COLS) {
          const c = colLetter(m);
          const bud = `${c}${R.budget.incomeFirst + (r - b.incomeFirst)}`;
          const act = `${c}${R.actual.incomeFirst + (r - b.incomeFirst)}`;
          if (key === "budget") sh.set(r, m, { t: "e", s: S.inputMoney });
          else if (key === "actual") sh.set(r, m, fx(`IF($A${r}="","",${L.income ? "" : "-"}${sumMonth(c, `$A${r}`)})`, S.money));
          else sh.set(r, m, fx(`IF($A${r}="","",${L.income ? `${act}-N(${bud})` : `N(${bud})-${act}`})`, S.diff));
        }
        sh.set(r, TOTAL_COL, fx(`IF($A${r}="","",SUM(B${r}:M${r}))`, key === "diff" ? S.diff : S.money));
      }
      sh.set(L.total, 0, str(`${L.label} total`, S.bold));
      for (const m of [...MONTH_COLS, TOTAL_COL]) {
        const c = colLetter(m);
        sh.set(L.total, m, fx(`SUM(${c}${L.first}:${c}${L.first + L.slots - 1})`, key === "diff" ? S.boldDiff : S.boldMoney));
      }
    }
  };
  block("budget", "Budget (type your monthly amounts in the yellow cells)");
  block("actual", "Actual (from Transactions)");
  block("diff", "Difference (positive = ahead of budget)");
  return sh;
}

function categoriesSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Income categories", S.bold));
  sh.set(1, 2, str("Spending categories", S.bold));
  sh.set(1, 4, str("Transfer category (excluded)", S.bold));
  sh.set(1, 6, str("Check", S.bold));
  for (let i = 0; i < INCOME_SLOTS; i++) sh.set(2 + i, 0, INCOME_DEFAULT[i] ? str(INCOME_DEFAULT[i], S.inputText) : { t: "e", s: S.inputText });
  for (let i = 0; i < SPEND_SLOTS; i++) sh.set(2 + i, 2, SPEND_DEFAULT[i] ? str(SPEND_DEFAULT[i], S.inputText) : { t: "e", s: S.inputText });
  sh.set(2, 4, str("Transfer", S.inputText));
  sh.set(3, 4, str("Card payments and moves between your own accounts. Rows mapped to this name are left out of income and spending.", S.wrap));
  const a = `$A$2:$A$${1 + INCOME_SLOTS}`, c = `$C$2:$C$${1 + SPEND_SLOTS}`;
  const dup = (rng) => `SUMPRODUCT((${rng}<>"")*((COUNTIF($A$2:$A$${1 + INCOME_SLOTS},${rng})+COUNTIF($C$2:$C$${1 + SPEND_SLOTS},${rng})+COUNTIF($E$2,${rng}))>1))`;
  sh.set(2, 6, fx(`IF(${dup(a)}+${dup(c)}+IF(AND($E$2<>"",OR(COUNTIF(${a},$E$2)>0,COUNTIF(${c},$E$2)>0)),1,0)>0,"A name appears twice. Fix it, or the totals will not add up.","OK")`));
  sh.set(4, 6, str("Type each name exactly as it appears in your Transactions sheet's Category Mapping column (case does not matter).", S.wrap));
  return sh;
}

function startSheet(fixture) {
  const sh = new Sheet();
  const lines = [
    [fixture ? "Cellar monthly budget: SANDBOX FIXTURE" : "Cellar monthly budget", S.title],
    [fixture ? "Every row on the Transactions sheet is synthetic test data made up for this demonstration. It is not anyone's real money." : "This workbook holds no data, no token and no credential. It reads only the Transactions sheet in this workbook.", S.bold],
    ["", S.plain],
    ["What to do", S.bold],
    ["1. Fill the Transactions sheet with the Cellar add-in (Home > Cellar > Refresh). It uses the Cellar_Transactions table already on that sheet.", S.plain],
    ["2. On Categories, type your own category names, exactly as Cellar's Category Mapping column writes them. Set the transfer category name too.", S.plain],
    ["3. On Budget, set the year (B2) and type your monthly amounts in the yellow cells. Everything else is a formula.", S.plain],
    ["", S.plain],
    ["What it assumes", S.bold],
    ["Amount: money out is negative, money in is positive, for every account type. Spending is shown as a positive number.", S.plain],
    ["Transactions with no category land in 'Uncategorised'. Names not on your list land in 'Not in your category list'. Neither is hidden.", S.plain],
    ["The Transfer category is excluded from income and spending and shown separately, so card payments are not counted twice.", S.plain],
    ["Needs Excel 2019 or later (EDATE, SUMIFS and tables only; no dynamic arrays used).", S.plain],
    ["Budget amounts live only in this file. Sharing the file shares them and your transactions; Cellar's encryption does not cover it.", S.plain],
  ];
  lines.forEach(([t, s], i) => t && sh.set(i + 1, 0, str(t, s)));
  return sh;
}

// ---- synthetic fixture rows: [date, description, amount, category, account] ----
export const serial = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / 86400000) + 25569;
export const FIXTURE_ROWS = [
  [[1, 2], "SANDBOX PAYROLL", 3200, "Paycheck", "Sandbox Checking"],
  [[1, 15], "SANDBOX PAYROLL", 3200, "Paycheck", "Sandbox Checking"],
  [[1, 3], "SANDBOX LANDLORD", -1500, "Rent", "Sandbox Checking"],
  [[1, 9], "SANDBOX GROCER", -86.4, "Groceries", "Sandbox Card"],
  [[1, 20], "SANDBOX GROCER", -112.15, "Groceries", "Sandbox Card"],
  [[1, 12], "SANDBOX POWER CO", -74.3, "Utilities", "Sandbox Checking"],
  [[1, 25], "SANDBOX CARD PAYMENT", -400, "Transfer", "Sandbox Checking"],
  [[1, 25], "SANDBOX CARD PAYMENT", 400, "Transfer", "Sandbox Card"],
  [[1, 28], "SANDBOX MYSTERY SHOP", -23.99, "", "Sandbox Card"],
  [[2, 1], "SANDBOX PAYROLL", 3200, "Paycheck", "Sandbox Checking"],
  [[2, 3], "SANDBOX LANDLORD", -1500, "Rent", "Sandbox Checking"],
  [[2, 7], "SANDBOX GROCER", -95.2, "Groceries", "Sandbox Card"],
  [[2, 14], "SANDBOX BISTRO", -48.75, "Restaurants", "Sandbox Card"],
  [[2, 18], "SANDBOX GIFT SHOP", -60, "Gifts", "Sandbox Card"],
  [[2, 20], "SANDBOX SAVINGS INTEREST", 4.12, "Interest", "Sandbox Savings"],
  [[2, 26], "SANDBOX CARD PAYMENT", -350, "Transfer", "Sandbox Checking"],
  [[2, 26], "SANDBOX CARD PAYMENT", 350, "Transfer", "Sandbox Card"],
  [[3, 2], "SANDBOX PAYROLL", 3200, "Paycheck", "Sandbox Checking"],
  [[3, 3], "SANDBOX LANDLORD", -1500, "Rent", "Sandbox Checking"],
  [[3, 11], "SANDBOX GROCER", -130.02, "Groceries", "Sandbox Card"],
  [[3, 31], "SANDBOX STREAMING", -15.49, "Subscriptions", "Sandbox Card"],
  [[4, 1], "SANDBOX STREAMING", -15.49, "Subscriptions", "Sandbox Card"],
  [[4, 2], "SANDBOX PAYROLL", 3200, "Paycheck", "Sandbox Checking"],
  [[4, 3], "SANDBOX LANDLORD", -1500, "Rent", "Sandbox Checking"],
  [[4, 21], "SANDBOX BISTRO", -52.1, "restaurants", "Sandbox Card"],
  [[5, 4], "SANDBOX LANDLORD", -1500, "Rent", "Sandbox Checking"],
  [[12, 31], "SANDBOX BONUS", 500, "Other income", "Sandbox Checking"],
  [[1, 5], "SANDBOX PRIOR YEAR ITEM", -999, "Rent", "Sandbox Checking", 2025],
].map(([[m, d], desc, amount, cat, account, y = YEAR], i) => ({ date: serial(y, m, d), desc, amount, cat, account, id: `fixture-tx-${String(i + 1).padStart(3, "0")}` }));

function transactionsSheet(rows) {
  const sh = new Sheet();
  TRANSACTION_HEADERS.forEach((h, c) => sh.set(1, c, str(h, S.bold)));
  rows.forEach((t, i) => {
    const r = i + 2;
    sh.set(r, 0, num(t.date, S.date));
    sh.set(r, 1, str(t.desc));
    sh.set(r, 2, num(t.amount, S.money));
    if (t.cat) sh.set(r, 3, str(t.cat));
    sh.set(r, 4, str(t.account));
    sh.set(r, 5, str("Sandbox Bank"));
    sh.set(r, 6, str(t.id));
    sh.set(r, 7, str(`acct-${t.account.toLowerCase().replace(/\W+/g, "-")}`));
  });
  return sh;
}

export const STYLES = `<styleSheet xmlns="${NS}"><numFmts count="4"><numFmt numFmtId="164" formatCode="$#,##0.00;-$#,##0.00" /><numFmt numFmtId="165" formatCode="yyyy-mm-dd" /><numFmt numFmtId="166" formatCode="mmm" /><numFmt numFmtId="167" formatCode="$#,##0.00;[Red]-$#,##0.00" /></numFmts>` +
  `<fonts count="5"><font><sz val="11" /><name val="Calibri" /></font><font><b /><sz val="11" /><name val="Calibri" /></font><font><sz val="11" /><color rgb="FF1F4E9E" /><name val="Calibri" /></font><font><b /><sz val="16" /><name val="Calibri" /></font><font><i /><sz val="10" /><color rgb="FF595959" /><name val="Calibri" /></font></fonts>` +
  `<fills count="3"><fill><patternFill patternType="none" /></fill><fill><patternFill patternType="gray125" /></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF8D6" /><bgColor indexed="64" /></patternFill></fill></fills>` +
  `<borders count="1"><border><left /><right /><top /><bottom /><diagonal /></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" /></cellStyleXfs>` +
  `<cellXfs count="14"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" /><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" /><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" />` +
  `<xf numFmtId="164" fontId="2" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" /><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" /><xf numFmtId="166" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" />` +
  `<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" /><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top" /></xf><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" />` +
  `<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" /><xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" /><xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" /><xf numFmtId="167" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" /><xf numFmtId="1" fontId="2" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" /></cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0" /></cellStyles></styleSheet>`;

function build(fixture) {
  const rows = fixture ? FIXTURE_ROWS : [];
  const bs = budgetSheet();
  const sheets = [
    ["Start", startSheet(fixture).xml({ cols: [[1, 1, 130]] })],
    ["Budget", bs.xml({ cols: [[1, 1, 46], [2, 13, 11], [14, 14, 13]], freeze: { x: 1, y: 3 } })],
    ["Categories", categoriesSheet().xml({ cols: [[1, 1, 24], [2, 2, 3], [3, 3, 24], [4, 4, 3], [5, 5, 30], [6, 6, 3], [7, 7, 60]] })],
    ["Transactions", transactionsSheet(rows).xml({ cols: [[1, 1, 12], [2, 2, 34], [3, 3, 12], [4, 4, 20], [5, 5, 20], [6, 6, 16], [7, 7, 18], [8, 8, 22]], tableRid: "rId1", freeze: { x: 0, y: 1 } })],
  ];
  const entries = [];
  const add = (n, c) => entries.push([n, Buffer.isBuffer(c) ? c : utf8(c)]);
  add("[Content_Types].xml", XML + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" /><Default Extension="xml" ContentType="application/xml" /><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" /><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml" />${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" />`).join("")}<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml" /></Types>`);
  add("_rels/.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml" /></Relationships>`);
  add("xl/workbook.xml", XML + `<workbook xmlns="${NS}" xmlns:r="${RNS}"><sheets>${sheets.map(([n], i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}" />`).join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1" /></workbook>`);
  add("xl/_rels/workbook.xml.rels", XML + `<Relationships xmlns="${PKG_REL}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml" />`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml" /></Relationships>`);
  add("xl/styles.xml", XML + STYLES);
  sheets.forEach(([, x], i) => add(`xl/worksheets/sheet${i + 1}.xml`, x));
  add("xl/worksheets/_rels/sheet4.xml.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/table" Target="../tables/table1.xml" /></Relationships>`);
  const ref = `A1:H${Math.max(rows.length, 1) + 1}`;
  add("xl/tables/table1.xml", XML + `<table xmlns="${NS}" id="1" name="${TX}" displayName="${TX}" ref="${ref}" totalsRowShown="0"><autoFilter ref="${ref}" /><tableColumns count="8">${TRANSACTION_HEADERS.map((c, j) => `<tableColumn id="${j + 1}" name="${c}" />`).join("")}</tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0" /></table>`);
  return zip(entries);
}

export const buildBudgetTemplate = () => build(false);
export const buildBudgetFixture = () => build(true);
export const LAYOUT = R;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = (n) => fileURLToPath(new URL(`../public/downloads/${n}`, import.meta.url));
  writeFileSync(out("cellar-budget-template.xlsx"), buildBudgetTemplate());
  writeFileSync(out("cellar-budget-sandbox-fixture.xlsx"), buildBudgetFixture());
  process.stdout.write("wrote cellar-budget-template.xlsx and cellar-budget-sandbox-fixture.xlsx\n");
}
