// Builds public/downloads/cellar-power-query.xlsx from power-query/Pane.m. Deterministic (fixed
// timestamps, fixed ids), so a test can rebuild it and compare bytes. Usage: node power-query/build-template.mjs
// Writes a ZIP with Node's zlib only; no dependency. The workbook carries the queries and an
// address placeholder. It never carries a token, a credential or data (T-CLIENT-1).
import { crc32 } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const HERE = new URL(".", import.meta.url);
const M_SOURCE = readFileSync(new URL("Pane.m", HERE), "utf8");

const utf8 = (s) => Buffer.from(s, "utf8");
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/** Minimal deterministic ZIP writer: stored (no compression, so output never depends on the zlib version), DOS date 2026-01-01, no extra fields. */
export function zip(entries) {
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = utf8(name);
    const body = data;
    const crc = crc32(data);
    const local = Buffer.concat([
      u32(0x04034b50), Buffer.from([20, 0, 0, 8, 0, 0]), Buffer.from([DOS_TIME & 255, DOS_TIME >> 8, DOS_DATE & 255, DOS_DATE >> 8]),
      u32(crc), u32(body.length), u32(data.length), Buffer.from([nameBuf.length & 255, nameBuf.length >> 8, 0, 0]), nameBuf, body,
    ]);
    // flags 0x0800 is UTF-8 names; written above as bytes [0,8] after version 20.
    central.push(
      Buffer.concat([
        u32(0x02014b50), Buffer.from([20, 0, 20, 0, 0, 8, 0, 0]), Buffer.from([DOS_TIME & 255, DOS_TIME >> 8, DOS_DATE & 255, DOS_DATE >> 8]),
        u32(crc), u32(body.length), u32(data.length), Buffer.from([nameBuf.length & 255, nameBuf.length >> 8, 0, 0, 0, 0, 0, 0, 0, 0]),
        u32(0), u32(offset), nameBuf,
      ]),
    );
    locals.push(local);
    offset += local.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.concat([u32(0x06054b50), Buffer.from([0, 0, 0, 0]), Buffer.from([entries.length & 255, entries.length >> 8, entries.length & 255, entries.length >> 8]), u32(cd.length), u32(offset), Buffer.from([0, 0])]);
  return Buffer.concat([...locals, cd, end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const QUERIES = [
  { name: "Accounts", columns: ["id", "connectionId", "institutionName", "accountType", "status", "name", "mask"] },
  { name: "BalanceHistory", columns: ["balanceId", "accountId", "pulledAt", "current", "available"] },
  { name: "Transactions", columns: ["id", "accountId", "postedDate", "transactedDate", "amount", "currency", "description", "merchant", "status", "categoryId"] },
];

const colLetter = (i) => String.fromCharCode(65 + i);

// ---- DataMashup (MS-QDEFF): version, package parts, permissions, metadata, permission bindings ----
function dataMashup() {
  const pkg = zip([
    ["[Content_Types].xml", utf8(XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="text/xml" /><Default Extension="m" ContentType="application/x-ms-m" /></Types>')],
    ["Config/Package.xml", utf8(XML + '<Package xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><Version>1.0.0.0</Version><MinVersion>1.0.0.0</MinVersion><Culture>en-US</Culture></Package>')],
    ["Formulas/Section1.m", utf8("﻿" + M_SOURCE.replace(/\r?\n/g, "\r\n"))],
  ]);
  // FirewallEnabled keeps privacy levels on: the first refresh asks for a level for the Pane address, and the steps say to pick Private.
  const permissions = utf8(XML + '<PermissionList xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><CanEvaluateFuturePackages>false</CanEvaluateFuturePackages><FirewallEnabled>true</FirewallEnabled><WorkbookGroupType xsi:nil="true" /></PermissionList>');
  const items = QUERIES.map(
    (q) =>
      `<Item><ItemLocation><ItemType>Formula</ItemType><ItemPath>Section1/${q.name}</ItemPath></ItemLocation><StableEntries><Entry Type="FillEnabled" Value="l1" /><Entry Type="FillToDataModelEnabled" Value="l0" /><Entry Type="FillCount" Value="l0" /><Entry Type="FillErrorCount" Value="l0" /><Entry Type="FillStatus" Value="sComplete" /><Entry Type="ResultType" Value="sTable" /><Entry Type="NameUpdatedAfterFill" Value="l0" /></StableEntries></Item>`,
  ).join("");
  const metadataXml = utf8(
    XML.replace(' standalone="yes"', "") +
      `<LocalPackageMetadataFile xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><Items><Item><ItemLocation><ItemType>AllFormulas</ItemType><ItemPath /></ItemLocation><StableEntries /></Item>${items}</Items></LocalPackageMetadataFile>`,
  );
  const metadata = Buffer.concat([u32(0), u32(metadataXml.length), metadataXml, u32(0)]);
  const binary = Buffer.concat([u32(0), u32(pkg.length), pkg, u32(permissions.length), permissions, u32(metadata.length), metadata, u32(0)]);
  return binary.toString("base64");
}

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

const START_LINES = [
  "Cellar: Power Query template",
  "This workbook holds no token and no data. Excel keeps your token in your own Windows profile.",
  "1. Data > Get Data > Launch Power Query Editor. Select CellarOrigin and set Current Value to your Cellar address, for example https://pane.your-tailnet.ts.net (https only, no trailing slash).",
  "2. Data > Refresh All. When Excel asks for credentials, choose Basic: any user name, and your Cellar token as the password. Do not choose Web API.",
  "3. When Excel asks about data privacy for the Cellar address, choose Private.",
  "Create a token in Cellar under Settings > Spreadsheet connections. Revoke it there at any time.",
];

function sheetXml(rows, tableRid) {
  const sheetData = rows.map((cells, r) => `<row r="${r + 1}">${cells.map((v, c) => (v === null ? "" : `<c r="${colLetter(c)}${r + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join("")}</row>`).join("");
  return XML + `<worksheet xmlns="${NS}" xmlns:r="${RNS}"><sheetData>${sheetData}</sheetData>${tableRid ? `<tableParts count="1"><tablePart r:id="${tableRid}" /></tableParts>` : ""}</worksheet>`;
}

export function buildTemplate() {
  const entries = [];
  const add = (name, content) => entries.push([name, Buffer.isBuffer(content) ? content : utf8(content)]);

  const overrides = [
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" />`,
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml" />`,
    `<Override PartName="/xl/connections.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.connections+xml" />`,
    `<Override PartName="/customXml/itemProps1.xml" ContentType="application/vnd.openxmlformats-officedocument.customXmlProperties+xml" />`,
  ];
  const sheetNames = ["Start", ...QUERIES.map((q) => q.name)];
  sheetNames.forEach((_, i) => overrides.push(`<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" />`));
  QUERIES.forEach((_, i) => {
    overrides.push(`<Override PartName="/xl/tables/table${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml" />`);
    overrides.push(`<Override PartName="/xl/queryTables/queryTable${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.queryTable+xml" />`);
  });
  add("[Content_Types].xml", XML + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" /><Default Extension="xml" ContentType="application/xml" />${overrides.join("")}</Types>`);
  add("_rels/.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml" /></Relationships>`);

  add("xl/workbook.xml", XML + `<workbook xmlns="${NS}" xmlns:r="${RNS}"><sheets>${sheetNames.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}" />`).join("")}</sheets></workbook>`);
  const n = sheetNames.length;
  add(
    "xl/_rels/workbook.xml.rels",
    XML +
      `<Relationships xmlns="${PKG_REL}">${sheetNames.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml" />`).join("")}<Relationship Id="rId${n + 1}" Type="${REL}/styles" Target="styles.xml" /><Relationship Id="rId${n + 2}" Type="${REL}/connections" Target="connections.xml" /><Relationship Id="rId${n + 3}" Type="${REL}/customXml" Target="../customXml/item1.xml" /></Relationships>`,
  );
  add("xl/styles.xml", XML + `<styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11" /><name val="Calibri" /></font></fonts><fills count="2"><fill><patternFill patternType="none" /></fill><fill><patternFill patternType="gray125" /></fill></fills><borders count="1"><border><left /><right /><top /><bottom /><diagonal /></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" /></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" /></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0" /></cellStyles></styleSheet>`);

  add("xl/worksheets/sheet1.xml", sheetXml(START_LINES.map((l) => [l]), null));
  QUERIES.forEach((q, i) => {
    add(`xl/worksheets/sheet${i + 2}.xml`, sheetXml([q.columns, q.columns.map(() => null)], "rId1"));
    add(`xl/worksheets/_rels/sheet${i + 2}.xml.rels`, XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/table" Target="../tables/table${i + 1}.xml" /></Relationships>`);
    const ref = `A1:${colLetter(q.columns.length - 1)}2`;
    add(
      `xl/tables/table${i + 1}.xml`,
      XML +
        `<table xmlns="${NS}" id="${i + 1}" name="${q.name}" displayName="${q.name}" ref="${ref}" tableType="queryTable" totalsRowShown="0" connectionId="${i + 1}"><autoFilter ref="${ref}" /><tableColumns count="${q.columns.length}">${q.columns.map((c, j) => `<tableColumn id="${j + 1}" uniqueName="${c}" name="${c}" queryTableFieldId="${j + 1}" />`).join("")}</tableColumns><tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0" /></table>`,
    );
    add(`xl/tables/_rels/table${i + 1}.xml.rels`, XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/queryTable" Target="../queryTables/queryTable${i + 1}.xml" /></Relationships>`);
    add(
      `xl/queryTables/queryTable${i + 1}.xml`,
      XML +
        `<queryTable xmlns="${NS}" name="Query - ${q.name}" connectionId="${i + 1}" autoFormatId="16" applyNumberFormats="0" applyBorderFormats="0" applyFontFormats="0" applyPatternFormats="0" applyAlignmentFormats="0" applyWidthHeightFormats="0"><queryTableRefresh nextId="${q.columns.length + 1}"><queryTableFields count="${q.columns.length}">${q.columns.map((c, j) => `<queryTableField id="${j + 1}" name="${c}" tableColumnId="${j + 1}" />`).join("")}</queryTableFields></queryTableRefresh></queryTable>`,
    );
  });
  add(
    "xl/connections.xml",
    XML +
      `<connections xmlns="${NS}">${QUERIES.map((q, i) => `<connection id="${i + 1}" name="Query - ${q.name}" description="Connection to the '${q.name}' query in the workbook." type="5" refreshedVersion="6" background="1" saveData="1"><dbPr connection="${esc(`Provider=Microsoft.Mashup.OleDb.1;Data Source=$Workbook$;Location=${q.name};Extended Properties=""`)}" command="${esc(`SELECT * FROM [${q.name}]`)}" /></connection>`).join("")}</connections>`,
  );

  const mashup = XML.replace('UTF-8" standalone="yes', "UTF-16") + `<DataMashup sqmid="" xmlns="http://schemas.microsoft.com/DataMashup">${dataMashup()}</DataMashup>`;
  add("customXml/item1.xml", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(mashup, "utf16le")]));
  add("customXml/itemProps1.xml", XML + `<ds:datastoreItem ds:itemID="{3F1E3C2A-6B1D-4C58-9A57-5D8E0A1B2C3D}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"><ds:schemaRefs><ds:schemaRef ds:uri="http://schemas.microsoft.com/DataMashup" /></ds:schemaRefs></ds:datastoreItem>`);
  add("customXml/_rels/item1.xml.rels", XML + `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/customXmlProps" Target="itemProps1.xml" /></Relationships>`);
  return zip(entries);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = fileURLToPath(new URL("../public/downloads/cellar-power-query.xlsx", import.meta.url));
  writeFileSync(out, buildTemplate());
  process.stdout.write(`wrote ${out}\n`);
}
