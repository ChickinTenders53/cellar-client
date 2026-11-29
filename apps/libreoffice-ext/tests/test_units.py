import datetime
import os
import ssl
import time
import tempfile
import unittest
from unittest import mock

import support  # noqa: F401  (sets sys.path)
from support import FakeCalc, FakeOpen, FakePasswords, FakeUi, FakeUnlocked, GOOD_CODE, Server, TOKEN, TOKEN_2, Stub, TestPki, context_trusting, openssl_available, tempdir, uuid_of

from pane_ext import VERSION
from pane_ext.api import ApiError, Client
from pane_ext import picker
from pane_ext.controller import Controller
from pane_ext.selection import MemorySelection
from pane_ext import model
from pane_ext.model import ACCOUNT_COLUMNS, BALANCE_HISTORY_COLUMNS, TRANSACTION_COLUMNS, SheetLayoutError, to_cell, to_matrix
from pane_ext.protocol import parse_origin, parse_pairing_code
from pane_ext.refresh import pair, refresh, sign_out
from pane_ext import sealed
from pane_ext.sealed import Pulled
from pane_ext.store import TokenStore, USER_NAME
from pane_ext.tlsctx import make_context
from pane_ext.writer import CalcWriter

HERE = os.path.dirname(os.path.abspath(__file__))
BUNDLE = os.path.join(os.path.dirname(HERE), "ca", "ca-bundle.crt")


class Protocol(unittest.TestCase):
    def test_pairing_code(self):
        self.assertEqual(parse_pairing_code(" abcde-23456".replace("-", "")), "ABCDE23456")
        self.assertEqual(parse_pairing_code("ABCDEoI234"), "ABCDE01234")  # Crockford look-alikes
        for bad in ["", "short", "ABCDE2345U", "ABCDE234567", None, 5, "A" * 40]:
            self.assertIsNone(parse_pairing_code(bad), bad)

    def test_origin(self):
        self.assertEqual(parse_origin("https://Pane.Example.ts.net/"), "https://pane.example.ts.net")
        self.assertEqual(parse_origin("https://localhost:8443"), "https://localhost:8443")
        for bad in ["http://pane.example", "pane.example", "https://u:p@pane.example", "https://pane.example/path",
                    "https://pane.example?x=1", "https://pane.example#f", "ftp://x", "", None, "https://", "https://a b"]:
            self.assertIsNone(parse_origin(bad), bad)


class FakeCtx:
    def __init__(self, ca):
        self._ca = ca
        self.loaded = None
        self.check_hostname = True
        self.verify_mode = ssl.CERT_REQUIRED
        self.minimum_version = None

    def cert_store_stats(self):
        return {"x509_ca": self._ca, "x509": self._ca}

    def load_verify_locations(self, cafile=None):
        self.loaded = cafile


class Tls(unittest.TestCase):
    def test_default_store_is_used_when_it_has_cas(self):
        fake = FakeCtx(5)
        ctx = make_context(BUNDLE, lambda: fake)
        self.assertIsNone(ctx.loaded)
        self.assertEqual(ctx.minimum_version, ssl.TLSVersion.TLSv1_2)

    def test_bundle_is_loaded_when_default_store_is_empty(self):
        fake = FakeCtx(0)
        make_context(BUNDLE, lambda: fake)
        self.assertEqual(fake.loaded, BUNDLE)

    def test_empty_store_and_no_bundle_fails_closed(self):
        with self.assertRaises(ssl.SSLError):
            make_context("/nonexistent/bundle.crt", lambda: FakeCtx(0))
        with self.assertRaises(ssl.SSLError):
            make_context(None, lambda: FakeCtx(0))

    def test_real_context_is_strict(self):
        ctx = make_context(BUNDLE)
        self.assertTrue(ctx.check_hostname)
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertGreater(ctx.cert_store_stats()["x509_ca"], 100)  # the shipped bundle is real and loads

    def test_shipped_bundle_is_pinned_to_its_record(self):
        import hashlib
        recorded = open(os.path.join(os.path.dirname(HERE), "ca", "SOURCE.txt")).read()
        self.assertIn(hashlib.sha256(open(BUNDLE, "rb").read()).hexdigest(), recorded)


