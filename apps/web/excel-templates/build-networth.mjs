// Builds the net worth over time template (PRI-1877, spec PRI-1723 §1) and its sandbox-fixture workbook.
// Deterministic (fixed timestamps, stored ZIP), no dependency. Usage: node excel-templates/build-networth.mjs
// Output: public/downloads/cellar-networth-template.xlsx and cellar-networth-sandbox-fixture.xlsx.
// Pure formulas over Cellar_BalanceHistory and Cellar_Accounts. No macro, no query, no connection, no token, no data (fixture: synthetic only).
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { zip } from "../power-query/build-template.mjs";
import { NS, RNS, REL, PKG_REL, XML, utf8, S as S0, Sheet, str, num, fx, colLetter, STYLES as STYLES0 } from "./build-budget.mjs";

export const MONTHS = 36; // rows on the Net worth sheet, ending at the last month shown
export const SLOTS = 60; // Pane accounts the template tracks
export const FIRST_ROW = 8;
export const LAST_ROW = FIRST_ROW + MONTHS - 1;
export const LIABILITY_SLOTS = 8;
export const LIABILITY_DEFAULT = ["Credit card", "Loan", "Mortgage"];
export const ACCOUNT_HEADERS = ["Account", "Institution", "Type", "Current balance", "Available", "Last synced", "Account ID"];
export const BALANCE_HEADERS = ["Date", "Account", "Institution", "Balance", "Available", "Balance ID", "Account ID"];
export const MANUAL_HEADERS = ["Name", "Kind", "Value", "Since", "Until"];

const S = { ...S0, monthYear: 14, datetime: 15, inputDate: 16 };
const STYLES = STYLES0
  .replace('<numFmts count="4">', '<numFmts count="6">')
  .replace("</numFmts>", '<numFmt numFmtId="168" formatCode="mmm yyyy" /><numFmt numFmtId="169" formatCode="yyyy-mm-dd hh:mm" /></numFmts>')
  .replace('<cellXfs count="14">', '<cellXfs count="17">')
  .replace("</cellXfs>", '<xf numFmtId="168" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" /><xf numFmtId="169" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" /><xf numFmtId="165" fontId="2" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" /></cellXfs>')
  .replace("</styleSheet>", '<dxfs count="1"><dxf><font><color rgb="FFFFFFFF" /></font></dxf></dxfs></styleSheet>');

const BH = "Cellar_BalanceHistory", AC = "Cellar_Accounts", MA = "Manual_Accounts";
const BH_DATE = `${BH}[Date]`, BH_BAL = `${BH}[Balance]`, BH_ID = `${BH}[Account ID]`;
const LAST = "Settings!$C$2", FIRST = "Settings!$C$6";
const slotCols = Array.from({ length: SLOTS }, (_, i) => colLetter(i + 1)); // B..BI
const SLOT_END = slotCols[SLOTS - 1];

function startSheet(fixture) {
  const sh = new Sheet();
  const lines = [
    [fixture ? "Cellar net worth over time: SANDBOX FIXTURE" : "Cellar net worth over time", S.title],
    [fixture ? "Every balance on the Accounts and Balance History sheets, and every row on Manual accounts, is synthetic test data made up for this demonstration. It is not anyone's real money. The Settings sheet shows one CHECK on purpose: a Balance History row for an account that is not on Accounts, left out of the totals." : "This workbook holds no data, no token and no credential. It reads only the Accounts and Balance History sheets in this workbook, plus the Manual accounts you type.", S.bold],
    ["", S.plain],
    ["What to do", S.bold],
    ["1. Fill Accounts and Balance History with the Cellar add-in (Home > Cellar > Refresh). It uses the Cellar_Accounts and Cellar_BalanceHistory tables already on those sheets.", S.plain],
    ["2. On Settings, check which account types count as liabilities (Credit card, Loan and Mortgage by default).", S.plain],
    ["3. Optional: on Manual accounts, type anything Cellar cannot see (home, car, an unconnected bank, a personal loan).", S.plain],
    ["4. Read the Net worth sheet. Month-end rows, a line chart, and a check line.", S.plain],
    ["", S.plain],
    ["What it assumes", S.bold],
    ["History starts at your first sync. Before that, Cellar has no balances, so the line starts there, not when you opened the account.", S.plain],
    ["Each month-end uses an account's last balance on or before that day. A month with no sync repeats the previous balance (it is not zero).", S.plain],
    ["An account that stops syncing keeps its last balance in every later month (carry forward). Remove it from Accounts, or end it with a manual 'Until' date, if it is closed.", S.plain],
    ["Liabilities are counted as a positive amount owed whether the bank reports them as positive or negative (absolute value).", S.plain],
    ["Balance History is a sync log, so a month-end figure is the last sync, not a true end-of-day balance.", S.plain],
    ["Needs Excel 2019 or later (MAXIFS, SUMIFS, COUNTIFS, EOMONTH, SUMPRODUCT and tables only; no dynamic arrays used).", S.plain],
    ["Sharing the file shares your balances and manual accounts; Cellar's encryption does not cover it.", S.plain],
  ];
  lines.forEach(([t, s], i) => t && sh.set(i + 1, 0, str(t, s)));
  return sh;
}

function settingsSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Liability account types", S.bold));
  for (let i = 0; i < LIABILITY_SLOTS; i++) sh.set(2 + i, 0, LIABILITY_DEFAULT[i] ? str(LIABILITY_DEFAULT[i], S.inputText) : { t: "e", s: S.inputText });
  sh.set(10, 0, str("Type each exactly as the Type column on Accounts shows it (case does not matter). Any other type counts as an asset.", S.note));
  sh.set(1, 2, str("Last month shown", S.bold));
  sh.set(2, 2, fx(`IF(COUNT(${BH_DATE})=0,EOMONTH(TODAY(),0),EOMONTH(MAX(${BH_DATE}),0))`, S.inputDate));
  sh.set(3, 2, str("Defaults to the month of your latest sync. Type a month-end date to look further back.", S.note));
  sh.set(5, 2, str("First month with data (computed)", S.bold));
  sh.set(6, 2, fx(`IF(COUNT(${BH_DATE})=0,EOMONTH($C$2,1),EOMONTH(MIN(${BH_DATE}),0))`, S.date));
  sh.set(12, 0, str("Checks", S.bold));
  sh.set(13, 0, str("Balance History rows whose account is not on Accounts (left out of the totals)"));
  sh.set(13, 1, fx(`SUMPRODUCT((${BH_ID}<>"")*(COUNTIF(${AC}[Account ID],${BH_ID}&"")=0))`));
  sh.set(14, 0, str(`Accounts beyond the ${SLOTS} this template tracks (left out)`));
  sh.set(14, 1, fx(`MAX(0,COUNTA(${AC}[Account ID])-${SLOTS})`));
  sh.set(15, 0, str("Accounts with no balance history yet (counted as nothing)"));
  sh.set(15, 1, fx(`SUMPRODUCT((${AC}[Account ID]<>"")*(COUNTIF(${BH_ID},${AC}[Account ID]&"")=0))`));
  sh.set(16, 0, str("Manual rows whose Kind is not Asset or Liability (left out)"));
  sh.set(16, 1, fx(`SUMPRODUCT((${MA}[Value]<>"")*(${MA}[Kind]<>"Asset")*(${MA}[Kind]<>"Liability"))`));
  sh.set(17, 0, str("Overall"));
  sh.set(17, 1, fx(`IF(B13+B14+B16=0,"OK","CHECK")`, S.bold));
  return sh;
}

function manualSheet(rows) {
  const sh = new Sheet();
  sh.set(1, 0, str("Manual accounts: things Cellar cannot see", S.title));
  sh.set(2, 0, str("Kind is Asset or Liability. Value counts from Since (blank = from the start) up to, not including, Until (blank = still counted). To revalue, end the old row with Until and add a new row with Since. This is your own data in this file; Cellar does not collect it.", S.note));
  MANUAL_HEADERS.forEach((h, c) => sh.set(4, c, str(h, S.bold)));
  rows.forEach((m, i) => {
    sh.set(5 + i, 0, str(m.name));
    sh.set(5 + i, 1, str(m.kind));
    sh.set(5 + i, 2, num(m.value, S.money));
    if (m.since) sh.set(5 + i, 3, num(m.since, S.date));
    if (m.until) sh.set(5 + i, 4, num(m.until, S.date));
  });
  return sh;
}

function calcSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Helper sheet: the last balance on or before each month-end, per account. Nothing to type here.", S.note));
  const labels = ["Slot", "Account ID", "Account", "Type", "Class"];
  labels.forEach((l, i) => sh.set(2 + i, 0, str(l, S.bold)));
  sh.set(7, 0, str("Month-end", S.bold));
  slotCols.forEach((L, i) => {
    const n = i + 1;
    const pick = (col) => `IFERROR(IF(INDEX(${AC}[${col}],${n})="","",INDEX(${AC}[${col}],${n})),"")`;
    sh.set(2, i + 1, num(n));
    sh.set(3, i + 1, fx(pick("Account ID")));
    sh.set(4, i + 1, fx(pick("Account")));
    sh.set(5, i + 1, fx(pick("Type")));
    sh.set(6, i + 1, fx(`IF(${L}$3="","",IF(COUNTIF(Settings!$A$2:$A$${1 + LIABILITY_SLOTS},${L}$5)>0,"Liability","Asset"))`));
  });
  for (let r = FIRST_ROW; r <= LAST_ROW; r++) {
    sh.set(r, 0, fx(`EOMONTH(${LAST},${r - LAST_ROW})`, S.monthYear));
    slotCols.forEach((L, i) => {
      const latest = `MAXIFS(${BH_DATE},${BH_ID},${L}$3,${BH_DATE},"<"&($A${r}+1))`;
      const at = `${BH_ID},${L}$3,${BH_DATE},${latest}`;
      // Sum over count: the mean if two rows ever share one timestamp. Zero matches (no sync yet) divides by zero and IFERROR leaves the cell blank.
      const bal = `SUMIFS(${BH_BAL},${at})/COUNTIFS(${at})`;
      sh.set(r, i + 1, fx(`IF(${L}$3="","",IFERROR(IF(${L}$6="Liability",ABS(${bal}),${bal}),""))`, S.money));
    });
  }
  return sh;
}

const manualSum = (kind, r) => `SUMPRODUCT((${MA}[Kind]="${kind}")*(${MA}[Since]<=$A${r})*(((${MA}[Until]="")+(${MA}[Until]>$A${r}))>0)*${MA}[Value])`;

function netWorthSheet() {
  const sh = new Sheet();
  sh.set(1, 0, str("Net worth over time", S.title));
  sh.set(2, 0, str("Month-end. Assets and liabilities from Cellar's last balance on or before each month-end, plus your Manual accounts. Liabilities are shown as a positive amount owed. History starts at your first sync.", S.note));
  sh.set(3, 0, fx(`IF(Settings!B17="OK","Checks OK","Check the Settings sheet: some rows or accounts were left out.")`, S.bold));
  sh.set(4, 0, str("Latest net worth", S.bold));
  sh.set(4, 1, fx(`IFERROR(H${LAST_ROW},"No data yet")`, S.boldMoney));
  ["Month", "Cellar assets", "Manual assets", "Cellar liabilities", "Manual liabilities", "Total assets", "Total liabilities", "Net worth"].forEach((h, c) => sh.set(7, c, str(h, S.bold)));
  for (let r = FIRST_ROW; r <= LAST_ROW; r++) {
    const guard = (f) => `IF($A${r}<${FIRST},NA(),${f})`;
    sh.set(r, 0, fx(`Calc!A${r}`, S.monthYear));
    sh.set(r, 1, fx(guard(`SUMIF(Calc!$B$6:$${SLOT_END}$6,"Asset",Calc!$B${r}:$${SLOT_END}${r})`), S.money));
    sh.set(r, 2, fx(guard(manualSum("Asset", r)), S.money));
    sh.set(r, 3, fx(guard(`SUMIF(Calc!$B$6:$${SLOT_END}$6,"Liability",Calc!$B${r}:$${SLOT_END}${r})`), S.money));
    sh.set(r, 4, fx(guard(manualSum("Liability", r)), S.money));
    sh.set(r, 5, fx(`B${r}+C${r}`, S.money));
    sh.set(r, 6, fx(`D${r}+E${r}`, S.money));
    sh.set(r, 7, fx(`F${r}-G${r}`, S.boldMoney));
  }
  return sh;
}

