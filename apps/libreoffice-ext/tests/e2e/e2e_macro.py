"""Runs inside soffice as a Python script macro (PRI-959). Drives the installed extension's own code against the host
mock with real Calc, the real libsodium and the committed TypeScript-sealed vectors. The one injected piece is a
dict-backed keychain, handed to the controller by this harness; nothing in the shipped .oxt can be switched to it.
Writes $PANE_WORK/report.json; never prints a token or a row beyond the synthetic sample."""

import json
import os
import sys
import traceback
import urllib.error
import urllib.request


def run(*args):
    work = os.environ["PANE_WORK"]
    report = {"ok": False}
    ctx = XSCRIPTCONTEXT.getComponentContext()  # noqa: F821  (provided by LibreOffice)
    try:
        report.update(scenario(ctx, work))
        report["ok"] = True
    except BaseException:
        report["trace"] = traceback.format_exc()[-4000:]
    finally:
        with open(os.path.join(work, "report.json"), "w") as f:
            json.dump(report, f)
        ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx).terminate()


class MemoryKeychain:
    """Stands in for the OS keychain, for this run only. Same three functions as pane_ext.keychain."""

    def __init__(self):
        self.items = {}

    def put(self, origin, tenant, secret):
        self.items[(origin, tenant)] = bytes(secret)

    def get(self, origin, tenant):
        return self.items.get((origin, tenant))

    def delete(self, origin, tenant):
        self.items.pop((origin, tenant), None)


# Synthetic. Long on purpose: LibreOffice 24.2 and 26.8 threw an internal std::out_of_range from addPersistent
# with a 20-character master password.
MASTER_PASSWORD = "a-much-longer-test-master-password-0123456789"


def master_password_handler(password):
    """Answers LibreOffice's master-password request the way a user typing one into the dialog would."""
    import unohelper
    from com.sun.star.task import XInteractionHandler

    class Handler(unohelper.Base, XInteractionHandler):
        def handle(self, request):
            conts = request.getContinuations()
            for cont in conts:
                if hasattr(cont, "setPassword"):
                    cont.setPassword(password)
                    cont.select()
                    return
            conts[0].select()

    return Handler()


