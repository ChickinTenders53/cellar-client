"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  INVESTMENT_TRANSACTIONS_NOTE,
  READY,
  fillLabel,
  fillReducer,
  headerLines,
  ApiError,
  CONNECT_PATH,
  acceptDialogMessage,
  checkRequirements,
  clearToken,
  createClient,
  createSealedClient,
  groupAccounts,
  loadToken,
  loadWorkbookSelection,
  reconcileSelection,
  saveWorkbookSelection,
  toStored,
  saveToken,
  type ApiFailure,
  type ConnectionsSummary,
  type PickerGroup,
  type WriteCounts,
} from "@pane/excel-addin";
import { AccountPicker } from "./account-picker";
import { PaneFooter } from "./pane-footer";
import { logout, logoutNotice } from "@/lib/addin/logout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FILE_COPY_NOTE } from "@/lib/spreadsheet-messages";
import { waitForOffice } from "./office-types";
import type { Unlocked } from "@pane/unseal";
import { deviceStoreFor, forcesWrappedStore, usesRawKeyStorage } from "@/lib/addin/device";
import { AddinKeyError, awaitApproval, unlockAddin } from "@/lib/addin/unlock";
import { PANE_SHEET_NAMES, fill as runPipeline, hasPaneTables, loadSealedAccounts, createFillRunner, writeWith, type ExcelRun, type FillResult } from "@/lib/addin/fill-engine";
import { createCursors } from "@/lib/addin/check-cursors";
import { fillAndAdvance, runCheck } from "@/lib/addin/auto-check";
import { createAutoWatch, statusLine, type StopReason, type WatchStatus } from "@/lib/addin/auto-watch";
import { WriteDeferred, automaticRun, createActivity, createSheetWatcher, gatedWriter, type Clock, type ExcelRunWithOptions, type Preempt } from "@/lib/addin/idle-gate";
import { autoFill, type PauseReason } from "@/lib/addin/auto-fill";
import { expiryWarning, readStartupBehavior, supportsStartupBehavior, writeStartupBehavior } from "@/lib/addin/startup-flag";

const VERSION = "0.1.0";

const FAILURE_COPY: Record<ApiFailure, string> = {
  invalid_token: "Cellar no longer accepts this connection. Sign in again.",
  rate_limited: "Cellar is rate limiting this connection. Wait a minute, then try again.",
  range_too_large: "That is too much data for one refresh. Choose a shorter date range or fewer accounts.",
  update_required: "This version of the add-in is out of date. Update it, then try again.",
  token_limit: "You already have 10 active spreadsheet connections. Revoke one in Cellar under Settings, then sign in again.",
  invalid_code: "That sign-in expired or was already used. Try again.",
  // Only reached before the workbook is touched: a failed write gets writeFailureCopy instead.
  unavailable: "Cellar could not complete that. Nothing was changed. Try again in a moment.",
  network: "Could not reach Cellar. Check your connection and try again.",
  device_exists: "This connection already has a device that this workbook has no key for. Sign out, sign in again, then approve the new device.",
  key_gone: "This device was rejected, expired or revoked. Refresh to request approval again.",
  bad_response: "Cellar sent data this add-in could not read. Nothing was changed. Update the add-in or try again.",
};

const KEYS_COPY = {
  no_key: "Set up your encryption keys in the Cellar web app first. Until then there is nothing sealed to open.",
  tenant_mismatch: "The keys on this device do not belong to your Cellar account. Nothing was opened. Sign out and sign in again.",
  device_lost: "This connection already has a device, but this workbook no longer holds its key. Sign out, sign in again, then approve the new device in Cellar.",
  request_gone: "This approval request was rejected or expired. Press Check again to request a new one.",
} as const;

// Fill on open (PRI-1722) stops without a dialog, a prompt or a new device request. This is what the pane says the next time it is opened.
const PAUSED_SIGN_IN = "Automatic fill is paused: sign in again.";
const PAUSED_ENROL = "This Excel needs approving again. Press Check again to ask for approval.";
const AUTO_EXPLAIN = "When this is on, Excel loads Cellar in the background each time you open this workbook and fills new data, with no click. Turn it off to fill by hand.";

type Phase = "loading" | "unsupported" | "signed-out" | "waiting" | "signed-in";