// ---- synthetic fixture. Dates are datetimes, as Balance History writes them. ----
const dt = (y, m, d, h = 9) => Math.round(((Date.UTC(y, m - 1, d, h) / 86400000) + 25569) * 1e6) / 1e6;
const day = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / 86400000) + 25569;
const ACCOUNTS = [
  { id: "acct-sandbox-checking", name: "Sandbox Checking", type: "Checking" },
  { id: "acct-sandbox-savings", name: "Sandbox Savings", type: "Savings" },
  { id: "acct-sandbox-brokerage", name: "Sandbox Brokerage", type: "Investment" },
  { id: "acct-sandbox-card", name: "Sandbox Card", type: "Credit card" },
  { id: "acct-sandbox-mortgage", name: "Sandbox Mortgage", type: "Mortgage" },
  { id: "acct-sandbox-old-savings", name: "Sandbox Old Savings (disconnected)", type: "Savings" },
];
// [account id, [month, day, balance]...]. Card is a positive amount owed, mortgage a negative number, to show both signs work.
const SYNCS = {
  "acct-sandbox-checking": [[4, 3, 2100], [4, 28, 2350], [5, 15, 2500], [6, 10, 2200], [7, 2, 2600], [8, 20, 2800], [10, 5, 3000]],
  "acct-sandbox-savings": [[4, 3, 10000], [6, 10, 10200], [8, 20, 10400], [10, 5, 10600]],
  "acct-sandbox-brokerage": [[4, 3, 20000], [5, 15, 20800], [6, 10, 20100], [7, 2, 21500], [8, 20, 22300], [9, 12, 21900], [10, 5, 23100]],
  "acct-sandbox-card": [[4, 3, 640.2], [6, 10, 1210.55], [8, 20, 300], [10, 5, 880.1]],
  "acct-sandbox-mortgage": [[4, 3, -250000], [5, 15, -249600], [6, 10, -249200], [7, 2, -248800], [8, 20, -248400], [9, 12, -248000], [10, 5, -247600]],
  "acct-sandbox-old-savings": [[4, 3, 5000], [6, 10, 5000]],
  "acct-sandbox-orphan": [[5, 15, 777]], // not on Accounts: shows the check
};
export const FIXTURE_BALANCES = Object.entries(SYNCS).flatMap(([id, rows]) => {
  const a = ACCOUNTS.find((x) => x.id === id);
  return rows.map(([m, d, bal], i) => ({ date: dt(2026, m, d), account: a?.name ?? "Sandbox Orphan", id, balance: bal, balanceId: `fixture-bal-${id.replace("acct-sandbox-", "")}-${i + 1}` }));
});
export const FIXTURE_ACCOUNTS = ACCOUNTS.map((a) => {
  const last = SYNCS[a.id].at(-1);
  return { ...a, current: last[2], asOf: dt(2026, last[0], last[1]) };
});
export const FIXTURE_MANUAL = [
  { name: "SANDBOX Home value", kind: "Asset", value: 400000 },
  { name: "SANDBOX Car", kind: "Asset", value: 18000, until: day(2026, 8, 15) },
  { name: "SANDBOX Car", kind: "Asset", value: 16500, since: day(2026, 8, 15) },
  { name: "SANDBOX Family loan", kind: "Liability", value: 2000, since: day(2026, 6, 1) },
];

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

function balanceSheet(rows) {
  const sh = new Sheet();
  BALANCE_HEADERS.forEach((h, c) => sh.set(1, c, str(h, S.bold)));
  rows.forEach((b, i) => {
    const r = i + 2;
    sh.set(r, 0, num(b.date, S.datetime));
    sh.set(r, 1, str(b.account));
    sh.set(r, 2, str("Sandbox Bank"));
    sh.set(r, 3, num(b.balance, S.money));
    sh.set(r, 5, str(b.balanceId));
    sh.set(r, 6, str(b.id));
  });
  return sh;
}

const tableXml = (id, name, headers, ref) =>
  XML + `<table xmlns="${NS}" id="${id}" name="${name}" displayName="${name}" ref="${ref}" totalsRowShown="0"><autoFilter ref="${ref}" /><tableColumns count="${headers.length}">${headers.map((c, j) => `<tableColumn id="${j + 1}" name="${c}" />`).join("")}</tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0" /></table>`;

