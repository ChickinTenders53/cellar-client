import { test, expect, type Page } from "@playwright/test";
import { STUB_TOKEN } from "./stub-token.mjs";
import { PASSWORD, createKey } from "./keys-helpers";

// Excel add-in (PRI-188) against the stub API, with a FAKE Office host: Office.js is replaced at the
// network layer by the script below. It implements only the surface the add-in uses, opens the real
// connect page in a real pop-up and relays messageParent through postMessage with an origin, and
// records worksheets in memory. It proves our pages, CSP, pairing and writer; it does not prove Excel.
const STUB = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3187) + 1}`;

const FAKE_OFFICE = `
(() => {
  // As the real office.js does on load (PRI-627); the Next.js router calls both on hydration.
  window.history.replaceState = null;
  window.history.pushState = null;
  const sheets = (window.__sheets = {});
  const log = (window.__log = []);
  // Cells are kept by position: Cellar writes one range per column (PRI-643), so a range only fills its own cells.
  const put = (grid, r, c, m) => m.forEach((row, i) => row.forEach((x, j) => { (grid[r + i] = grid[r + i] || [])[c + j] = x; }));
  const mkRange = (sheet, r, c, h, w) => ({
    format: {},
    set numberFormat(v) { log.push("numberFormat"); put((sheet.fmtGrid = sheet.fmtGrid || []), r, c, v); },
    set values(v) {
      log.push("values");
      put((sheet.values = sheet.values || []), r, c, v);
      put((sheet.fmtAtWrite = sheet.fmtAtWrite || []), r, c, v.map((row, i) => row.map((_, j) => (sheet.fmtGrid[r + i] || [])[c + j])));
    },
    // Reading back what is in the grid (PRI-1724: an upsert into a table that already exists compares rows and reads IDs).
    get values() { return Array.from({ length: h || 0 }, (_, i) => Array.from({ length: w || 0 }, (_, j) => ((sheet.values || [])[r + i] || [])[c + j] ?? "")); },
    load() {},
    clear() {},
  });
  const mkSheet = (name) => {
    const sheet = { name, tables: {} };
    // The table the fake already wrote, as the writer finds it on a later fill: header row, body, and rows that grow.
    const mkTable = (tname) => ({
      name: tname,
      getHeaderRowRange: () => ({ load() {}, get values() { return [(sheet.values || [])[0] || []]; } }),
      getDataBodyRange: () => {
        const body = (sheet.values || []).slice(1);
        const width = ((sheet.values || [])[0] || []).length;
        return { load() {}, rowIndex: 1, columnIndex: 0, rowCount: body.length, columnCount: width, getColumn: (i) => ({ load() {}, values: body.map((row) => [row[i] ?? ""]) }) };
      },
      columns: { add() {} },
      rows: { add: (_i, blanks) => { blanks.forEach((row) => (sheet.values = sheet.values || []).push([...row])); } },
    });
    sheet.api = {
      tables: {
        load() {},
        get items() { return Object.keys(sheet.tables).map(mkTable); },
        getItemOrNullObject: (n) => ({ isNullObject: !sheet.tables[n], load() {}, getRange: () => mkRange(sheet), delete() { delete sheet.tables[n]; } }),
        add: () => { const t = { name: "", delete() {}, getRange: () => mkRange(sheet) }; sheet.pending = t; return t; },
      },
      getRangeByIndexes: (r, c, h, w) => mkRange(sheet, r, c, h, w),
      // ExcelApi 1.7 events (PRI-1724): handlers are kept so a test can play the user's typing.
      onChanged: { add: (h) => { (window.__events = window.__events || []).push(["changed", name, h]); } },
      onSelectionChanged: { add: (h) => { (window.__events = window.__events || []).push(["selection", name, h]); } },
    };
    return sheet;
  };
  window.Excel = { run: async (a, b) => (typeof a === "function" ? a : b)({
    workbook: {
      // The workbook's tables: those the fake has written, plus any a test says the file already had (__seedTables).
      tables: {
        get items() { return [...(window.__seedTables || []), ...Object.values(sheets).flatMap((s) => Object.keys(s.tables))].map((name) => ({ name })); },
        load() {},
      },
      worksheets: {
      getItemOrNullObject: (n) => ({ ...(sheets[n] ? sheets[n].api : {}), isNullObject: !sheets[n], load() {} }),
      add: (n) => (sheets[n] = mkSheet(n)).api,
    } },
    sync: async () => {
      // __failSync: Excel rejects the batch, as an OfficeExtension.Error does (PRI-638).
      if (window.__failSync) throw Object.assign(new Error("fake"), { code: "InvalidArgument", debugInfo: { errorLocation: "Range.values" } });
      for (const s of Object.values(sheets)) if (s.pending) { s.tables[s.pending.name] = true; s.pending = null; }
    },
  }) };
  window.Office = {
    // SharedRuntime 1.1: the startup flag lives in the "file", so it is kept per origin here and survives a reload like a saved workbook.
    StartupBehavior: { none: "none", load: "load" },
    addin: {
      getStartupBehavior: async () => localStorage.getItem("__fake_startup") || "none",
      setStartupBehavior: async (b) => localStorage.setItem("__fake_startup", b),
    },
    AsyncResultStatus: { Succeeded: "ok" },
    EventType: { DialogMessageReceived: "msg", DialogEventReceived: "evt" },
    onReady: (cb) => { setTimeout(() => cb({ host: "Excel" }), 0); return Promise.resolve(); },
    context: {
      // Document settings, persisted per origin here so a reload keeps them like a saved workbook (PRI-641).
      document: { settings: {
        get: (k) => { const v = localStorage.getItem("__fake_settings:" + k); return v === null ? null : JSON.parse(v); },
        set: (k, v) => localStorage.setItem("__fake_settings:" + k, JSON.stringify(v)),
        saveAsync: () => {},
      } },
      diagnostics: { platform: window.__platform || "PC" },
      requirements: { isSetSupported: (n, v) => !(window.__missing || []).includes(n) },
      ui: {
        displayDialogAsync(url, opts, cb) {
          window.__dialogCalls = (window.__dialogCalls || 0) + 1;
          window.open(url, "pane-dialog", "width=420,height=640");
          const handlers = (window.__handlers = {});
          cb({ status: "ok", value: { addEventHandler: (t, h) => (handlers[t] = h), close: () => window.__dialogClosed = true } });
        },
        // The dialog side: Office hands the message to the host, which checks targetOrigin and delivers it
        // to the task pane with the sender's origin. The test binds __relay to do exactly that.
        messageParent(message, options) {
          window.__relay(message, options && options.targetOrigin ? options.targetOrigin : "*", location.origin);
        },
      },
    },
  };
})();
`;

/** The user's own web session on a second page: it creates the key if the tenant has none and approves the pane's device. */
async function webDevice(page: Page): Promise<Page> {
  const web = await page.context().newPage();
  // The dialog may already have signed the user in (a session cookie in this context); otherwise use the form.
  const signedIn = (await page.context().cookies()).some((c) => c.name === "pane_session" && c.value !== "");
  await web.goto(signedIn ? "/accounts" : "/login");
  if (!signedIn) {
    await web.getByLabel("Email").fill("sandbox@example.com");
    await web.getByLabel("Password").fill(PASSWORD);
    await web.getByRole("button", { name: "Sign in" }).click();
  }
  await expect(web).toHaveURL(/\/accounts$/);
  await createKey(web);
  return web;
}

/** The pane enrols, both screens show the same words, the user approves, the pane unlocks by itself (PRI-1563). */
async function approvePane(pane: Page, web: Page) {
  await pane.getByRole("button", { name: "Check again" }).click();
  await expect(pane.getByTestId("safety-code")).toBeVisible();
  const onPane = await pane.getByTestId("safety-code").locator("li").allTextContents();
  expect(onPane.length).toBeGreaterThan(0);
  await shot(pane, "taskpane-pending");
  await expect(web.getByTestId("approval-request")).toBeVisible({ timeout: 20_000 });
  expect(await web.getByTestId("approval-code").locator("li").allTextContents()).toEqual(onPane);
  await web.getByRole("button", { name: "They match, approve" }).click();
  await expect(web.getByTestId("keys-message")).toContainText("Device approved");
  // No "Check again" here: the pane notices the approval on its own.
  await expect(pane.getByTestId("safety-code")).toBeHidden({ timeout: 15_000 });
  await expect(pane.getByRole("button", { name: "Fill refreshed data" })).toBeVisible();
}

// PANE_SHOTS=<dir> saves screenshots for the PR; unset in CI.
async function shot(page: Page, name: string) {
  if (process.env.PANE_SHOTS) await page.screenshot({ path: `${process.env.PANE_SHOTS}/${name}.png` });
}

async function open(page: Page, missing: string[] = []) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.request.get(`${STUB}/__test/reset?seed=synced`);
  await page.context().exposeFunction("__relay", async (message: string, targetOrigin: string, senderOrigin: string) => {
    if (targetOrigin !== "*" && targetOrigin !== new URL(page.url()).origin) return; // the host drops a mismatched target
    await page.evaluate(([m, o]) => (window as any).__handlers?.msg({ message: m, origin: o }), [message, senderOrigin]);
  });
  await page.context().route("https://appsforoffice.microsoft.com/**", (r) => r.fulfill({ contentType: "text/javascript", body: FAKE_OFFICE }));
  await page.addInitScript((m) => ((window as any).__missing = m), missing);
  await page.goto("/addin/excel/taskpane");
  return errors;
}

test("headers: the task pane is frameable by Office only; the dialog and login are not", async ({ request }) => {
  const pane = await request.get("/addin/excel/taskpane");
  const csp = pane.headers()["content-security-policy"]!;
  expect(csp).toContain("frame-ancestors https://*.officeapps.live.com");
  expect(csp).toContain("connect-src 'self'");
  expect(pane.headers()["x-frame-options"]).toBeUndefined();
  const coop = async (path: string) => (await request.get(path, { maxRedirects: 0 })).headers()["cross-origin-opener-policy"];
  expect(await coop("/login")).toBe("same-origin");
  expect(await coop("/login?next=/addin/excel/connect")).toBe("unsafe-none");
  for (const path of ["/login", "/", "/settings"]) {
    const r = await request.get(path, { maxRedirects: 0 });
    expect(r.headers()["x-frame-options"], path).toBe("DENY");
    expect(r.headers()["content-security-policy"], path).toContain("frame-ancestors 'none'");
    expect(r.headers()["content-security-policy"], path).not.toContain("appsforoffice");
  }
});

test("the task pane renders sign-in although Office.js nulls the History API, with no page error", async ({ page }) => {
  const errors = await open(page);
  await expect(page.getByText("Sign in to Cellar to read your accounts and transactions into this workbook.")).toBeVisible();
  expect(await page.evaluate(() => [typeof history.pushState, typeof history.replaceState])).toEqual(["function", "function"]);
  expect(errors).toEqual([]);
});

test("a host without the required requirement sets gets a clear message and no sign-in", async ({ page }) => {
  await open(page, ["DialogOrigin"]);
  await expect(page.getByText(/DialogOrigin 1.1/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in to Cellar" })).toHaveCount(0);
});

test("sign in through the dialog, refresh into tables, sign out revokes", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Sign in to Cellar" }).click();

  // The dialog is a real pop-up on our origin. No session yet: it sends the user to login with a fixed next.
  const dialog = await page.waitForEvent("popup");
  await expect(dialog).toHaveURL(/\/login\?next=\/addin\/excel\/connect$/);
  await dialog.getByLabel("Email").fill("sandbox@example.com");
  await dialog.getByLabel("Password").fill("correct horse battery staple");
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog).toHaveURL(/\/addin\/excel\/connect$/);
  await expect(dialog.getByText(/will be able to read your accounts, balances and transactions until/)).toBeVisible();
  await shot(dialog, "connect-dialog");
  await dialog.getByRole("button", { name: "Allow Excel to read my data" }).click();

  // Code came back by messageParent -> exchanged -> token stored on our origin (and nowhere else).
  // The tenant has no key yet: nothing is sealed, so the pane says so and enrols nothing.
  await expect(page.getByText(/Set up your encryption keys in the Cellar web app first/)).toBeVisible();
  const web = await webDevice(page);
  await approvePane(page, web);
  await expect(page.getByLabel(/Sandbox Checking/)).toBeChecked();
  // PRI-1596: the header shows the server's two numbers, each linking to the web app's /connections page.
  const header = page.getByTestId("pane-header");
  await expect(header.getByRole("link", { name: "3 linked accounts" })).toHaveAttribute("href", "/connections");
  await expect(header.getByRole("link", { name: "1 account not refreshed recently" })).toHaveAttribute("href", "/connections");
  await shot(page, "taskpane-header-counts");
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(stored).toContain(STUB_TOKEN);
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain("pane_sst_");
  expect(page.url()).not.toContain("pane_sst_");

  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByRole("button", { name: /^\d+ updates made$/ })).toBeVisible();
  await shot(page, "taskpane-refreshed");

  const result = await page.evaluate(() => {
    const w = window as any;
    const log: string[] = w.__log;
    return { sheets: Object.keys(w.__sheets), tx: w.__sheets.Transactions.values, fmt: w.__sheets.Transactions.fmtAtWrite, acc: w.__sheets.Accounts.values, hist: w.__sheets["Balance History"].values, hold: w.__sheets.Holdings.values, inv: w.__sheets["Investment Transactions"]?.values, lots: w.__sheets["Tax Lots"]?.values, holdFmt: w.__sheets.Holdings.fmtAtWrite, firstFormat: log.indexOf("numberFormat") < log.indexOf("values") };
  });
  expect(result.sheets).toEqual(["Accounts", "Balance History", "Transactions", "Investment Transactions", "Holdings", "Tax Lots"]);
  // PRI-652: positions open here; the sold one (record + later tombstone) is not written; provider text stays text.
  const hh: string[] = result.hold[0];
  expect(hh).toContain("Holding ID");
  // PRI-654: the Tax Lots sheet is written, and a lot without a broker basis says its figure is derived.
  expect(result.lots, "Tax Lots sheet exists").toBeTruthy();
  expect(result.lots.length).toBe(3); // header + 2 lots
  const lh: string[] = result.lots[0];
  expect(result.lots.slice(1).map((r: unknown[]) => r[lh.indexOf("Basis source")]).sort()).toEqual(["Broker", "Shares x price"]);
  expect(result.hold.length).toBe(3); // header + 2 live positions
  expect(JSON.stringify(result.hold)).not.toContain("Sold Position");
  const at = (row: unknown[], h: string) => row[hh.indexOf(h)];
  const byTicker = Object.fromEntries(result.hold.slice(1).map((r: unknown[]) => [at(r, "Ticker"), r]));
  expect([at(byTicker.VTI, "Security ID"), at(byTicker.VTI, "Shares"), at(byTicker.VTI, "Price source")]).toEqual(["CUSIP 123456789", 10, "Reported"]);
  expect([at(byTicker["=1+1"], "Price"), at(byTicker["=1+1"], "Price source")]).toEqual([25, "Derived"]);
  // PRI-654: basis is summed client-side from the opened lots (1000 broker + 5 x 240 derived), and says so.
  expect([at(byTicker.VTI, "Cost basis"), at(byTicker.VTI, "Basis source"), at(byTicker.VTI, "Gain/loss")]).toEqual([2200, "Lots (shares x price)", 300]);
  expect(at(byTicker["=1+1"], "Cost basis") ?? "").toBe(""); // no lots, no basis
  const tickerCol = hh.indexOf("Ticker");
  expect(result.holdFmt.slice(1).every((row: string[]) => row[tickerCol] === "@")).toBe(true);
  // PRI-653: the investment transaction opens here; no trade or settlement date column.
  const ih: string[] = result.inv[0];
  expect(result.inv.length).toBe(2);
  expect(ih.some((h) => /trade|settle/i.test(h))).toBe(false);
  expect([result.inv[1][ih.indexOf("Type")], result.inv[1][ih.indexOf("Ticker")], result.inv[1][ih.indexOf("Security ID")], result.inv[1][ih.indexOf("Shares")], result.inv[1][ih.indexOf("Commission")]]).toEqual(["PURCHASED", "VTI", "CUSIP 123456789", 10, 4.95]);
  await expect(page.getByText(/does not provide a trade date or a settlement date/)).toBeVisible();
  expect(result.hist[0]).toEqual(["Date", "Account", "Institution", "Balance", "Available", "Balance ID", "Account ID"]);
  expect(result.hist.slice(1).every((r: unknown[]) => /^[0-9a-f-]{36}$/.test(String(r[5])))).toBe(true); // the sealed row's id
  expect(result.hist.length).toBe(4); // header + one row per sync per account
  expect(result.firstFormat).toBe(true);
  expect(result.acc[1]).toContain("Sandbox Checking ••0001");
  expect(result.acc[1]).toContain(1520.25);
  expect(result.tx[0]).toEqual(["Date", "Description", "Amount", "Category Mapping", "Account", "Institution", "Transaction ID", "Account ID"]);
  // PRI-1568: the rule opened here names the "Coffee" row; the rest are blank. The column is Text-formatted before values (T-CLIENT-2).
  const catCol = result.tx[0].indexOf("Category Mapping");
  expect(result.tx.slice(1).map((r: unknown[]) => [r[1], r[catCol] ?? ""]).filter(([, c]: unknown[]) => c !== "")).toEqual([["Coffee", "Coffee"]]);
  expect(result.fmt.slice(1).every((row: string[]) => row[catCol] === "@")).toBe(true);
  expect(typeof result.tx[1][0]).toBe("number"); // a real date, not text
  const hyper = result.tx.find((r: unknown[]) => String(r[1]).startsWith("=HYPERLINK"));
  expect(hyper).toBeTruthy(); // verbatim provider text...
  const descCol = result.tx[0].indexOf("Description");
  expect(result.fmt.every((row: string[]) => row[descCol] === "@")).toBe(true); // ...into a Text-formatted column
  expect(result.tx.length).toBe(5); // header + 4 posted (one is the investment purchase); the pending hold is not written
  expect(JSON.stringify(result.tx)).not.toContain("Pending hold");

  // PRI-638: a failed Excel write says so, shows the Office code and location, and never claims nothing was changed.
  await page.evaluate(() => ((window as any).__failSync = true));
  await page.getByRole("button", { name: /^(Fill refreshed data|\d+ updates? made|No updates available)$/ }).click();
  await expect(page.getByRole("button", { name: "Fill refreshed data" })).toBeVisible(); // a failed fill shows no count
  await expect(page.getByText("Excel could not write the data (InvalidArgument at Range.values). Your sheets may be partly updated; nothing was deleted. Refresh again.")).toBeVisible();
  await expect(page.getByText(/Nothing was changed/)).toHaveCount(0);
  await page.evaluate(() => ((window as any).__failSync = false));

  const calls = (await (await page.request.get(`${STUB}/__test/export-calls`)).json()).calls as string[];
  for (const table of ["accounts", "balances", "transactions", "holdings", "tax_lots", "categories", "overrides", "tombstones"]) expect(calls.some((c) => c.startsWith(`/export/v1/sealed?table=${table}`)), table).toBe(true);
  expect(calls.every((c) => /^(\/export\/v1\/(sealed|keys\/|connections\/summary$)|POST \/export\/v1\/keys\/)/.test(c)), "no plaintext export route is called (the two-integer connections summary is metadata)").toBe(true);
  // The server cannot filter by date or account: nothing about either is sent.
  expect(calls.some((c) => /[?&](from|to|accountId)=/.test(c))).toBe(false);
  // Opening happened here, and no key material is in page storage in the clear.
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toMatch(/privateKey|safety/i);

  // The footer menu: Manage accounts opens the web app, Manage subscription is not offered, Log out revokes and clears.
  await page.getByRole("button", { name: "Menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Manage accounts" })).toHaveAttribute("href", "/connections");
  await expect(page.getByRole("menuitem", { name: /subscription/i })).toHaveCount(0);
  await shot(page, "taskpane-menu");
  await page.getByRole("menuitem", { name: "Log out / disconnect sheet" }).click();
  await expect(page.getByRole("button", { name: "Sign in to Cellar" })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain("pane_sst_");
  // The revoked token no longer works.
  const after = await page.request.get(`${STUB}/export/v1/sealed?table=accounts`, { headers: { authorization: `Bearer ${STUB_TOKEN}` } });
  expect(after.status()).toBe(401);
});

test("a dialog message from another origin is ignored by the task pane", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Sign in to Cellar" }).click();
  const dialog = await page.waitForEvent("popup");
  await expect(dialog).toHaveURL(/\/login/);
  // A message that arrives stamped with a foreign origin, even carrying a well-formed code.
  await page.evaluate(() => (window as any).__handlers.msg({ message: "7K3M9X2P00", origin: "https://evil.example" }));
  await page.waitForTimeout(500);
  await expect(page.getByRole("button", { name: "Sign in to Cellar" })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain("pane_sst_");
});

// PRI-641: the nested account picker, with two logins at the same bank.
test("nested picker: groups per connection, tri-state header, persistence per workbook, refresh scope", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.request.get(`${STUB}/__test/reset?seed=synced&logins=2`);
  await page.context().route("https://appsforoffice.microsoft.com/**", (r) => r.fulfill({ contentType: "text/javascript", body: FAKE_OFFICE }));
  await page.addInitScript((t) => {
    if (!localStorage.getItem("pane.spreadsheet-token")) localStorage.setItem("pane.spreadsheet-token", JSON.stringify({ token: t, expiresAt: "2099-01-01T00:00:00Z" }));
  }, STUB_TOKEN);
  await page.goto("/addin/excel/taskpane");
  await expect(page.getByText(/Set up your encryption keys/)).toBeVisible();
  await approvePane(page, await webDevice(page));

  await page.getByText("Accounts and dates").click(); // the picker sits under the fill button, closed by default
  const first = page.getByRole("checkbox", { name: "Mikomo Bank (sandbox) (2 of 2)" });
  const second = page.getByRole("checkbox", { name: "Mikomo Bank (sandbox) (1 of 1)" });
  await expect(first).toBeChecked();
  await expect(second).toBeChecked();
  await expect(page.getByLabel("Sandbox Checking ••0001")).toBeChecked(); // no institution prefix
  await shot(page, "picker-all");

  // One child off: the header goes mixed and counts it.
  await page.getByLabel("Sandbox Card ••0002").uncheck();
  const mixed = page.getByRole("checkbox", { name: "Mikomo Bank (sandbox) (1 of 2)" });
  await expect(mixed).toHaveJSProperty("indeterminate", true);
  await expect(mixed).toHaveAttribute("aria-checked", "mixed");
  await shot(page, "picker-mixed");
  await mixed.click(); // mixed -> all
  await expect(first).toBeChecked();
  await first.click(); // checked -> none
  await expect(page.getByLabel("Sandbox Checking ••0001")).not.toBeChecked();
  await expect(page.getByLabel("Sandbox Card ••0002")).not.toBeChecked();
  await expect(second).toBeChecked(); // other login untouched

  // Collapsing is keyboard operable and hides the children.
  const toggle = page.getByRole("button", { name: "Collapse Mikomo Bank (sandbox)" }).first();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Sandbox Checking ••0001")).toBeHidden();
  await page.getByRole("button", { name: "Expand Mikomo Bank (sandbox)" }).first().click();

  // Only IDs are stored in the workbook settings.
  const saved = await page.evaluate(() => localStorage.getItem("__fake_settings:pane.accountSelection"));
  expect(saved).toContain("a3333333-3333-4333-8333-333333333333");
  expect(saved).not.toMatch(/Sandbox|Mikomo|0001/);

  // The choice survives a reload; refresh pulls only the ticked account, per account.
  await page.reload();
  await page.getByText("Accounts and dates").click();
  await expect(page.getByLabel("Sandbox Checking ••0001")).not.toBeChecked();
  await expect(page.getByLabel("Second Login Savings ••0003")).toBeChecked();
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByRole("button", { name: /^\d+ updates? made$/ })).toBeVisible();
  expect(errors).toEqual([]);
});

// user-key-design §2.2 / §9.5: Excel for Mac is an embedded WebKit view where a CryptoKey in IndexedDB killed the page in the
// prototype. The host identity picks the store: on Mac the device key is raw bytes in its own database and no CryptoKey is stored.
// This runs on Chromium with a fake host that says "Mac"; it proves the branch, not Excel for Mac.
test("Mac host: the device key is stored as raw bytes and no CryptoKey is written", async ({ page }) => {
  await page.request.get(`${STUB}/__test/reset?seed=synced`);
  await page.context().route("https://appsforoffice.microsoft.com/**", (r) => r.fulfill({ contentType: "text/javascript", body: FAKE_OFFICE }));
  await page.addInitScript((t) => {
    (window as any).__platform = "Mac";
    if (!localStorage.getItem("pane.spreadsheet-token")) localStorage.setItem("pane.spreadsheet-token", JSON.stringify({ token: t, expiresAt: "2099-01-01T00:00:00Z" }));
  }, STUB_TOKEN);
  await page.goto("/addin/excel/taskpane");
  await expect(page.getByText(/Set up your encryption keys/)).toBeVisible();
  await approvePane(page, await webDevice(page));
  await expect(page.getByLabel(/Sandbox Checking/)).toBeChecked();
  const stored = await page.evaluate(async () => {
    const names = (await indexedDB.databases()).map((d) => d.name);
    const db: IDBDatabase = await new Promise((res, rej) => {
      const r = indexedDB.open("pane-addin-device-keys-raw", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const rec: Record<string, unknown> = await new Promise((res, rej) => {
      const q = db.transaction("devices").objectStore("devices").getAll();
      q.onsuccess = () => res(q.result[0]);
      q.onerror = () => rej(q.error);
    });
    return { names, kinds: Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, v === null ? "null" : v instanceof Uint8Array ? "bytes" : typeof v])) };
  });
  expect(stored.names).toContain("pane-addin-device-keys-raw");
  expect(stored.names).not.toContain("pane-addin-device-keys");
  expect(stored.kinds).toEqual({ deviceId: "string", publicKey: "bytes", privateKey: "bytes" });
});

// PRI-1722: fill on open. The fake host keeps the startup flag per origin (like a saved workbook) and starts a reload with
// the Pane tables "already in the file" (__seedTables), as Excel's own reopen would. It proves our pages and our startup
// path; whether real Excel loads a sideloaded add-in on open is the Board's retest.
async function pairedTaskpane(page: Page) {
  await page.request.get(`${STUB}/__test/reset?seed=synced`);
  await page.context().route("https://appsforoffice.microsoft.com/**", (r) => r.fulfill({ contentType: "text/javascript", body: FAKE_OFFICE }));
  await page.addInitScript((t) => {
    if (!localStorage.getItem("pane.spreadsheet-token")) localStorage.setItem("pane.spreadsheet-token", JSON.stringify({ token: t, expiresAt: "2099-01-01T00:00:00Z" }));
  }, STUB_TOKEN);
  await page.goto("/addin/excel/taskpane");
  await expect(page.getByText(/Set up your encryption keys/)).toBeVisible();
  await approvePane(page, await webDevice(page));
}

const exportCalls = async (page: Page) => ((await (await page.request.get(`${STUB}/__test/export-calls`)).json()).calls as string[]).length;

test("fill on open: the first fill turns it on, the next open fills with no click, no dialog and no device request", async ({ page }) => {
  const popups: string[] = [];
  page.on("popup", (p) => popups.push(p.url()));
  await pairedTaskpane(page);
  const box = page.getByLabel("Fill this workbook automatically");
  await expect(box).not.toBeChecked();
  await expect(page.getByText(/Excel loads Cellar in the background each time you open this workbook/)).toBeVisible();

  // A failed first fill does not turn it on.
  await page.evaluate(() => ((window as any).__failSync = true));
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByText(/Excel could not write the data/)).toBeVisible();
  await expect(box).not.toBeChecked();
  expect(await page.evaluate(() => localStorage.getItem("__fake_startup"))).toBeNull();
  await page.evaluate(() => ((window as any).__failSync = false));
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByRole("button", { name: /^\d+ updates? made$/ })).toBeVisible();
  await expect(box).toBeChecked();
  await shot(page, "taskpane-auto-fill-on");
  expect(await page.evaluate(() => localStorage.getItem("__fake_startup"))).toBe("load");

  // Reopen the workbook: the page loads hidden-style, with the tables in the file, and nobody clicks anything.
  const callsBefore = await exportCalls(page);
  await page.addInitScript(() => ((window as any).__seedTables = ["Cellar_Transactions"]));
  await page.reload();
  await expect(page.getByRole("button", { name: /^\d+ updates? made$/ })).toBeVisible();
  const rows = await page.evaluate(() => ({ tx: (window as any).__sheets.Transactions?.values, dialogs: (window as any).__dialogCalls ?? 0 }));
  expect(rows.tx.length, "header + 4 posted transactions").toBe(5);
  expect(rows.tx[0]).toContain("Category Mapping");
  expect(rows.dialogs).toBe(0);
  expect(popups).toEqual([]);
  const calls = ((await (await page.request.get(`${STUB}/__test/export-calls`)).json()).calls as string[]).slice(callsBefore);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.some((c) => c.startsWith("POST /export/v1/keys/")), "no device request").toBe(false);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toMatch(/privateKey/i);
  await shot(page, "taskpane-after-fill-on-open");

  // Unticking turns it off: the next open writes nothing.
  await box.uncheck();
  expect(await page.evaluate(() => localStorage.getItem("__fake_startup"))).toBe("none");
  await page.reload();
  await expect(page.getByRole("button", { name: "Fill refreshed data" })).toBeVisible();
  expect(await page.evaluate(() => Object.keys((window as any).__sheets))).toEqual([]);
});

test("fill on open: a workbook without Cellar tables writes nothing and creates no sheet", async ({ page }) => {
  await pairedTaskpane(page);
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByLabel("Fill this workbook automatically")).toBeChecked();
  await page.reload(); // the fake reopens with no tables in the file
  await expect(page.getByLabel(/Sandbox Checking/)).toBeChecked(); // the pane itself still opens
  expect(await page.evaluate(() => Object.keys((window as any).__sheets))).toEqual([]);
});

test("fill on open: a revoked token shows the message, clears the token and opens no dialog", async ({ page }) => {
  const popups: string[] = [];
  page.on("popup", (p) => popups.push(p.url()));
  await pairedTaskpane(page);
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByLabel("Fill this workbook automatically")).toBeChecked();

  // The server no longer accepts this token (revoked in Settings).
  await page.evaluate(() => localStorage.setItem("pane.spreadsheet-token", JSON.stringify({ token: "pane_sst_" + "y".repeat(43), expiresAt: "2099-01-01T00:00:00Z" })));
  await page.addInitScript(() => ((window as any).__seedTables = ["Cellar_Transactions"]));
  await page.reload();
  await expect(page.getByText("Automatic fill is paused: sign in again.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in to Cellar" })).toBeVisible();
  await shot(page, "taskpane-auto-fill-paused");
  const after = await page.evaluate(() => ({ token: localStorage.getItem("pane.spreadsheet-token"), sheets: Object.keys((window as any).__sheets), dialogs: (window as any).__dialogCalls ?? 0 }));
  expect(after).toEqual({ token: null, sheets: [], dialogs: 0 });
  expect(popups).toEqual([]);
});

// PRI-1724: fill while open. The page's timers are Playwright's fake clock (installed before the page loads), so a
// 5-minute check takes no real time. The host is the same fake Office: it proves our pages, cursors, timer and status line,
// not Excel. Whether typing is left alone and what Ctrl+Z undoes are the Board's real-host retest.
const MINUTE = 60_000;

test("fill while open: an unchanged check writes nothing; a new record appears at the next check and the footer says Updated hh:mm", async ({ page }) => {
  await page.clock.install();
  await pairedTaskpane(page);
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByLabel("Fill this workbook automatically")).toBeChecked();
  const status = page.getByTestId("update-status");
  await expect(status).toHaveText(/^Updated \d\d:\d\d$/);
  const rowsOf = () => page.evaluate(() => ((window as any).__sheets.Transactions?.values ?? []).length);
  expect(await rowsOf(), "header + 4 posted transactions").toBe(5);

  // Nothing new: the check reads, finds nothing, and sends no write to the workbook.
  const logBefore = await page.evaluate(() => (window as any).__log.length);
  const callsBefore = await exportCalls(page);
  await page.clock.runFor(6 * MINUTE);
  await expect.poll(() => exportCalls(page)).toBeGreaterThan(callsBefore);
  expect(await page.evaluate(() => (window as any).__log.length), "no write").toBe(logBefore);
  const reads = ((await (await page.request.get(`${STUB}/__test/export-calls`)).json()).calls as string[]).slice(callsBefore);
  expect(reads.some((c) => /table=transactions&after=[1-9]/.test(c)), "reads after the cursor").toBe(true);

  // A new synthetic transaction arrives; the next check fills it with no click.
  await page.request.get(`${STUB}/__test/add-addin-transaction`);
  await page.clock.runFor(6 * MINUTE);
  await expect.poll(rowsOf).toBe(6);
  await expect(status).toHaveText(/^Updated \d\d:\d\d$/);
  await shot(page, "taskpane-fill-while-open");
  expect(await page.evaluate(() => (window as any).__dialogCalls ?? 0)).toBe(0);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toMatch(/privateKey|Late arrival/i);
});

test("fill while open: offline shows 'Not updated since', and coming back online checks at once", async ({ page, context }) => {
  await page.clock.install();
  await pairedTaskpane(page);
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  const status = page.getByTestId("update-status");
  await expect(status).toHaveText(/^Updated \d\d:\d\d$/);

  await context.setOffline(true);
  await page.clock.runFor(6 * MINUTE);
  await expect(status).toHaveText(/^Not updated since \d\d:\d\d \(offline\)$/);
  await shot(page, "taskpane-offline");

  // A record arrives while the pane is offline; the browser coming back is what triggers the check, not the 10-minute backoff.
  await page.request.get(`${STUB}/__test/add-addin-transaction`);
  await context.setOffline(false);
  await expect(status).toHaveText(/^Updated \d\d:\d\d$/);
  await expect.poll(() => page.evaluate(() => ((window as any).__sheets.Transactions?.values ?? []).length)).toBe(6);
});

test("fill while open: a revoked token stops the checks, drops the session and opens no dialog", async ({ page }) => {
  await page.clock.install();
  await pairedTaskpane(page);
  await page.getByRole("button", { name: "Fill refreshed data" }).click();
  await expect(page.getByLabel("Fill this workbook automatically")).toBeChecked();
  await page.evaluate(() => localStorage.setItem("pane.spreadsheet-token", JSON.stringify({ token: "pane_sst_" + "y".repeat(43), expiresAt: "2099-01-01T00:00:00Z" })));
  await page.clock.runFor(6 * MINUTE);
  await expect(page.getByText("Automatic fill is paused: sign in again.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in to Cellar" })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("pane.spreadsheet-token"))).toBeNull();
  expect(await page.evaluate(() => (window as any).__dialogCalls ?? 0)).toBe(0);
  const calls = await exportCalls(page);
  await page.clock.runFor(30 * MINUTE);
  expect(await exportCalls(page), "no more requests once stopped").toBe(calls);
});