export function Taskpane() {
  const origin = useRef("");
  const client = useMemo(() => (typeof window === "undefined" ? null : createClient(window.location.origin, VERSION)), []);
  const [phase, setPhase] = useState<Phase>("loading");
  const [notice, setNotice] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [wrappedTest, setWrappedTest] = useState(false);
  const [accounts, setAccounts] = useState<PickerGroup[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [fill, dispatchFill] = useReducer(fillReducer, READY);
  // The header counts, exactly as the server sent them. null (not loaded, error, 401, signed out) shows no count.
  const [summary, setSummary] = useState<ConnectionsSummary | null>(null);
  const [safety, setSafety] = useState<string[]>([]);
  // The pending device the pane is waiting on, watched until the user decides on it (PRI-1563).
  const [pendingId, setPendingId] = useState<string | null>(null);
  // The opened keys live in memory only, for as long as this pane is open.
  const unlockedRef = useRef<Unlocked | null>(null);
  const sealedClient = useMemo(() => (typeof window === "undefined" ? null : createSealedClient(window.location.origin, VERSION)), []);
  // Fill on open (PRI-1722). `autoSupported` is false on Mac and on hosts without SharedRuntime: they keep the manual button.
  const [autoSupported, setAutoSupported] = useState(false);
  const [autoOn, setAutoOn] = useState(false);
  const [expiry, setExpiry] = useState<string | null>(null);
  // The button and fill on open share this one: a click during an automatic fill joins it instead of starting another.
  // Fill while open (PRI-1724). The cursors live in this runtime's memory only; every fill that finishes writing moves them.
  const cursors = useMemo(() => createCursors(), []);
  const activity = useMemo(() => createActivity(Date.now), []);
  const clock = useMemo<Clock>(() => ({ now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }), []);
  const [watchStatus, setWatchStatus] = useState<WatchStatus>({ kind: "idle" });
  const watchRef = useRef<ReturnType<typeof createAutoWatch> | null>(null);
  const watchSheetsRef = useRef<(() => Promise<void>) | null>(null);
  // `auto` is the interval's fill: the idle-gated writer, `delayForCellEdit`, and only the rows that changed.
  const runner = useMemo(
    () =>
      createFillRunner((preempt: Preempt | undefined, token: string, unlocked: Unlocked, previous: Parameters<typeof runPipeline>[1]["previous"], from: string, to: string) => {
        const excel = window.Excel!;
        const auto = preempt !== undefined;
        const write = auto
          ? gatedWriter(writeWith(automaticRun(excel as unknown as { run: ExcelRunWithOptions }, { mergeUndoGroup: window.Office?.context.requirements.isSetSupported("ExcelApi", "1.20") === true })), { clock, activity, preempt })
          : writeWith(excel.run as ExcelRun);
        return fillAndAdvance(cursors, sealedClient!, (tracked) => runPipeline({ sealed: tracked, token, unlocked, write, skipUnchanged: auto }, { previous, from, to }));
      }),
    [sealedClient, cursors, clock, activity],
  );

  const fail = useCallback((e: unknown) => {
    // The idle gate gave up or was preempted: nothing failed, and the next fill writes.
    if (e instanceof WriteDeferred) return;
    if (e instanceof AddinKeyError) {
      unlockedRef.current = null;
      watchRef.current?.stop();
      cursors.reset();
      return setNotice({ kind: "error", text: KEYS_COPY[e.code] });
    }
    const failure: ApiFailure = e instanceof ApiError ? e.failure : "unavailable";
    if (failure === "invalid_token") {
      clearToken(localStorage);
      unlockedRef.current = null;
      watchRef.current?.stop();
      cursors.reset();
      setSummary(null);
      setPhase("signed-out");
      setAccounts(null);
    }
    setNotice({ kind: "error", text: FAILURE_COPY[failure] });
  }, [cursors]);

  const loadSummary = useCallback(async (token: string) => setSummary((await client?.connectionsSummary(token)) ?? null), [client]);

  const loadAccounts = useCallback(async (opts: { enrol?: boolean } = {}) => {
    const stored = loadToken(localStorage);
    if (!stored || !client || !sealedClient) return setPhase("signed-out");
    setPhase("signed-in");
    void loadSummary(stored.token);
    try {
      const store = deviceStoreFor(window.Office?.context?.diagnostics?.platform, window.location.search);
      const key = await unlockAddin(sealedClient, store, stored.token, { enrol: opts.enrol ?? true });
      if (key.kind === "needs_enrol") {
        setPhase("waiting");
        setSafety([]);
        setPendingId(null);
        return setNotice({ kind: "info", text: PAUSED_ENROL });
      }
      if (key.kind === "no_key") {
        setPhase("waiting");
        setSafety([]);
        setPendingId(null);
        return setNotice({ kind: "info", text: KEYS_COPY.no_key });
      }
      if (key.kind === "pending") {
        setPhase("waiting");
        setSafety(key.safetyCode);
        setPendingId(key.deviceId);
        return setNotice(null);
      }
      unlockedRef.current = key.unlocked;
      setNotice(null);
      const { accounts: rows, failed } = await loadSealedAccounts(sealedClient, stored.token, key.unlocked);
      const ids = rows.map((r) => String(r.id));
      // Per workbook: unticked accounts stay unticked, accounts not seen before are ticked.
      const next = reconcileSelection(window.Office ? loadWorkbookSelection(window.Office) : null, ids);
      setAccounts(groupAccounts(rows));
      setSelected(next);
      if (window.Office) saveWorkbookSelection(window.Office, toStored(next, ids));
      if (failed > 0) setNotice({ kind: "error", text: `${failed} records could not be opened and were skipped.` });
    } catch (e) {
      fail(e);
    }
  }, [client, sealedClient, fail, loadSummary]);

  /** Applies a finished fill to the pane: the accounts and choice it saw, the notice, and the button's label. Returns the counts, or null. */
  const applyFill = useCallback((result: FillResult): WriteCounts[] | null => {
    setAccounts(groupAccounts(result.accounts));
    setSelected(result.selected);
    if (!result.ok) {
      setNotice({ kind: "error", text: result.notice });
      return null;
    }
    if (result.skipped > 0) setNotice({ kind: "error", text: `${result.skipped} records could not be opened and were skipped.` });
    return result.counts;
  }, []);

  const showPaused = useCallback(
    (p: PauseReason) => {
      unlockedRef.current = null;
      if (p.reason === "sign_in") {
        setPhase("signed-out");
        setSummary(null);
        return setNotice({ kind: "info", text: PAUSED_SIGN_IN });
      }
      setPhase("waiting");
      setSafety(p.reason === "pending" ? p.safetyCode : []);
      setPendingId(p.reason === "pending" ? p.deviceId : null);
      if (p.reason === "needs_enrol") return setNotice({ kind: "info", text: PAUSED_ENROL });
      if (p.reason === "pending") return setNotice(null);
      if (p.reason === "key_error") return setNotice({ kind: "error", text: KEYS_COPY[p.code] });
      setNotice({ kind: "error", text: `Automatic fill did not run. ${FAILURE_COPY[p.failure]}` });
    },
    [],
  );

  /** Applies a finished automatic fill to the pane, as the button does. */
  const showAutoResult = useCallback(
    (r: Awaited<ReturnType<typeof runCheck>>) => {
      if (r.kind === "filled") {
        dispatchFill({ type: "click" });
        dispatchFill({ type: "done", counts: applyFill(r.result) ?? [] });
      } else if (r.kind === "held" || r.kind === "write_failed") applyFill(r.result);
    },
    [applyFill],
  );

  /** Starts (or, if it is already running, notes a fill into) the 5-minute check. Only where automatic fill is on and supported. */
  const watch = useCallback(
    (at: number) => {
      const office = window.Office;
      if (!office || !sealedClient || !window.Excel) return;
      void (watchSheetsRef.current ??= createSheetWatcher(window.Excel.run as ExcelRun, activity, PANE_SHEET_NAMES))();
      if (watchRef.current?.isActive()) return watchRef.current.noteFill(at);
      watchRef.current ??= createAutoWatch({
        timers: { now: Date.now, setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: (h) => window.clearTimeout(h as number) },
        random: Math.random,
        runCheck: async () => {
          const token = () => loadToken(localStorage)?.token ?? null;
          const r = await runCheck({
            token,
            unlocked: () => unlockedRef.current,
            hasNew: () => cursors.hasNew(sealedClient, token()!),
            fill: () => runner.auto(token()!, unlockedRef.current!, loadWorkbookSelection(office), "", ""),
          });
          showAutoResult(r);
          if (r.kind === "filled") void watchSheetsRef.current?.();
          return r;
        },
        onOnline: (cb) => {
          window.addEventListener("online", cb);
          return () => window.removeEventListener("online", cb);
        },
        // The opened keyring is dropped from memory, and a dead device's key is forgotten, as a manual fill does.
        onStop: (reason: StopReason) => {
          const tenant = unlockedRef.current?.tenant;
          unlockedRef.current = null;
          cursors.reset();
          if (reason === "sign_in") {
            clearToken(localStorage);
            setSummary(null);
            setPhase("signed-out");
            return setNotice({ kind: "info", text: PAUSED_SIGN_IN });
          }
          if (reason === "key_gone" && tenant) void deviceStoreFor(office.context.diagnostics?.platform, window.location.search).forget(tenant);
          setNotice({ kind: "error", text: reason === "key_gone" ? FAILURE_COPY.key_gone : KEYS_COPY.tenant_mismatch });
        },
        onStatus: (s) => {
          setWatchStatus(s);
          if (s.kind === "paused") setNotice({ kind: "error", text: s.message });
        },
      });
      watchRef.current.start(at);
    },
    [sealedClient, activity, cursors, runner, showAutoResult],
  );

  useEffect(() => () => watchRef.current?.stop(), []);

  /**
   * Runs once when the page loads. With "Fill this workbook automatically" on, Excel loads this page in the background
   * when the workbook opens, and this fills with no click, no dialog and no device request. Otherwise it is the pane
   * the user opened, as before.
   */
  const start = useCallback(
    async (office: NonNullable<Window["Office"]>) => {
      const platform = office.context.diagnostics?.platform;
      setAutoSupported(supportsStartupBehavior(office) && !usesRawKeyStorage(platform));
      if (!client || !sealedClient || !window.Excel) return void loadAccounts();
      setBusy(true);
      dispatchFill({ type: "click" });
      let counts: WriteCounts[] | null = null;
      try {
        const run = window.Excel.run as ExcelRun;
        const outcome = await autoFill({
          platform,
          startupBehavior: () => readStartupBehavior(office),
          hasPaneTables: () => hasPaneTables(run),
          loadToken: () => loadToken(localStorage),
          clearToken: () => clearToken(localStorage),
          sealed: sealedClient,
          store: deviceStoreFor(platform, window.location.search),
          fill: (token, unlocked) => runner.manual(token, unlocked, loadWorkbookSelection(office), "", ""),
        });
        if (outcome.kind === "skipped") {
          // A workbook with the flag set never enrols on its own: that needs a click.
          dispatchFill({ type: "failed" });
          setAutoOn(outcome.reason !== "flag_off" && outcome.reason !== "mac");
          return await loadAccounts({ enrol: outcome.reason === "flag_off" });
        }
        setAutoOn(true);
        if (outcome.kind === "paused") return showPaused(outcome);
        setPhase("signed-in");
        unlockedRef.current = outcome.unlocked;
        void loadSummary(outcome.token);
        counts = applyFill(outcome.result);
        if (counts) watch(Date.now());
      } catch (e) {
        fail(e);
      } finally {
        dispatchFill(counts ? { type: "done", counts } : { type: "failed" });
        setBusy(false);
      }
    },
    [client, sealedClient, loadAccounts, loadSummary, runner, applyFill, showPaused, fail, watch],
  );

  useEffect(() => {
    origin.current = window.location.origin;
    setWrappedTest(forcesWrappedStore(window.location.search));
    void waitForOffice().then((office) => {
      if (!office) return setPhase("unsupported");
      void office.onReady(() => {
        const check = checkRequirements(office.context.requirements);
        if (!check.ok) {
          setNotice({ kind: "error", text: check.message });
          return setPhase("unsupported");
        }
        void start(office);
      });
    });
  }, [start]);

  // Board choice B: the pane never opens by itself; it warns from 7 days before the fixed sign-in expiry instead.
  useEffect(() => {
    const stored = autoOn && phase === "signed-in" ? loadToken(localStorage) : null;
    setExpiry(stored ? expiryWarning(stored.expiresAt, Date.now()) : null);
  }, [autoOn, phase]);

  // While the safety code is showing, watch this token's device status (metadata only) and carry on once the user
  // approves on the website. Approval itself, and the grant it seals, still happen only on the unlocked device.
  useEffect(() => {
    if (phase !== "waiting" || pendingId === null || !sealedClient) return;
    const stored = loadToken(localStorage);
    if (!stored) return;
    const stop = new AbortController();
    awaitApproval(sealedClient, stored.token, pendingId, { signal: stop.signal }).then(
      (outcome) => {
        if (stop.signal.aborted) return;
        if (outcome === "approved") return void loadAccounts();
        if (outcome !== "gone") return;
        // The old words no longer pair anything, so they are not left on screen to be compared.
        setSafety([]);
        setPendingId(null);
        setNotice({ kind: "error", text: KEYS_COPY.request_gone });
      },
      (e) => {
        if (!stop.signal.aborted) fail(e);
      },
    );
    return () => stop.abort();
  }, [phase, pendingId, sealedClient, loadAccounts, fail]);

  function signIn() {
    const office = window.Office!;
    setNotice(null);
    // A top-level dialog on our origin: the session cookie is first-party there, and not in this frame (§20.4).
    office.context.ui.displayDialogAsync(origin.current + CONNECT_PATH, { height: 60, width: 30, displayInIframe: false }, (result) => {
      if (result.status !== office.AsyncResultStatus.Succeeded) return setNotice({ kind: "error", text: "Could not open the sign-in window. Allow pop-ups for Excel, then try again." });
      const dialog = result.value;
      dialog.addEventHandler(office.EventType.DialogMessageReceived, async (arg: { message?: unknown; origin?: unknown }) => {
        const code = acceptDialogMessage(arg, origin.current);
        if (code === null) return; // wrong origin or not a code: ignored, and the dialog stays open
        dialog.close();
        setBusy(true);
        try {
          const old = loadToken(localStorage);
          if (old) await client!.revoke(old.token); // one token per device (§20.3)
          const issued = await client!.exchange(code);
          saveToken(localStorage, issued);
          await loadAccounts();
        } catch (e) {
          fail(e);
        } finally {
          setBusy(false);
        }
      });
      dialog.addEventHandler(office.EventType.DialogEventReceived, () => undefined); // closed by the user: nothing to do
    });
  }

  async function signOut() {
    setBusy(true);
    const stored = loadToken(localStorage);
    const result = await logout({
      revoke: async () => {
        if (stored && client && !(await client.revoke(stored.token))) throw new ApiError("network");
      },
      clearToken: () => clearToken(localStorage),
      forgetDevices: () => deviceStoreFor(window.Office?.context?.diagnostics?.platform, window.location.search).forgetAll(),
      clearSession: () => {
        unlockedRef.current = null;
        watchRef.current?.stop();
        cursors.reset();
        setWatchStatus({ kind: "idle" });
        setSummary(null);
        setAccounts(null);
        setSelected(new Set());
        setSafety([]);
        setPendingId(null);
        dispatchFill({ type: "failed" });
      },
    });
    setPhase("signed-out");
    setNotice({ kind: result.cleared ? "info" : "error", text: logoutNotice(result) });
    setBusy(false);
  }

  async function refresh() {
    const stored = loadToken(localStorage);
    if (!stored || !client || !accounts || !window.Excel) return;
    if (selected.size === 0) return setNotice({ kind: "error", text: "Choose at least one account." });
    if (from && to && from > to) return setNotice({ kind: "error", text: "The start date must be on or before the end date." });
    setBusy(true);
    setNotice(null);
    dispatchFill({ type: "click" });
    let counts: WriteCounts[] | null = null;
    try {
      const unlocked = unlockedRef.current;
      if (!unlocked || !sealedClient) return await loadAccounts();
      void loadSummary(stored.token);
      // "First" is read before the fill creates the tables: automatic fill is offered on by default after a workbook's first fill only.
      const first = autoSupported && !autoOn && !(await hasPaneTables(window.Excel.run as ExcelRun).catch(() => true));
      const result = await runner.manual(stored.token, unlocked, toStored(selected, accounts.flatMap((g) => g.accounts.map((a) => a.id))), from, to);
      counts = applyFill(result);
      if (counts && first && window.Office && (await writeStartupBehavior(window.Office, true))) setAutoOn(true);
      if (counts && autoSupported && (autoOn || first)) watch(Date.now());
    } catch (e) {
      fail(e);
    } finally {
      // Every early return above leaves `counts` null: the button goes back to its first label, never to a count.
      dispatchFill(counts ? { type: "done", counts } : { type: "failed" });
      setBusy(false);
    }
  }

  async function toggleAuto(on: boolean) {
    if (!window.Office || !(await writeStartupBehavior(window.Office, on))) return setNotice({ kind: "error", text: "Excel could not change this setting. Try again." });
    setAutoOn(on);
    // On: the checks start after a fill this session (they need the opened keys). Off: the interval stops.
    if (!on) {
      watchRef.current?.stop();
      setWatchStatus({ kind: "idle" });
    } else if (cursors.ready() && unlockedRef.current) watch(Date.now());
  }

  function choose(next: Set<string>) {
    setSelected(next);
    if (window.Office && accounts) saveWorkbookSelection(window.Office, toStored(next, accounts.flatMap((g) => g.accounts.map((a) => a.id))));
  }

  return (
    <div className="flex min-h-screen flex-col gap-4 text-sm">
      <h1 className="sr-only">Cellar for Excel</h1>
      {/* Header block: the server's counts, each linking to the web app's /connections page. Nothing is rendered until the server supplies real numbers. */}
      {phase === "signed-in" && summary && (
        <ul aria-label="Connection summary" data-testid="pane-header" className="space-y-1">
          {headerLines(summary).map((l) => (
            <li key={l.key}>
              {/* A plain anchor to a new tab: /connections is a page of the web app, not a screen of this pane. */}
              <a href="/connections" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
                {l.text}
              </a>
            </li>
          ))}
        </ul>
      )}
      <div className="flex-1 space-y-4">
        {wrappedTest && (
          <p data-testid="keystore-test" className="rounded-md border p-2 text-xs">
            Key store test: this pane keeps its device key in the wrapped store (non-extractable CryptoKey in IndexedDB).
          </p>
        )}
        <div aria-live="polite" role="status">
          {notice && (
            <p role={notice.kind === "error" ? "alert" : undefined} className={notice.kind === "error" ? "rounded-md border border-destructive p-3 text-destructive" : "rounded-md border p-3"}>
              {notice.text}
            </p>
          )}
        </div>

        {phase === "loading" && <p>Loading…</p>}

        {phase === "unsupported" && !notice && <p>Open this add-in from Excel.</p>}

        {phase === "signed-out" && (
          <div className="space-y-3">
            <p>Sign in to Cellar to read your accounts and transactions into this workbook.</p>
            <Button onClick={signIn} disabled={busy} className="w-full">
              Sign in to Cellar
            </Button>
          </div>
        )}

        {phase === "waiting" && (
          <div className="space-y-3">
            {safety.length > 0 && (
              <>
                <p>This workbook is waiting for approval. In Cellar on a device that is already unlocked, open Keys and compare these words with the ones shown there. Approve only if they match. This pane carries on by itself once you approve.</p>
                <ol aria-label="Safety code" data-testid="safety-code" className="grid grid-cols-2 gap-1 rounded-md border p-3 text-base font-semibold">
                  {safety.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ol>
              </>
            )}
            <Button onClick={() => void loadAccounts()} disabled={busy} className="w-full">
              Check again
            </Button>
          </div>
        )}

        {phase === "signed-in" &&
          (accounts === null ? (
            <p>Loading accounts…</p>
          ) : accounts.length === 0 ? (
            <p>No accounts yet. Connect a bank in Cellar, then fill again.</p>
          ) : (
            <div className="space-y-4">
              <Button onClick={refresh} disabled={busy} className="w-full" aria-live="polite">
                {fillLabel(fill)}
              </Button>
              <details className="rounded-md border p-3">
                <summary className="cursor-pointer font-medium">Accounts and dates</summary>
                <div className="mt-3 space-y-4">
                  <AccountPicker groups={accounts} selected={selected} onChange={choose} />
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label htmlFor="from">From (optional)</Label>
                      <Input id="from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="to">To (optional)</Label>
                      <Input id="to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
                    </div>
                  </div>
                </div>
              </details>
              {autoSupported && (
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <input id="auto-fill" type="checkbox" checked={autoOn} disabled={busy} onChange={(e) => void toggleAuto(e.target.checked)} aria-describedby="auto-fill-help" className="size-4" />
                    <Label htmlFor="auto-fill">Fill this workbook automatically</Label>
                  </div>
                  <p id="auto-fill-help" className="text-muted-foreground">
                    {AUTO_EXPLAIN}
                  </p>
                  {expiry && (
                    <p role="alert" data-testid="expiry-warning" className="rounded-md border p-2">
                      {expiry}
                    </p>
                  )}
                </div>
              )}
              <p className="text-muted-foreground">Sheets: Accounts, Balance History, Transactions, Investment Transactions, Holdings, Tax Lots.</p>
              <p className="text-muted-foreground">{INVESTMENT_TRANSACTIONS_NOTE}</p>
              <p className="text-muted-foreground">{FILE_COPY_NOTE}</p>
            </div>
          ))}
      </div>
      {phase !== "loading" && phase !== "unsupported" && phase !== "signed-out" && <PaneFooter onLogout={() => void signOut()} disabled={busy} status={statusLine(watchStatus)} />}
    </div>
  );
}