const SHEET_REF = "'Net worth'";
const series = (idx, name, col, color, width) =>
  `<c:ser><c:idx val="${idx}" /><c:order val="${idx}" /><c:tx><c:strRef><c:f>${SHEET_REF}!$${col}$7</c:f></c:strRef></c:tx><c:spPr><a:ln w="${width}" cap="rnd"><a:solidFill><a:srgbClr val="${color}" /></a:solidFill><a:round /></a:ln></c:spPr><c:marker><c:symbol val="none" /></c:marker>` +
  `<c:cat><c:numRef><c:f>${SHEET_REF}!$A$${FIRST_ROW}:$A$${LAST_ROW}</c:f></c:numRef></c:cat><c:val><c:numRef><c:f>${SHEET_REF}!$${col}$${FIRST_ROW}:$${col}$${LAST_ROW}</c:f></c:numRef></c:val><c:smooth val="0" /></c:ser>`;
const CHART = XML + `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${RNS}"><c:roundedCorners val="0" /><c:chart>` +
  `<c:title><c:tx><c:rich><a:bodyPr /><a:p><a:pPr><a:defRPr sz="1400" b="1" /></a:pPr><a:r><a:rPr lang="en-US" sz="1400" b="1" /><a:t>Net worth over time</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0" /></c:title><c:autoTitleDeleted val="0" />` +
  `<c:plotArea><c:layout />` +
  `<c:lineChart><c:grouping val="standard" /><c:varyColors val="0" />${series(0, "Total assets", "F", "2A9D8F", 22225)}${series(1, "Total liabilities", "G", "D1603D", 22225)}${series(2, "Net worth", "H", "1F4E9E", 38100)}<c:marker val="1" /><c:axId val="111111111" /><c:axId val="222222222" /></c:lineChart>` +
  `<c:catAx><c:axId val="111111111" /><c:scaling><c:orientation val="minMax" /></c:scaling><c:delete val="0" /><c:axPos val="b" /><c:numFmt formatCode="mmm yy" sourceLinked="0" /><c:majorTickMark val="out" /><c:minorTickMark val="none" /><c:tickLblPos val="low" /><c:crossAx val="222222222" /><c:crosses val="autoZero" /><c:auto val="0" /><c:lblAlgn val="ctr" /><c:lblOffset val="100" /><c:tickLblSkip val="3" /><c:noMultiLvlLbl val="1" /></c:catAx>` +
  `<c:valAx><c:axId val="222222222" /><c:scaling><c:orientation val="minMax" /></c:scaling><c:delete val="0" /><c:axPos val="l" /><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="D9D9D9" /></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="$#,##0" sourceLinked="0" /><c:majorTickMark val="none" /><c:minorTickMark val="none" /><c:tickLblPos val="nextTo" /><c:crossAx val="111111111" /><c:crosses val="autoZero" /><c:crossBetween val="between" /></c:valAx>` +
  `</c:plotArea><c:legend><c:legendPos val="b" /><c:overlay val="0" /></c:legend><c:plotVisOnly val="1" /><c:dispBlanksAs val="gap" /></c:chart></c:chartSpace>`;
const DRAWING = XML + `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:twoCellAnchor><xdr:from><xdr:col>9</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>20</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>28</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Net worth chart" descr="Line chart of total assets, total liabilities and net worth at each month-end" /><xdr:cNvGraphicFramePr /></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0" /><a:ext cx="0" cy="0" /></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${RNS}" r:id="rId1" /></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData /></xdr:twoCellAnchor></xdr:wsDr>`;