def scenario(ctx, work):
    import uno

    sys.path.insert(0, os.environ["PANE_TESTS"])
    sys.path.insert(0, os.path.join(os.environ["PANE_TESTS"], "e2e"))
    ext_dir = os.environ.get("PANE_EXT")
    if ext_dir is None:
        pip = ctx.getValueByName("/singletons/com.sun.star.deployment.PackageInformationProvider")
        ext_dir = uno.fileUrlToSystemPath(pip.getPackageLocation("com.privatefinance.pane"))

    from host_mock import DEVICE_ID, PAIR_CODE, HostMock
    from support import FakePasswords, FakeUi, TestPki
    from vectors import DEVICE_SCALAR, SEALED, TENANT

    # support.py puts the source tree on sys.path; the installed extension must win, so pane_ext (and its vendor/)
    # come from the .oxt and not from src/. Nothing imports pane_ext before this line.
    sys.path.insert(0, ext_dir)
    assert "pane_ext" not in sys.modules

    from pane_ext import VERSION, sodium
    from pane_ext.api import Client
    from pane_ext.controller import Controller
    from pane_ext.cursor import DocumentCursors
    from pane_ext.device import Enrolment, _encode
    from pane_ext.model import TRANSACTION_COLUMNS
    from pane_ext.store import TokenStore, UnoPasswords
    from pane_ext.tlsctx import bundle_path, make_context
    from pane_ext.unseal import KeyPair
    from pane_ext.wiring import calc_cursors, calc_selection, calc_writer
    import pane_ext

    assert os.path.realpath(pane_ext.__file__).startswith(os.path.realpath(ext_dir)), pane_ext.__file__

    report = {"python": sys.version.split()[0]}
    smgr = ctx.ServiceManager
    if not os.environ.get("PANE_EXT"):
        job = smgr.createInstanceWithContext("com.privatefinance.pane.Job", ctx)
        assert job.supportsService("com.privatefinance.pane.Job")
        report["registered_service"] = job.getImplementationName()

    pki = TestPki(os.path.join(work, "pki"))  # the orchestrator made the directory; the CA is also in SSL_CERT_FILE
    directory = os.path.join(work, "state")
    os.makedirs(directory, exist_ok=True)
    keychain = MemoryKeychain()
    desktop = smgr.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
    doc = desktop.loadComponentFromURL("private:factory/scalc", "_blank", 0, ())
    try:
        with HostMock(pki) as mock:
            origin = mock.origin
            if os.environ.get("PANE_FAKE_PASSWORDS"):
                passwords = FakePasswords(master=True)
            else:
                passwords = UnoPasswords(ctx, handler=master_password_handler(MASTER_PASSWORD))
            store = TokenStore(passwords, directory)

            def controller_for(ui, sleep=None):
                def client_for(o):
                    return Client(o, VERSION, make_context(bundle_path(ext_dir)))

                return Controller(ui, store, client_for, lambda: calc_writer(ctx, doc), lambda: calc_selection(ctx, doc),
                                  lambda o: Enrolment(o, store.set_tenant_id, keys=keychain), lambda: calc_cursors(ctx, doc), sleep=sleep)

            # ---- 1. A fresh device enrols. The extension makes the key; the harness only watches.
            ui = FakeUi(connect_answer=(origin, PAIR_CODE))
            controller = controller_for(ui)
            controller.connect()
            assert [m for m in ui.messages if m[0] == "error"] == [], ui.messages
            assert len(mock.enrolled) == 1 and len(mock.enrolled[0]) == 32, mock.enrolled
            assert ui.safety_seen and len(ui.safety_seen) == 8, ui.safety_seen
            assert (origin, TENANT) in keychain.items, "the device key did not reach the keychain"
            assert b"priv" in keychain.items[(origin, TENANT)]
            written = {"enrolments": [{"tenant": TENANT, "devicePubHex": mock.enrolled[0].hex(), "words": ui.safety_seen}]}
            with open(os.path.join(work, "py-written.json"), "w") as f:
                json.dump(written, f)
            report["fresh_enrolment"] = {"device_pub_bytes": 32, "safety_words": 8}
            controller.sign_out()
            assert keychain.items == {} and store.load() is None
            mock.device = None

            # ---- 2. The approved test device: the fixed key from key-model-v1.json holds the grant the mock serves.
            scalar = bytearray.fromhex(DEVICE_SCALAR)
            pair = KeyPair(0, sodium.get().scalarmult_base(scalar), scalar)
            mock.device = {"id": DEVICE_ID, "status": "active"}
            ui = FakeUi(connect_answer=(origin, PAIR_CODE))
            keychain.put(origin, TENANT, _encode(pair, DEVICE_ID))
            controller = controller_for(ui)
            controller.connect()
            assert ui.messages[-1][0] == "info", ui.messages
            assert mock.sealed_asks == [], "Connect must not read data"

            # ---- 2b. Approval from the website is picked up while the safety-code dialog is open: no second Check again.
            mock.device = {"id": DEVICE_ID, "status": "pending"}
            keychain.put(origin, TENANT, _encode(pair, DEVICE_ID))
            ticks = []

            def approve_on_second_tick(seconds):
                ticks.append(seconds)
                if len(ticks) == 2:
                    mock.device = {"id": DEVICE_ID, "status": "active"}

            wait_ui = FakeUi(connect_answer=(origin, PAIR_CODE))
            wait_ui.watch_outcomes = []
            waiting = controller_for(wait_ui, approve_on_second_tick)
            states_before = sum(1 for r in mock.requests if r[1] == "/export/v1/keys/state")
            waiting.connect()
            assert wait_ui.watch_outcomes == ["approved"], wait_ui.watch_outcomes
            assert wait_ui.safety_shown == 1 and wait_ui.messages[-1][0] == "info", (wait_ui.safety_shown, wait_ui.messages)
            assert len(ticks) == 2 and mock.enrolled == mock.enrolled[:1], ticks
            assert sum(1 for r in mock.requests if r[1] == "/export/v1/keys/state") - states_before == 4  # unlock, 2 polls, unlock
            report["approval_pickup"] = {"polls": 2, "check_again_presses": 0}

            # ---- 3. Refresh: sheets are written from sealed records opened here.
            controller.refresh()
            assert ui.messages[-1][0] == "info", ui.messages
            report["refresh_1"] = ui.messages[-1][1]
            sheets = doc.Sheets
            acc, tx, hist = (sheets.getByName(n) for n in ("Accounts", "Transactions", "Balance History"))
            batch1 = [r for r in SEALED["rows"] if r["table"] == "transactions" and r["batch"] == 1]
            batch2 = [r for r in SEALED["rows"] if r["table"] == "transactions" and r["batch"] == 2]
            gone = {t["id"] for t in SEALED["tombstones"]}
            assert gone <= {r["id"] for r in batch1}

            def column(sheet, col):
                cur = sheet.createCursor()
                cur.gotoEndOfUsedArea(False)
                return [sheet.getCellByPosition(col, r).String for r in range(1, cur.RangeAddress.EndRow + 1)]

            id_col = [c.header for c in TRANSACTION_COLUMNS].index("Transaction ID")
            assert sorted(column(tx, id_col)) == sorted(r["id"] for r in batch1), column(tx, id_col)
            assert [tx.getCellByPosition(c, 0).String for c in range(7)] == [c.header for c in TRANSACTION_COLUMNS]
            names = column(acc, 0)
            assert len(names) == 2 and any(n.startswith("=HYPERLINK") for n in names), names
            assert acc.getCellByPosition(0, 2).Type.value == "TEXT", "a formula-like name must stay text"
            assert len(column(hist, 5)) == 1
            descs = {r["fields"]["description"]: r for r in batch1}
            by_id = dict(zip(column(tx, id_col), column(tx, 1)))
            assert set(by_id.values()) == set(descs), by_id
            assert doc.NumberFormats.getByKey(tx.getCellByPosition(1, 1).NumberFormat).Type & 256, "Description is not Text-formatted"
            report["sheets_after_refresh_1"] = {"accounts": 2, "transactions": len(batch1), "history": 1}
            first_asks = list(mock.sealed_asks)
            assert ("transactions", "0", 1) in first_asks and ("tombstones", "0", 1) in first_asks, first_asks

            # ---- 4. The server moves on: one new transaction and a tombstone. A second Refresh pulls only the delta.
            mock.batch = 2
            controller.refresh()
            assert ui.messages[-1][0] == "info", ui.messages
            report["refresh_2"] = ui.messages[-1][1]
            second_asks = mock.sealed_asks[len(first_asks):]
            assert ("transactions", "6", 2) in second_asks, second_asks
            assert not any(a[0] in ("transactions", "balances") and a[1] == "0" for a in second_asks), second_asks
            delta_rows = [n for t, a, n in mock.rows_served[len(first_asks):] if t == "transactions"]
            assert delta_rows == [len(batch2)], delta_rows
            ids = column(tx, id_col)
            assert not (gone & set(ids)), "the tombstoned row is still in the sheet"
            assert sorted(ids) == sorted([r["id"] for r in batch1 if r["id"] not in gone] + [r["id"] for r in batch2]), ids
            report["delta"] = {"transaction_rows_served": delta_rows, "tombstoned_rows_left": 0, "rows_now": len(ids)}

            # ---- 5. Nothing asked for plaintext; and the mock really does refuse it.
            assert mock.plaintext_hits == [], mock.plaintext_hits
            token = next(iter(mock.live_tokens))
            for path in ("/export/v1/accounts", "/export/v1/balances", "/export/v1/transactions"):
                try:
                    urllib.request.urlopen(urllib.request.Request(origin + path, headers={"Authorization": "Bearer " + token}), context=make_context(bundle_path(ext_dir)))
                    raise AssertionError("plaintext route answered 200")
                except urllib.error.HTTPError as err:
                    assert err.code == 410, err.code
            assert len(mock.plaintext_hits) == 3
            mock.plaintext_hits.clear()  # the probe above was ours, not the extension's
            report["plaintext_routes"] = "410, never requested by the extension"

            controller.sign_out()
            assert keychain.items == {} and store.load() is None
            report["signout_cleared_keychain_and_token"] = True
    finally:
        doc.close(True)
    return report


g_exportedScripts = (run,)