@unittest.skipUnless(openssl_available(), "openssl not installed")
class Network(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pki = TestPki(tempdir())

    def client(self, stub, trust=True):
        ctx = context_trusting(self.pki.ca) if trust else make_context(BUNDLE)
        return Client(stub.origin, VERSION, ctx)

    def test_test_certificates_survive_a_backward_clock_step(self):
        # Regression for the flaky "tls" failures: a runner clock that steps back an hour must still see valid certificates.
        import subprocess, time
        when = str(int(time.time()) - 3600)
        for name in ("ca.crt", "srv.crt"):
            r = subprocess.run(["openssl", "verify", "-attime", when, "-CAfile", self.pki.ca, os.path.join(self.pki.dir, name)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)  # a not-yet-valid cert says "certificate is not yet valid"

    def test_untrusted_certificate_is_refused_not_ignored(self):
        with Stub(self.pki) as stub:
            with self.assertRaises(ApiError) as cm:
                self.client(stub, trust=False).sealed_page(TOKEN, "accounts", "0")
            self.assertEqual(cm.exception.failure, "tls")
            self.assertEqual(stub.requests, [])  # the handshake failed before any request was sent

    def test_wrong_hostname_is_refused(self):
        with Stub(self.pki) as stub:
            origin = stub.origin.replace("localhost", "127.0.0.1")  # the certificate names localhost only
            with self.assertRaises(ApiError):
                Client(origin, VERSION, context_trusting(self.pki.ca)).sealed_page(TOKEN, "accounts", "0")

    def test_exchange_and_headers(self):
        with Stub(self.pki) as stub:
            issued = self.client(stub).exchange(GOOD_CODE)
            self.assertEqual(issued["token"], TOKEN)
            method, path, headers, body = stub.requests[-1]
            self.assertEqual((method, path, body), ("POST", "/export/v1/pair", {"code": GOOD_CODE}))
            self.assertEqual(headers["X-Pane-Client"], "libreoffice/" + VERSION)
            self.assertNotIn("Cookie", headers)
            self.assertNotIn("Authorization", headers)
            with self.assertRaises(ApiError) as cm:
                self.client(stub).exchange("ZZZZZZZZZZ")
            self.assertEqual(cm.exception.failure, "invalid_code")
            with self.assertRaises(ApiError) as cm:
                self.client(stub).exchange("LIMITLIMIT")
            self.assertEqual(cm.exception.failure, "token_limit")

    def test_bad_token_and_pages(self):
        server = Server()
        for i in range(2500):
            server.put("transactions", 10 + i, uuid_of(i + 1), {}, {"account_id": "a1", "status": "posted"})
        with Stub(self.pki, server) as stub:
            c = self.client(stub)
            with self.assertRaises(ApiError) as cm:
                c.sealed_page("pane_sst_" + "Z" * 43, "accounts", "0")
            self.assertEqual(cm.exception.failure, "invalid_token")
            recs = sealed.read_sealed(c, TOKEN, "transactions", 0)
            self.assertEqual(len(recs), 2500)
            reads = [r for r in stub.requests if r[1] == "/export/v1/sealed" and r[3]["table"] == "transactions"]
            self.assertEqual([r[3]["after"] for r in reads], ["0", "1009", "2009"])  # the cursor is the last seq of the page
            self.assertEqual({r[3]["limit"] for r in reads}, {"1000"})
            self.assertEqual(reads[-1][2]["Authorization"], "Bearer " + TOKEN)
            self.assertEqual(stub.plaintext_hits, [])

    def test_redirects_are_not_followed(self):
        with Stub(self.pki, redirect_to="https://localhost:1/steal") as stub:
            with self.assertRaises(ApiError) as cm:
                self.client(stub).sealed_page(TOKEN, "accounts", "0")
            self.assertEqual(cm.exception.failure, "unavailable")
            self.assertEqual(len(stub.requests), 1)

    def test_origin_must_be_https(self):
        with self.assertRaises(ValueError):
            Client("http://localhost:1", VERSION, ssl.create_default_context())

    def test_full_pair_refresh_signout(self):
        server = Server()
        server.put("accounts", 1, uuid_of(1), {"name": "Everyday", "mask": "1234", "balance_current": 10.5}, {"account_type": "checking", "institution_name": "Sandbox Bank"})
        for i in range(1500):
            server.put("transactions", 10 + i, uuid_of(100 + i), {"posted_at": "2026-09-01", "description": "Cafe", "amount": -1.5}, {"account_id": uuid_of(1), "status": "posted"})
        server.put("balances", 5, uuid_of(50), {"balance_current": "10.50"}, {"account_id": uuid_of(1), "pulled_at": "2026-10-01T00:00:00.000Z"})
        with Stub(self.pki, server) as stub:
            d = tempdir()
            passwords = FakePasswords(master=True)
            store = TokenStore(passwords, d)
            factory = lambda origin: Client(origin, VERSION, context_trusting(self.pki.ca))
            written = []
            pair(store, factory, stub.origin, GOOD_CODE)
            self.assertEqual(store.load(), (stub.origin, TOKEN))
            opener = FakeOpen(server)
            client = factory(stub.origin)
            counts = refresh(lambda pick: sealed.pull(client, TOKEN, FakeUnlocked(), {}, pick, opener), lambda kind, rows: written.append((kind, len(rows))))
            self.assertEqual(counts, {"accounts": 1, "transactions": 1500, "balances": 1, "removed": 0, "failed": 0})
            self.assertEqual(written, [("accounts", 1), ("transactions", 1500), ("history", 1)])
            self.assertEqual(stub.plaintext_hits, [], "a retired plaintext route was called")
            # re-pair revokes the old token after saving the new one
            stub.live_tokens = {TOKEN_2, TOKEN}
            pair(store, factory, stub.origin, GOOD_CODE)
            sign_out(store, factory)
            self.assertIsNone(store.load())
            self.assertNotIn(TOKEN, stub.live_tokens)
            self.assertEqual(passwords.items, {})


class Store(unittest.TestCase):
    def test_token_never_lands_in_our_file(self):
        d = tempdir()
        p = FakePasswords(master=True)
        s = TokenStore(p, d)
        s.save("https://pane.example", TOKEN, "2027-01-01T00:00:00Z")
        for name in os.listdir(d):
            self.assertNotIn(TOKEN, open(os.path.join(d, name)).read())
        self.assertEqual(p.items[("https://pane.example", USER_NAME)], TOKEN)
        self.assertEqual(s.load(), ("https://pane.example", TOKEN))
        s.clear()
        self.assertIsNone(s.load())
        self.assertEqual(os.listdir(d), [])

    def test_refuses_when_persistent_storage_is_off(self):
        s = TokenStore(FakePasswords(allowed=False), tempdir())
        with self.assertRaises(PermissionError):
            s.save("https://pane.example", TOKEN, "x")
        self.assertIsNone(s.load())

    def test_corrupt_state_is_not_paired(self):
        d = tempdir()
        open(os.path.join(d, "pane-extension.json"), "w").write("{nope")
        self.assertIsNone(TokenStore(FakePasswords(master=True), d).load())


class FakeClient:
    def __init__(self, fail=None):
        self.fail = fail
        self.revoked = []

    def exchange(self, code):
        if self.fail:
            raise ApiError(self.fail)
        return {"token": TOKEN_2, "expiresAt": "2027-01-02T00:00:00Z"}

    def revoke(self, token):
        self.revoked.append(token)


class Flow(unittest.TestCase):
    def controller(self, ui, passwords=None, client=None):
        store = TokenStore(passwords or FakePasswords(master=True), tempdir())
        client = client or FakeClient()
        return Controller(ui, store, lambda origin: client, lambda: None), store, client

    def test_connect_rejects_bad_input_before_any_call(self):
        ui = FakeUi(("http://pane.example", GOOD_CODE))
        c, store, client = self.controller(ui)
        c.connect()
        self.assertEqual(ui.messages[-1][0], "error")
        ui.connect_answer = ("https://pane.example", "nope")
        c.connect()
        self.assertEqual(ui.messages[-1][0], "error")
        self.assertIsNone(store.load())

    def test_connect_cancel_does_nothing(self):
        ui = FakeUi(None)
        c, store, _ = self.controller(ui)
        c.connect()
        self.assertEqual(ui.messages, [])

    def test_connect_tells_user_about_master_password_and_plaintext(self):
        ui = FakeUi(("https://pane.example", GOOD_CODE))
        c, store, _ = self.controller(ui, FakePasswords(master=False))
        c.connect()
        self.assertIn("master password", ui.note)
        self.assertNotIn("obfuscated", ui.note)
        self.assertIn("Save passwords for web connections", ui.note)
        self.assertIn("cannot see or protect", ui.note)
        self.assertIsNone(store.load())
        self.assertEqual(ui.messages[-1][0], "error")
        self.assertIn("Nothing was stored", ui.messages[-1][1])

    def test_connect_with_master_password_has_no_nag(self):
        ui = FakeUi(("https://pane.example", GOOD_CODE))
        c, _, _ = self.controller(ui, FakePasswords(master=True))
        c.connect()
        self.assertEqual(ui.messages[-1][0], "info")
        self.assertIn("Connected", ui.messages[-1][1])

    def test_failures_show_fixed_text_only(self):
        for failure in ["invalid_code", "token_limit", "rate_limited", "update_required", "network", "tls", "unavailable"]:
            ui = FakeUi(("https://pane.example", GOOD_CODE))
            c, store, _ = self.controller(ui, client=FakeClient(fail=failure))
            c.connect()
            self.assertEqual(ui.messages[-1][0], "error", failure)
            self.assertIsNone(store.load())

    def test_refresh_needs_pairing_and_a_document(self):
        ui = FakeUi()
        c, store, _ = self.controller(ui)
        c.refresh()
        self.assertIn("Not connected", ui.messages[-1][1])
        store.save("https://pane.example", TOKEN, "2027-01-01T00:00:00Z")
        c.refresh()
        self.assertIn("Open a Calc spreadsheet", ui.messages[-1][1])

    def test_signout_confirm_declined_keeps_token(self):
        ui = FakeUi(confirm_answer=False)
        c, store, client = self.controller(ui)
        store.save("https://pane.example", TOKEN, "2027-01-01T00:00:00Z")
        c.sign_out()
        self.assertIsNotNone(store.load())
        self.assertEqual(client.revoked, [])


def failing_pull(pick):
    raise ApiError("rate_limited")


class Atomic(unittest.TestCase):
    def test_failed_fetch_writes_nothing(self):
        calls = []
        with self.assertRaises(ApiError):
            refresh(failing_pull, lambda kind, rows: calls.append(kind))
        self.assertEqual(calls, [])

    def test_old_token_cleanup_error_does_not_fail_connect(self):
        store = TokenStore(FakePasswords(master=True), tempdir())
        store.save("https://old.example", TOKEN, "2027-01-01T00:00:00Z")
        client = FakeClient()

        def factory(origin):
            if origin == "https://old.example":
                raise ssl.SSLError("no CA")
            return client

        self.assertEqual(pair(store, factory, "https://pane.example", GOOD_CODE), "2027-01-02T00:00:00Z")
        self.assertEqual(store.load()[1], TOKEN_2)


class NoMasterPassword(unittest.TestCase):
    def test_pair_refuses_and_revokes_without_master_password(self):
        d = tempdir()
        passwords = FakePasswords(master=False, allowed=True)
        store = TokenStore(passwords, d)
        client = FakeClient()
        with self.assertRaises(PermissionError):
            pair(store, lambda origin: client, "https://pane.example", GOOD_CODE)
        self.assertIsNone(passwords.find("https://pane.example", USER_NAME))
        self.assertEqual(os.listdir(d), [])
        self.assertEqual(client.revoked, [TOKEN_2])

    def test_same_origin_repair_failure_revokes_old_and_clears_state(self):
        d = tempdir()
        passwords = FakePasswords(master=True)
        store = TokenStore(passwords, d)
        store.save("https://pane.example", TOKEN, "2027-01-01T00:00:00Z")
        passwords.master = False
        client = FakeClient()
        with self.assertRaises(PermissionError):
            pair(store, lambda origin: client, "https://pane.example", GOOD_CODE)
        self.assertEqual(client.revoked, [TOKEN_2, TOKEN])
        self.assertEqual(os.listdir(d), [])
        self.assertIsNone(store.load())


class Build(unittest.TestCase):
    def test_oxt_is_deterministic_and_complete(self):
        import hashlib
        import subprocess
        import sys
        import zipfile
        build = os.path.join(os.path.dirname(HERE), "scripts", "build.py")
        digests = []
        for _ in range(2):
            subprocess.run([sys.executable, build], check=True, capture_output=True)
            path = os.path.join(os.path.dirname(HERE), "dist", "pane-libreoffice-%s.oxt" % VERSION)
            digests.append(hashlib.sha256(open(path, "rb").read()).hexdigest())
        self.assertEqual(digests[0], digests[1])
        names = zipfile.ZipFile(path).namelist()
        for required in ["META-INF/manifest.xml", "description.xml", "Addons.xcu", "pane.py", "pane_ext/api.py", "ca/ca-bundle.crt"]:
            self.assertIn(required, names)
        self.assertNotIn("@VERSION@", zipfile.ZipFile(path).read("description.xml").decode())
        sha_file = open(path + ".sha256").read()
        self.assertIn(digests[0], sha_file)
        self.assertFalse([n for n in names if n.endswith(".pyc") or "tests/" in n])


ROWS = [
    {"id": "a1", "connectionId": "c1", "institutionName": "Mikomo Bank", "accountType": "CHECKING", "name": "Personal Checking", "mask": "8282"},
    {"id": "a2", "connectionId": "c1", "institutionName": "Mikomo Bank", "accountType": "SAVINGS", "mask": "1111"},
    {"id": "a3", "connectionId": "c2", "institutionName": "Mikomo Bank", "accountType": "CREDITCARD", "name": "", "mask": ""},
]


class Picker(unittest.TestCase):
    def test_groups_by_connection_not_institution_and_drops_prefix(self):
        groups = picker.group_accounts(ROWS)
        self.assertEqual([g["connectionId"] for g in groups], ["c1", "c2"])
        self.assertEqual([g["institution"] for g in groups], ["Mikomo Bank", "Mikomo Bank"])
        self.assertEqual([a["label"] for a in groups[0]["accounts"]], ["Personal Checking \u2022\u20228282", "Savings \u2022\u20221111"])
        self.assertEqual(groups[1]["accounts"][0]["label"], "Credit card")

    def test_tri_state_transitions(self):
        g = picker.group_accounts(ROWS)[0]
        self.assertEqual(picker.group_state(g, set()), picker.NONE)
        self.assertEqual(picker.group_state(g, {"a1"}), picker.MIXED)
        self.assertEqual(picker.group_state(g, {"a1", "a2"}), picker.ALL)
        self.assertEqual(picker.toggle_group(g, {"a1", "a2", "a3"}), {"a3"})  # checked -> none
        self.assertEqual(picker.toggle_group(g, set()), {"a1", "a2"})  # unchecked -> all
        self.assertEqual(picker.toggle_group(g, {"a1"}), {"a1", "a2"})  # mixed -> all
        self.assertEqual(picker.toggle_account("a2", {"a1", "a2"}), {"a1"})
        self.assertEqual(picker.group_heading(g, {"a1"}), "Mikomo Bank (1 of 2)")

    def test_new_accounts_default_ticked_and_unticked_stay_unticked(self):
        self.assertEqual(picker.reconcile(None, ["a1", "a2"]), {"a1", "a2"})
        stored = picker.to_stored({"a1"}, ["a1", "a2"])
        self.assertEqual(picker.reconcile(stored, ["a1", "a2", "a3"]), {"a1", "a3"})
        self.assertEqual(picker.reconcile({"selected": "junk", "known": 5}, ["a1"]), {"a1"})

    def test_only_ids_are_stored(self):
        stored = picker.to_stored({"a1"}, ["a1", "a2"])
        self.assertEqual(set(stored), {"selected", "known"})
        self.assertEqual(stored, {"selected": ["a1"], "known": ["a1", "a2"]})


class FakeEnrolment:
    """Enrolment stand-in: always unlocked, with a FakeUnlocked that records its wipe."""

    def __init__(self):
        self.unlocked = []

    def unlock(self, client, token):
        from pane_ext.device import Status, UNLOCKED

        u = FakeUnlocked()
        self.unlocked.append(u)
        return Status(UNLOCKED, None, u)


class ServerClient:
    """The Client's sealed_page, served from a Server with no network; records what it was asked."""

    def __init__(self, server):
        self.server, self.asked = server, []

    def sealed_page(self, token, table, after, limit=1000):
        self.asked.append((table, after))
        return self.server.page_for(table, int(after), limit)


def picker_server():
    server = Server()
    for n, (kind, name) in enumerate([("CHECKING", "Personal Checking"), ("SAVINGS", "Rainy day"), ("CREDITCARD", "Visa")], 1):
        server.put("accounts", n, uuid_of(n), {"name": name, "mask": "000%d" % n}, {"account_type": kind, "institution_name": "Mikomo Bank", "connection_id": "c1"})
        server.put("transactions", 10 + n, uuid_of(100 + n), {"posted_at": "2026-09-01", "description": "Cafe %d" % n, "amount": -n}, {"account_id": uuid_of(n), "status": "posted"})
    return server


class PickerFlow(unittest.TestCase):
    def controller(self, ui, selection, server, cursors=None):
        store = TokenStore(FakePasswords(master=True), tempdir())
        store.save("https://pane.example", TOKEN, "2027-01-01T00:00:00Z")
        self.client = ServerClient(server)
        self.opener = FakeOpen(server)
        self.enrolment = FakeEnrolment()
        return Controller(ui, store, lambda origin: self.client, lambda: (lambda kind, rows: self.writes.append((kind, rows))), lambda: selection,
                          lambda origin: self.enrolment, lambda: cursors, self.opener)

    def setUp(self):
        self.writes = []

    def test_accounts_saves_ids_per_document_and_cancel_keeps_it(self):
        ids = [uuid_of(1), uuid_of(2), uuid_of(3)]
        ui, sel = FakeUi(), MemorySelection()
        c = self.controller(ui, sel, picker_server())
        c.accounts()
        self.assertEqual(ui.picker_seen[1], set(ids))  # first time: all ticked
        self.assertIsNone(sel.load())  # cancelled
        ui.pick_answer = {ids[0]}
        c.accounts()
        self.assertEqual(sel.load(), {"selected": [ids[0]], "known": ids})
        self.assertTrue(all(u.wiped for u in self.enrolment.unlocked))

    def test_refresh_pulls_only_ticked_accounts(self):
        sel = MemorySelection()
        sel.save({"selected": [uuid_of(1)], "known": [uuid_of(1), uuid_of(2), uuid_of(3)]})
        c = self.controller(FakeUi(), sel, picker_server())
        c.refresh()
        self.assertEqual({i for t, i in self.opener.opened if t == "transactions"}, {uuid_of(101)})  # the others were never opened
        accounts = [rows for kind, rows in self.writes if kind == "accounts"][0]
        self.assertEqual([r[-1] for r in accounts], [uuid_of(1)])  # Account ID is the last column

    def test_refresh_without_a_saved_choice_pulls_everything(self):
        c = self.controller(FakeUi(), MemorySelection(), picker_server())
        c.refresh()
        self.assertEqual(len([1 for t, _ in self.opener.opened if t == "transactions"]), 3)

    def test_nothing_ticked_opens_no_transactions(self):
        sel = MemorySelection()
        sel.save({"selected": [], "known": [uuid_of(1), uuid_of(2), uuid_of(3)]})
        self.controller(FakeUi(), sel, picker_server()).refresh()
        self.assertEqual([1 for t, _ in self.opener.opened if t == "transactions"], [])

    def test_keys_are_wiped_after_refresh(self):
        c = self.controller(FakeUi(), MemorySelection(), picker_server())
        c.refresh()
        self.assertTrue(self.enrolment.unlocked and all(u.wiped for u in self.enrolment.unlocked))


LAYOUT_ACCOUNTS = [
    {"id": "a1", "connectionId": "c1", "institutionName": "Mikomo Bank", "accountType": "CHECKING", "name": "Mikomo Personal Checking", "mask": "8282", "current": 120.0, "available": 95.0, "asOf": "2026-10-02T12:30:00.000Z"},
    {"id": "a2", "connectionId": "c1", "institutionName": "Mikomo Bank", "accountType": "SAVINGS", "name": "=HYPERLINK(\"x\")", "mask": "1111", "current": 5000, "available": None, "asOf": "2026-10-02T12:30:00.000Z"},
]
LAYOUT_BALANCES = [
    {"balanceId": "b1", "accountId": "a1", "current": 100.5, "available": 90.0, "pulledAt": "2026-10-01T12:30:00.000Z"},
    {"balanceId": "b2", "accountId": "a1", "current": 120.0, "available": 95.0, "pulledAt": "2026-10-02T12:30:00.000Z"},
    {"balanceId": "b3", "accountId": "a2", "current": 5000, "available": None, "pulledAt": "2026-10-02T12:30:00.000Z"},
]


def txn(i, description="Corner Cafe", amount=-4.5, status="posted", posted="2026-09-%02d", account="a1"):
    return {"id": "t%d" % i, "accountId": account, "postedDate": (posted % (i + 1)) if posted and "%" in posted else posted, "amount": amount,
            "description": description, "status": status, "merchant": "must not appear", "categoryId": "must not appear", "currency": "USD", "transactedDate": "x"}


class LayoutClient:
    """A pull() with synthetic rows for refresh(); `txns` is what the sealed read opened. `removed` maps a sheet kind to ids."""

    def __init__(self, txns, accounts=LAYOUT_ACCOUNTS, balances=LAYOUT_BALANCES, removed=None):
        self.txns, self.account_rows, self.balances, self.removed = txns, accounts, balances, removed or {}
        self.calls = 0

    def __call__(self, pick=None):
        self.calls += 1
        return Pulled(list(self.account_rows), list(self.balances), list(self.txns), self.removed, {}, 0)


def refresh_into(doc, client):
    writer = CalcWriter(doc, None, None)
    return writer, refresh(client, writer)


def headers(doc, name):
    return [h for h in doc.sheet(name).rows()[0]]


def layout_server():
    server = Server()
    for n, name in ((1, "Mikomo Personal Checking"), (2, "Rainy day")):
        server.put("accounts", n, uuid_of(n), {"name": name, "mask": "000%d" % n, "balance_current": 100.0}, {"account_type": "CHECKING", "institution_name": "Mikomo Bank"})
    for n, acc in ((1, 1), (2, 1), (3, 2)):
        server.put("balances", 20 + n, uuid_of(20 + n), {"balance_current": "5.25"}, {"account_id": uuid_of(acc), "pulled_at": "2026-10-0%dT12:30:00.000Z" % n})
    server.put("transactions", 30, uuid_of(30), {"posted_at": "2026-09-02", "description": "Cafe", "amount": -4.5}, {"account_id": uuid_of(1), "status": "posted"})
    return server


class Layout(unittest.TestCase):
    """PRI-643 layout spec, D1-D6."""

    def test_column_order_and_headers(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1)]))
        self.assertEqual(headers(doc, "Transactions"), ["Date", "Description", "Amount", "Account", "Institution", "Transaction ID", "Account ID"])
        self.assertEqual(headers(doc, "Accounts"), ["Account", "Institution", "Type", "Current balance", "Available", "Last synced", "Account ID"])
        self.assertEqual(headers(doc, "Balance History"), ["Date", "Account", "Institution", "Balance", "Available", "Balance ID", "Account ID"])
        # the removed export fields are not columns
        for gone in ("transactedDate", "merchant", "status", "categoryId", "currency", "Category"):
            self.assertNotIn(gone, headers(doc, "Transactions"))

    def test_rows_are_readable(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1, amount=-12.34)]))
        row = doc.sheet("Transactions").rows()[1]
        self.assertEqual(row[1:], ["Corner Cafe", -12.34, "Personal Checking \u2022\u20228282", "Mikomo Bank", "t1", "a1"])
        acc = doc.sheet("Accounts").rows()
        self.assertEqual(acc[1][:3] + acc[1][6:], ["Personal Checking \u2022\u20228282", "Mikomo Bank", "Checking", "a1"])
        self.assertEqual(acc[1][3:5], [120.0, 95.0])  # the latest balance of the history
        self.assertEqual(acc[2][4], "")  # no available figure: empty, not 0
        hist = doc.sheet("Balance History").rows()
        self.assertEqual([r[5] for r in hist[1:]], ["b1", "b2", "b3"])
        self.assertEqual(hist[1][1], "Personal Checking \u2022\u20228282")

    def test_a_date_cell_is_a_real_date_not_text(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(0, posted="2026-09-01")]))
        sheet = doc.sheet("Transactions")
        cell = sheet.getCellByPosition(0, 1)
        self.assertEqual(cell.Type.value, "VALUE")
        self.assertEqual(cell.Value, float((datetime.date(2026, 9, 1) - datetime.date(1899, 12, 30)).days))  # 46266
        self.assertEqual(sheet.formats[(0, 1)], doc.NumberFormats.codes["YYYY-MM-DD"])
        self.assertEqual(doc.sheet("Transactions").formats[(2, 1)], doc.NumberFormats.codes[model.FORMAT_CODES[model.MONEY]])
        last_synced = doc.sheet("Accounts").getCellByPosition(5, 1)
        self.assertEqual(last_synced.Type.value, "VALUE")
        self.assertEqual(doc.sheet("Accounts").formats[(5, 1)], doc.NumberFormats.codes["YYYY-MM-DD HH:MM"])

    def test_a_posted_date_has_no_time_zone_shift(self):
        for tz in ("Pacific/Auckland", "America/Los_Angeles", "UTC"):
            os.environ["TZ"] = tz
            time.tzset()
            self.assertEqual(model.date_serial("2026-09-01"), 46266.0, tz)
        os.environ.pop("TZ")
        time.tzset()

    def test_a_date_time_is_shown_in_local_time(self):
        minus5 = datetime.timezone(datetime.timedelta(hours=-5))
        self.assertAlmostEqual(model.date_time_serial("2026-10-01T00:00:00.000Z", minus5), 46296 - 1 + 19 / 24, places=6)  # 2026-09-30 19:00
        self.assertEqual(model.date_time_serial("not a date"), "")
        self.assertEqual(model.date_serial("2026-13-45"), "")
        self.assertEqual(model.date_serial(None), "")

    def test_a_description_starting_with_equals_lands_as_text(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1, description="=1+1"), txn(2, description="@SUM(A1)"), txn(3, description="-Refund"), txn(4, description="+Plus")]))
        sheet = doc.sheet("Transactions")
        for r, want in enumerate(["=1+1", "@SUM(A1)", "-Refund", "+Plus"], start=1):
            cell = sheet.getCellByPosition(1, r)
            self.assertEqual((cell.Type.value, cell.String), ("TEXT", want))
        # an account name starting with "=" is text too, on all three sheets
        self.assertEqual(doc.sheet("Accounts").getCellByPosition(0, 2).Type.value, "TEXT")
        self.assertEqual(doc.sheet("Balance History").getCellByPosition(1, 3).Type.value, "TEXT")

    def test_every_text_column_is_formatted_before_a_value_is_written(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1, description="=1+1")]))  # FakeCalc asserts format-before-value on every write
        for name, columns in (("Transactions", TRANSACTION_COLUMNS), ("Accounts", ACCOUNT_COLUMNS), ("Balance History", BALANCE_HISTORY_COLUMNS)):
            sheet = doc.sheet(name)
            for c, column in enumerate(columns):
                if column.kind == model.TEXT:
                    self.assertEqual(sheet.formats[(c, 0)], FakeCalc.TEXT_KEY)
                    self.assertEqual(sheet.formats[(c, 1)], FakeCalc.TEXT_KEY)

    def test_pending_rows_are_skipped(self):
        doc = FakeCalc()
        _, counts = refresh_into(doc, LayoutClient([txn(1), txn(2, status="pending"), txn(3, status="PENDING"), txn(4, posted=None), txn(5)]))
        self.assertEqual([r[5] for r in doc.sheet("Transactions").rows()[1:]], ["t1", "t5"])
        self.assertEqual(counts["transactions"], 2)

    def test_a_pending_row_appears_once_posted_and_a_written_row_is_left_alone(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1), txn(2, status="pending")]))
        self.assertEqual([r[5] for r in doc.sheet("Transactions").rows()[1:]], ["t1"])
        refresh_into(doc, LayoutClient([txn(1), txn(2)]))  # t2 posted: same ID
        self.assertEqual([r[5] for r in doc.sheet("Transactions").rows()[1:]], ["t1", "t2"])
        refresh_into(doc, LayoutClient([txn(1, status="pending"), txn(2)]))  # t1 went back to pending: its row stays
        self.assertEqual([r[5] for r in doc.sheet("Transactions").rows()[1:]], ["t1", "t2"])

    def test_sort_then_refresh_no_duplicates_and_no_user_column_overwritten(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(i, description="Shop %d" % i, amount=-i) for i in range(1, 6)]))
        sheet = doc.sheet("Transactions")
        sheet.user_insert_column(3, "Category")  # between Amount and Account
        for r, ident in enumerate(["t1", "t2", "t3", "t4", "t5"], start=1):
            sheet.user_type(3, r, "cat-" + ident)
        sheet.user_insert_column(9, "Notes")  # beside the table
        sheet.user_type(9, 2, "my note")
        sheet.user_sort(1, reverse=True)  # by Description, descending: t5 first
        before = {r[6]: r for r in sheet.rows()[1:]}
        self.assertEqual(sheet.rows()[1][6], "t5")
        # Refresh: amounts changed, one new transaction
        _, counts = refresh_into(doc, LayoutClient([txn(i, description="Shop %d" % i, amount=-i * 10) for i in range(1, 7)]))
        rows = sheet.rows()
        self.assertEqual(len(rows), 1 + 6, "no duplicates, one new row")
        ids = [r[6] for r in rows[1:]]
        self.assertEqual(sorted(ids), ["t1", "t2", "t3", "t4", "t5", "t6"])
        self.assertEqual(len(set(ids)), 6)
        self.assertEqual(ids[:5], ["t5", "t4", "t3", "t2", "t1"], "the user's sort order is kept; the new row is appended")
        for r in rows[1:]:
            ident = r[6]
            self.assertEqual(r[2], -float(ident[1:]) * 10, "Amount refreshed in place for " + ident)
            if ident != "t6":
                self.assertEqual(r[3], "cat-" + ident, "the user's Category stays with its row")
                self.assertEqual(r[3], before[ident][3])
        self.assertEqual(rows[0][9], "Notes")
        self.assertEqual([r[9] if len(r) > 9 else "" for r in rows[1:]].count("my note"), 1)
        self.assertEqual(rows[1:][[r[6] for r in rows[1:]].index("t2")][9], "my note", "the note travelled with its row (typed on t2) through the sort")
        self.assertEqual((counts["transactions"]), 6)

    def test_reorder_two_columns_then_refresh_matches_by_header(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(i, description="Shop %d" % i) for i in range(1, 4)]))
        sheet = doc.sheet("Transactions")
        for r in range(0, 4):  # swap Description (1) and Amount (2), formats follow the columns
            a, b = sheet.cells.get((1, r), ""), sheet.cells.get((2, r), "")
            sheet.cells[(1, r)], sheet.cells[(2, r)] = b, a
        sheet.formats.update({(1, r): doc.NumberFormats.codes[model.FORMAT_CODES[model.MONEY]] for r in range(4)})
        sheet.formats.update({(2, r): FakeCalc.TEXT_KEY for r in range(4)})
        self.assertEqual(sheet.rows()[0][1:3], ["Amount", "Description"])
        refresh_into(doc, LayoutClient([txn(i, description="Shop %d" % i, amount=-99.0) for i in range(1, 5)]))
        rows = sheet.rows()
        self.assertEqual(rows[0], ["Date", "Amount", "Description", "Account", "Institution", "Transaction ID", "Account ID"])
        self.assertEqual(len(rows), 5)
        self.assertEqual([(r[1], r[2]) for r in rows[1:]], [(-99.0, "Shop %d" % i) for i in range(1, 5)])

    def test_refresh_twice_is_idempotent(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(i) for i in range(1, 4)]))
        first = {n: doc.sheet(n).rows() for n in ("Transactions", "Accounts", "Balance History")}
        refresh_into(doc, LayoutClient([txn(i) for i in range(1, 4)]))
        self.assertEqual({n: doc.sheet(n).rows() for n in first}, first)

    def test_a_row_missing_from_a_pull_is_kept_only_a_tombstone_deletes(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1), txn(2), txn(3)]))
        refresh_into(doc, LayoutClient([txn(2)]))  # t1 not in this pull (an incremental pull): its row stays
        self.assertEqual([r[5] for r in doc.sheet("Transactions").rows()[1:]], ["t1", "t2", "t3"])
        _, counts = refresh_into(doc, LayoutClient([], removed={"transactions": {"t1", "t3", "never-there"}, "history": {"b2"}, "accounts": {"a2"}}))
        self.assertEqual([r[5] for r in doc.sheet("Transactions").rows()[1:]], ["t2"])
        self.assertEqual([r[5] for r in doc.sheet("Balance History").rows()[1:]], ["b1", "b3"])
        self.assertEqual([r[6] for r in doc.sheet("Accounts").rows()[1:]], ["a1"])
        self.assertEqual(counts["removed"], 4)

    def test_a_tombstone_keeps_the_users_columns_on_the_other_rows(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1), txn(2), txn(3)]))
        sheet = doc.sheet("Transactions")
        sheet.user_insert_column(7, "Category")
        for r, v in ((1, "x1"), (2, "x2"), (3, "x3")):
            sheet.user_type(7, r, v)
        refresh_into(doc, LayoutClient([], removed={"transactions": {"t2"}}))
        self.assertEqual([(r[5], r[7]) for r in sheet.rows()[1:]], [("t1", "x1"), ("t3", "x3")])
        self.assertEqual(sheet.rows()[0][7], "Category")

    def test_deleting_adjacent_and_separate_rows_bottom_up(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(i) for i in range(1, 8)]))
        refresh_into(doc, LayoutClient([], removed={"transactions": {"t2", "t3", "t4", "t6", "t7"}}))
        self.assertEqual([r[5] for r in doc.sheet("Transactions").rows()[1:]], ["t1", "t5"])
        removes = [e for e in doc.sheet("Transactions").log if e[0] == "remove_rows"]
        self.assertEqual(removes, [("remove_rows", 6, 2), ("remove_rows", 2, 3)])

    def test_deleting_from_a_sheet_that_does_not_exist_is_a_no_op(self):
        doc = FakeCalc()
        self.assertEqual(CalcWriter(doc, None, None).delete("transactions", {"t1"}), 0)
        self.assertFalse(doc.Sheets.hasByName("Transactions"))

    def test_old_layout_gives_the_d4_message_and_writes_nothing(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1)]))
        old = doc.sheet("Transactions")
        old.cells = {(c, 0): h for c, h in enumerate(["id", "accountId", "postedDate", "amount", "description"])}
        old.cells[(0, 1)] = "t1"
        snapshots = {n: (dict(doc.sheet(n).cells), list(doc.sheet(n).log)) for n in ("Transactions", "Accounts", "Balance History")}
        client = LayoutClient([txn(1)])
        with self.assertRaises(SheetLayoutError) as caught:
            refresh_into(doc, client)
        self.assertEqual(caught.exception.message(), "This sheet uses Cellar's old layout. Rename or delete the Transactions sheet, then refresh to create the new one.")
        self.assertEqual({n: (dict(doc.sheet(n).cells), list(doc.sheet(n).log)) for n in snapshots}, snapshots)
        self.assertEqual(client.calls, 0, "stopped before fetching")

    def test_old_layout_of_balances_and_accounts(self):
        for name, old in (("Balance History", ["balanceId", "accountId", "pulledAt"]), ("Accounts", ["id", "institutionName", "accountType", "status"])):
            doc = FakeCalc()
            doc.Sheets.insertNewByName(name, 1)
            doc.sheet(name).cells = {(c, 0): h for c, h in enumerate(old)}
            with self.assertRaises(SheetLayoutError) as caught:
                refresh_into(doc, LayoutClient([txn(1)]))
            self.assertEqual(caught.exception.problem, "old")
            self.assertIn(name, caught.exception.message())

    def test_a_missing_pane_header_gives_the_d3_message_and_writes_nothing(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1)]))
        sheet = doc.sheet("Transactions")
        sheet.cells[(2, 0)] = "Money"  # the user renamed Amount
        before = (dict(sheet.cells), list(sheet.log), dict(doc.sheet("Accounts").cells))
        with self.assertRaises(SheetLayoutError) as caught:
            refresh_into(doc, LayoutClient([txn(1), txn(2)]))
        self.assertEqual(caught.exception.message(), 'The Transactions sheet is missing Cellar\'s "Amount" column. Restore it, or rename the sheet to start a fresh one.')
        self.assertEqual((dict(sheet.cells), list(sheet.log), dict(doc.sheet("Accounts").cells)), before)

    def test_a_sheet_of_the_users_own_data_is_left_alone(self):
        doc = FakeCalc()
        doc.Sheets.insertNewByName("Transactions", 1)
        doc.sheet("Transactions").cells = {(0, 0): "My budget", (0, 1): "42"}
        with self.assertRaises(SheetLayoutError) as caught:
            refresh_into(doc, LayoutClient([txn(1)]))
        self.assertEqual(caught.exception.problem, "occupied")
        self.assertEqual(doc.sheet("Transactions").cells, {(0, 0): "My budget", (0, 1): "42"})

    def test_presentation_header_row_frozen_filtered_and_sized(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1), txn(2)]))
        sheet = doc.sheet("Transactions")
        self.assertEqual(doc.CurrentController.frozen[sheet.index], (0, 1))
        self.assertEqual(doc.CurrentController.ActiveSheet.index, 0, "the user's active sheet is restored")
        db = doc.DatabaseRanges.getByName("Cellar_Transactions")
        self.assertTrue(db.AutoFilter)
        self.assertEqual((db.DataArea.Sheet, db.DataArea.StartRow, db.DataArea.EndRow, db.DataArea.EndColumn), (sheet.index, 0, 2, 6))
        self.assertGreater(sheet.Columns.getByIndex(1).Width, sheet.Columns.getByIndex(5).Width)  # wide Description, narrow ID
        refresh_into(doc, LayoutClient([txn(i) for i in range(1, 5)]))
        self.assertEqual(db.DataArea.EndRow, 4, "appended rows join the filter")

    def test_a_removed_filter_stays_removed(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1)]))
        doc.DatabaseRanges.items.pop("Cellar_Transactions")
        refresh_into(doc, LayoutClient([txn(1), txn(2)]))
        self.assertNotIn("Cellar_Transactions", doc.DatabaseRanges.items)

    # --- PRI-1739: database ranges an earlier build named Pane_* are renamed in place to Cellar_* ---

    @staticmethod
    def _tx_ranges(doc):
        return sorted(n for n in doc.DatabaseRanges.ElementNames if "Transactions" in n)

    def _earlier_named(self):
        """A workbook as the pre-rename build left it: a Pane_Transactions range, plus a column of the user's own."""
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1), txn(2)]))
        sheet = doc.sheet("Transactions")
        doc.DatabaseRanges.getByName("Cellar_Transactions").setName("Pane_Transactions")
        sheet.cells[(8, 0)] = "Notes"
        sheet.cells[(8, 1)] = "mine 1"
        sheet.cells[(8, 2)] = "mine 2"
        return doc, sheet

    def test_a_pane_named_range_is_renamed_in_place_and_user_data_survives(self):
        doc, sheet = self._earlier_named()
        refresh_into(doc, LayoutClient([txn(i) for i in range(1, 5)]))  # no SheetLayoutError
        self.assertEqual(self._tx_ranges(doc), ["Cellar_Transactions"])
        db = doc.DatabaseRanges.getByName("Cellar_Transactions")
        self.assertEqual(db.DataArea.EndRow, 4, "the renamed range is still the one that grows with the rows")
        self.assertEqual([sheet.cells[(8, 0)], sheet.cells[(8, 1)], sheet.cells[(8, 2)]], ["Notes", "mine 1", "mine 2"])

    def test_the_suffix_of_an_earlier_name_is_kept(self):
        doc, _ = self._earlier_named()
        doc.DatabaseRanges.getByName("Pane_Transactions").setName("Pane_Transactions2")
        refresh_into(doc, LayoutClient([txn(1), txn(2)]))
        self.assertEqual(self._tx_ranges(doc), ["Cellar_Transactions2"])

    def test_with_both_names_on_the_sheet_nothing_is_renamed_or_refused(self):
        doc, sheet = self._earlier_named()
        doc.DatabaseRanges.addNewByName("Cellar_Transactions", doc.DatabaseRanges.getByName("Pane_Transactions").DataArea)
        refresh_into(doc, LayoutClient([txn(1), txn(2), txn(3)]))
        self.assertEqual(self._tx_ranges(doc), ["Cellar_Transactions", "Pane_Transactions"])

    def test_if_the_host_cannot_rename_the_range_it_is_adopted_under_its_old_name(self):
        doc, _ = self._earlier_named()
        doc.DatabaseRanges.getByName("Pane_Transactions").setName = mock.Mock(side_effect=RuntimeError("no"))
        refresh_into(doc, LayoutClient([txn(i) for i in range(1, 5)]))
        self.assertEqual(self._tx_ranges(doc), ["Pane_Transactions"])
        self.assertEqual(doc.DatabaseRanges.getByName("Pane_Transactions").DataArea.EndRow, 4, "found by either prefix, so it still grows")

    def test_a_refresh_that_refuses_does_not_rename_the_range(self):
        doc, sheet = self._earlier_named()
        sheet.cells[(1, 0)] = "Memo"  # the Description header is gone
        with self.assertRaises(SheetLayoutError):
            refresh_into(doc, LayoutClient([txn(1)]))
        self.assertEqual(self._tx_ranges(doc), ["Pane_Transactions"])

    def test_refresh_message_names_the_three_sheets(self):
        doc = FakeCalc()
        ui = FakeUi()
        store = TokenStore(FakePasswords(master=True), tempdir())
        store.save("https://pane.example", TOKEN, "2027-01-01T00:00:00Z")
        writer = CalcWriter(doc, None, None)
        server = layout_server()
        Controller(ui, store, lambda origin: ServerClient(server), lambda: writer, enrolment_for=lambda origin: FakeEnrolment(), open_record=FakeOpen(server)).refresh()
        self.assertEqual(ui.messages[-1], ("info", "Refreshed 2 accounts, 1 transactions and 3 balances into the Accounts, Transactions and Balance History sheets."))

    def test_the_old_layout_message_reaches_the_user_as_one_line(self):
        doc = FakeCalc()
        refresh_into(doc, LayoutClient([txn(1)]))
        doc.sheet("Accounts").cells = {(0, 0): "id", (1, 0): "institutionName"}
        ui = FakeUi()
        store = TokenStore(FakePasswords(master=True), tempdir())
        store.save("https://pane.example", TOKEN, "2027-01-01T00:00:00Z")
        writer = CalcWriter(doc, None, None)
        server = layout_server()
        Controller(ui, store, lambda origin: ServerClient(server), lambda: writer, enrolment_for=lambda origin: FakeEnrolment(), open_record=FakeOpen(server)).refresh()
        self.assertEqual(ui.messages[-1], ("error", "This sheet uses Cellar's old layout. Rename or delete the Accounts sheet, then refresh to create the new one."))

    def test_account_label_rules(self):
        cases = [
            ({"name": "Mikomo Personal Checking", "institutionName": "Mikomo Bank", "accountType": "CHECKING", "mask": "8282"}, "Personal Checking \u2022\u20228282"),
            ({"name": "", "institutionName": "Mikomo Bank", "accountType": "CREDITCARD"}, "Credit card"),
            ({"name": "Mikomo Bank", "institutionName": "Mikomo Bank", "accountType": "401K", "mask": "x12345"}, "401k \u2022\u20222345"),
            ({"name": "Nest egg", "accountType": "BROKERAGEPRODUCT", "mask": "9"}, "Nest egg \u2022\u20229"),
            ({"accountType": "MONEY_MARKET"}, "Money Market"),
            ({}, "Account"),
        ]
        for row, want in cases:
            self.assertEqual(picker.account_label(row), want, row)
        self.assertEqual([picker.account_type_label(t) for t in ("SAVINGS", "MORTGAGE", "IRA", "BROKERAGE", "HSA_PLAN")], ["Savings", "Mortgage", "IRA", "Brokerage", "Hsa Plan"])

    def test_cells_and_closed_columns(self):
        money = TRANSACTION_COLUMNS[2]
        self.assertEqual(to_cell(money, 3), 3.0)
        for bad in (None, "1", True, float("nan"), float("inf")):
            self.assertEqual(to_cell(money, bad), "")
        text = TRANSACTION_COLUMNS[1]
        self.assertEqual(to_cell(text, "=1+1"), "=1+1")  # kept verbatim; the Text format is the control
        self.assertEqual((to_cell(text, None), to_cell(text, 12)), ("", "12"))
        row = txn(1)
        row["notes"] = "must not appear"
        m = to_matrix(TRANSACTION_COLUMNS, [row])
        self.assertEqual(len(m[0]), len(TRANSACTION_COLUMNS))
        self.assertNotIn("must not appear", m[0])

    def test_plan_upsert(self):
        plan = model.plan_upsert(["x", "", "y"], [["y", 1], ["z", 2], ["z", 3], ["x", 4]])
        self.assertEqual(plan["updates"], [(0, ["x", 4]), (2, ["y", 1])])
        self.assertEqual(plan["appends"], [["z", 3]])  # a row is never added twice; the last one wins


if __name__ == "__main__":
    unittest.main()