function build(fixture) {
  const balances = fixture ? FIXTURE_BALANCES : [];
  const accounts = fixture ? FIXTURE_ACCOUNTS : [];
  const manual = fixture ? FIXTURE_MANUAL : [];
  const hide = `<conditionalFormatting sqref="A${FIRST_ROW}:H${LAST_ROW}"><cfRule type="expression" dxfId="0" priority="1"><formula>ISNA(A${FIRST_ROW})</formula></cfRule></conditionalFormatting>` +
    `<drawing r:id="rId1" />`;
  const dv = `<dataValidations count="1"><dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="B5:B500"><formula1>"Asset,Liability"</formula1></dataValidation></dataValidations>`;
  const sheets = [
    ["Start", startSheet(fixture).xml({ cols: [[1, 1, 150]] })],
    ["Net worth", netWorthSheet().xml({ cols: [[1, 1, 16], [2, 8, 17]], freeze: { x: 1, y: 7 }, extra: hide })],
    ["Settings", settingsSheet().xml({ cols: [[1, 1, 70], [2, 2, 12], [3, 3, 34]] })],
    ["Manual accounts", manualSheet(manual).xml({ cols: [[1, 1, 30], [2, 2, 12], [3, 3, 14], [4, 5, 12]], tableRid: "rId1", extra: dv })],
    ["Calc", calcSheet().xml({ cols: [[1, 1, 12], [2, SLOTS + 1, 14]], freeze: { x: 1, y: 7 } })],
    ["Accounts", accountsSheet(accounts).xml({ cols: [[1, 1, 30], [2, 2, 16], [3, 3, 14], [4, 5, 14], [6, 6, 18], [7, 7, 24]], tableRid: "rId1", freeze: { x: 0, y: 1 } })],
    ["Balance History", balanceSheet(balances).xml({ cols: [[1, 1, 18], [2, 2, 32], [3, 3, 16], [4, 5, 14], [6, 6, 30], [7, 7, 24]], tableRid: "rId1", freeze: { x: 0, y: 1 } })],
  ];
  const entries = [];
  const add = (n, c) => entries.push([n, Buffer.isBuffer(c) ? c : utf8(c)]);
  const ct = (p, t) => `<Override PartName="${p}" ContentType="application/vnd.openxmlformats-officedocument.${t}+xml" />`;
  add("[Content_Types].xml", XML + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" /><Default Extension="xml" ContentType="application/xml" />${ct("/xl/workbook.xml", "spreadsheetml.sheet.main")}${ct("/xl/styles.xml", "spreadsheetml.styles")}${sheets.map((_, i) => ct(`/xl/worksheets/sheet${i + 1}.xml`, "spreadsheetml.worksheet")).join("")}${[1, 2, 3].map((i) => ct(`/xl/tables/table${i}.xml`, "spreadsheetml.table")).join("")}${ct("/xl/drawings/drawing1.xml", "drawing")}${ct("/xl/charts/chart1.xml", "drawingml.chart")}</Types>`);
  add("_rels/.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml" /></Relationships>`);
  add("xl/workbook.xml", XML + `<workbook xmlns="${NS}" xmlns:r="${RNS}"><sheets>${sheets.map(([n], i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}" />`).join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1" /></workbook>`);
  add("xl/_rels/workbook.xml.rels", XML + `<Relationships xmlns="${PKG_REL}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml" />`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml" /></Relationships>`);
  add("xl/styles.xml", XML + STYLES);
  sheets.forEach(([, x], i) => add(`xl/worksheets/sheet${i + 1}.xml`, x));
  const rel = (n, type, target) => add(`xl/worksheets/_rels/sheet${n}.xml.rels`, XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/${type}" Target="${target}" /></Relationships>`);
  rel(2, "drawing", "../drawings/drawing1.xml");
  rel(4, "table", "../tables/table1.xml");
  rel(6, "table", "../tables/table2.xml");
  rel(7, "table", "../tables/table3.xml");
  add("xl/drawings/drawing1.xml", DRAWING);
  add("xl/drawings/_rels/drawing1.xml.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/chart" Target="../charts/chart1.xml" /></Relationships>`);
  add("xl/charts/chart1.xml", CHART);
  add("xl/tables/table1.xml", tableXml(1, MA, MANUAL_HEADERS, `A4:E${4 + Math.max(manual.length, 1)}`));
  add("xl/tables/table2.xml", tableXml(2, AC, ACCOUNT_HEADERS, `A1:G${Math.max(accounts.length, 1) + 1}`));
  add("xl/tables/table3.xml", tableXml(3, BH, BALANCE_HEADERS, `A1:G${Math.max(balances.length, 1) + 1}`));
  return zip(entries);
}

export const buildNetWorthTemplate = () => build(false);
export const buildNetWorthFixture = () => build(true);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = (n) => fileURLToPath(new URL(`../public/downloads/${n}`, import.meta.url));
  writeFileSync(out("cellar-networth-template.xlsx"), buildNetWorthTemplate());
  writeFileSync(out("cellar-networth-sandbox-fixture.xlsx"), buildNetWorthFixture());
  process.stdout.write("wrote cellar-networth-template.xlsx and cellar-networth-sandbox-fixture.xlsx\n");
}
