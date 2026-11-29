"""PRI-958: Refresh from the sealed read API by seq, with tombstones. Host mock, synthetic rows, no network, no keys."""

import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import unittest

import support  # noqa: F401  (sets sys.path)
from support import FakeCalc, FakeOpen, FakeUi, FakeUnlocked, Server, TOKEN, frame, tombstone_frame, sealed_for, uuid_of
from test_units import FakeEnrolment, ServerClient, layout_server

from pane_ext import sealed
from pane_ext.api import ApiError, ResyncRequired
from pane_ext.controller import Controller
from pane_ext.cursor import PROPERTY, DocumentCursors, MemoryCursors, cursors_for
from pane_ext.refresh import refresh
from pane_ext.store import TokenStore
from pane_ext.writer import CalcWriter
from support import FakePasswords, tempdir

TENANT = "00000000-0000-4000-8000-000000000001"
ORIGIN = "https://pane.example"


class Scripted:
    """A client that answers sealed_page from a script of (table, after) -> bytes or an exception."""

    def __init__(self, answers):
        self.answers, self.asked = list(answers), []

    def sealed_page(self, token, table, after, limit=1000):
        self.asked.append((table, after, limit))
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


def rows(*seqs, base=0):
    return [(s, uuid_of(base + s), b"x", {}) for s in seqs]


class Frames(unittest.TestCase):
    def test_a_good_frame_parses(self):
        more, recs = sealed.parse_frame(frame([(7, uuid_of(1), b"abc", {"account_id": "a", "n": 1, "z": None})], True))
        self.assertTrue(more)
        self.assertEqual(recs[0], sealed.Record(7, uuid_of(1), b"abc", {"account_id": "a", "n": 1, "z": None}))

    def test_a_frame_that_does_not_parse_exactly_is_refused_whole(self):
        good = frame(rows(1, 2))
        bad = {
            "unknown version": b"\x09" + good[1:],
            "tombstone version": b"\x03" + good[1:],
            "bad flag": good[:1] + b"\x02" + good[2:],
            "short": good[:5],
            "truncated": good[:-1],
            "trailing bytes": good + b"\x00",
            "meta array": frame([(1, uuid_of(1), b"x", {})]).replace(b"{}", b"[]"),
            "meta nested": frame([(1, uuid_of(1), b"x", {"a": {"b": 1}})]),
            "meta bool": frame([(1, uuid_of(1), b"x", {"a": True})]),
            "meta not json": frame([(1, uuid_of(1), b"x", {})]).replace(b"{}", b"{x"),
            "meta NaN": frame([(1, uuid_of(1), b"x", {"a": 0})]).replace(b'"a": 0', b'"a": NaN'),
        }
        for name, data in bad.items():
            with self.assertRaises(ApiError, msg=name) as cm:
                sealed.parse_frame(data)
            self.assertEqual(cm.exception.failure, "bad_response", name)

    def test_a_count_larger_than_the_body_is_refused(self):
        data = bytearray(frame(rows(1)))
        data[2:6] = (50).to_bytes(4, "big")
        with self.assertRaises(ApiError):
            sealed.parse_frame(bytes(data))

    def test_tombstone_frames(self):
        more, rows_ = sealed.parse_tombstone_frame(tombstone_frame([(5, uuid_of(1), 3), (9, uuid_of(2), 1)], True))
        self.assertTrue(more)
        self.assertEqual(rows_, [sealed.Tombstone(5, uuid_of(1), 3), sealed.Tombstone(9, uuid_of(2), 1)])
        good = tombstone_frame([(5, uuid_of(1), 3)])
        for data in (good + b"\x00", good[:-1], b"\x02" + good[1:], good[:1] + b"\x07" + good[2:]):
            with self.assertRaises(ApiError):
                sealed.parse_tombstone_frame(data)


class Paging(unittest.TestCase):
    def test_pages_are_followed_by_the_last_seq_of_each(self):
        server = Server()
        for i in range(1, 8):
            server.put("transactions", i * 10, uuid_of(i), {}, {})
        server.page = 3
        client = ServerClient(server)
        recs = sealed.read_sealed(client, TOKEN, "transactions", 15)
        self.assertEqual([r.seq for r in recs], [20, 30, 40, 50, 60, 70])
        self.assertEqual(client.asked, [("transactions", "15"), ("transactions", "40")])

    def test_a_cursor_that_does_not_advance_fails_closed(self):
        client = Scripted([frame(rows(5), True), frame(rows(5), True)])
        with self.assertRaises(ApiError) as cm:
            sealed.read_sealed(client, TOKEN, "accounts", 0)
        self.assertEqual(cm.exception.failure, "bad_response")
        self.assertEqual(len(client.asked), 2)

    def test_has_more_with_an_empty_page_fails_closed(self):
        with self.assertRaises(ApiError) as cm:
            sealed.read_sealed(Scripted([frame([], True)]), TOKEN, "accounts", 0)
        self.assertEqual(cm.exception.failure, "bad_response")

    def test_a_page_below_the_cursor_fails_closed(self):
        with self.assertRaises(ApiError):
            sealed.read_sealed(Scripted([frame(rows(3), True)]), TOKEN, "accounts", 10)

    def test_a_runaway_server_stops_at_max_pages(self):
        answers = [frame(rows(i + 1), True) for i in range(sealed.MAX_PAGES + 5)]
        client = Scripted(answers)
        with self.assertRaises(ApiError) as cm:
            sealed.read_sealed(client, TOKEN, "accounts", 0)
        self.assertEqual(cm.exception.failure, "range_too_large")
        self.assertEqual(len(client.asked), sealed.MAX_PAGES)

    def test_a_bad_frame_on_a_later_page_discards_the_earlier_ones(self):
        with self.assertRaises(ApiError) as cm:
            sealed.read_sealed(Scripted([frame(rows(1, 2), True), b"\x02\x00junk"]), TOKEN, "accounts", 0)
        self.assertEqual(cm.exception.failure, "bad_response")

    def test_http_failures_keep_their_code(self):
        with self.assertRaises(ApiError) as cm:
            sealed.read_sealed(Scripted([ApiError("invalid_token")]), TOKEN, "accounts", 0)
        self.assertEqual(cm.exception.failure, "invalid_token")


def resync(floor):
    return ResyncRequired(json.dumps({"error": "resync_required", "floor": floor}).encode())


class Resync(unittest.TestCase):
    def test_restarts_once_from_the_floor(self):
        client = Scripted([resync("500"), tombstone_frame([(600, uuid_of(1), 3)])])
        got = sealed.read_tombstones(client, TOKEN, 10)
        self.assertEqual(got, [sealed.Tombstone(600, uuid_of(1), 3)])
        self.assertEqual([a[1] for a in client.asked], ["10", "500"])

    def test_a_second_resync_fails_closed(self):
        with self.assertRaises(ApiError) as cm:
            sealed.read_tombstones(Scripted([resync("500"), resync("900")]), TOKEN, 10)
        self.assertEqual(cm.exception.failure, "bad_response")

    def test_a_floor_that_is_not_above_the_cursor_or_not_a_number_fails_closed(self):
        for floor in ("10", "9", "x", "-5", "", "9223372036854775808", "1" * 20):
            with self.assertRaises(ApiError, msg=floor):
                sealed.read_tombstones(Scripted([resync(floor)]), TOKEN, 10)
        with self.assertRaises(ApiError):
            sealed.read_tombstones(Scripted([ResyncRequired(b'{"error":"other","floor":"500"}')]), TOKEN, 10)
        with self.assertRaises(ApiError):
            sealed.read_tombstones(Scripted([ResyncRequired(b"<html>")]), TOKEN, 10)


class Tombstones(unittest.TestCase):
    def recs(self, *pairs):
        return [sealed.Record(s, i, b"", {}) for s, i in pairs]

    def test_highest_seq_wins_per_table_and_id(self):
        records = self.recs((10, "a"), (20, "b"), (30, "c"))
        tombs = [sealed.Tombstone(15, "a", 3), sealed.Tombstone(25, "c", 3), sealed.Tombstone(5, "b", 3), sealed.Tombstone(99, "c", 1)]
        live = sealed.live_records(records, tombs, 3)
        self.assertEqual(sorted(r.id for r in live), ["b", "c"])  # a: tombstone later; b: record later; c: tombstone 25 < record 30
        self.assertEqual(sealed.removed_ids(records, tombs, 3), {"a"})
        self.assertEqual(sealed.removed_ids(records, tombs, 1), {"c"})  # another table's tombstone is another table's business

    def test_two_tombstones_for_one_id_in_one_table_the_later_one_decides(self):
        # tombstones at 10 and 30 around a record at 20: the highest (30) removes it, the lowest (10) would not
        records = self.recs((20, "a"))
        tombs = [sealed.Tombstone(30, "a", 3), sealed.Tombstone(10, "a", 3)]
        self.assertEqual(sealed.live_records(records, tombs, 3), [])
        self.assertEqual(sealed.removed_ids(records, tombs, 3), {"a"})
        tombs.reverse()
        self.assertEqual(sealed.live_records(records, tombs, 3), [])

    def test_a_row_seen_twice_keeps_its_latest_record(self):
        live = sealed.live_records(self.recs((10, "a"), (30, "a"), (20, "a")), [sealed.Tombstone(25, "a", 3)], 3)
        self.assertEqual([r.seq for r in live], [30])

    def test_a_tombstone_for_a_row_this_pull_never_saw_is_removed(self):
        self.assertEqual(sealed.removed_ids([], [sealed.Tombstone(5, "old", 3)], 3), {"old"})


def fresh_server():
    server = Server()
    for n in (1, 2):
        server.put("accounts", n, uuid_of(n), {"name": "Acct %d" % n, "mask": "00%d" % n, "balance_current": 10.0 * n}, {"account_type": "CHECKING", "institution_name": "Mikomo Bank"})
    server.put("balances", 5, uuid_of(50), {"balance_current": "10.00"}, {"account_id": uuid_of(1), "pulled_at": "2026-10-01T00:00:00.000Z"})
    for n in (1, 2, 3):
        server.put("transactions", 10 + n, uuid_of(100 + n), {"posted_at": "2026-09-0%d" % n, "description": "Cafe %d" % n, "amount": -n}, {"account_id": uuid_of(1 if n < 3 else 2), "status": "posted"})
    return server


def pull_with(server, cursors=None, choose=None, opener=None):
    opener = opener or FakeOpen(server)
    client = ServerClient(server)
    return sealed.pull(client, TOKEN, FakeUnlocked(), cursors or {}, choose, opener), opener, client


class Pull(unittest.TestCase):
    def test_a_first_pull_opens_everything_and_returns_the_cursors(self):
        server = fresh_server()
        server.tombstones = [(40, uuid_of(999), 3)]
        pulled, opener, client = pull_with(server)
        self.assertEqual(len(pulled.accounts), 2)
        self.assertEqual(len(pulled.balances), 1)
        self.assertEqual(len(pulled.transactions), 3)
        self.assertEqual(pulled.cursors, {"tombstones": "40", "balances": "5", "transactions": "13"})
        self.assertEqual(pulled.removed["transactions"], {uuid_of(999)})
        self.assertEqual(pulled.failed, 0)
        self.assertEqual(pulled.transactions[0]["accountId"], uuid_of(1))
        self.assertEqual(pulled.accounts[0]["current"], 10.0)

    def test_a_resumed_pull_asks_after_the_cursor_and_opens_only_what_is_new(self):
        server = fresh_server()
        first, _, _ = pull_with(server)
        server.put("transactions", 20, uuid_of(104), {"posted_at": "2026-09-09", "description": "New", "amount": -9}, {"account_id": uuid_of(1), "status": "posted"})
        cursors = sealed.clean_cursors(first.cursors)
        pulled, opener, client = pull_with(server, cursors)
        self.assertEqual([r["id"] for r in pulled.transactions], [uuid_of(104)])
        self.assertEqual(pulled.balances, [])
        self.assertEqual(pulled.cursors["transactions"], "20")
        self.assertEqual(pulled.cursors["balances"], "5")  # nothing new: it stays
        asked = dict(client.asked)
        self.assertEqual((asked["transactions"], asked["balances"], asked["tombstones"]), ("13", "5", "0"))
        self.assertIn(("transactions", uuid_of(104)), opener.opened)
        self.assertNotIn(("transactions", uuid_of(101)), opener.opened)

    def test_the_cursors_are_the_last_seq_not_the_count(self):
        server = Server()
        server.put("transactions", 1_000_000_000_000, uuid_of(1), {}, {"account_id": "x", "status": "posted"})
        pulled, _, _ = pull_with(server)
        self.assertEqual(pulled.cursors["transactions"], "1000000000000")

    def test_unticked_accounts_records_are_never_opened(self):
        server = fresh_server()
        pulled, opener, _ = pull_with(server, choose=lambda accounts: {uuid_of(2)})
        self.assertEqual([r["id"] for r in pulled.accounts], [uuid_of(2)])
        self.assertEqual([r["id"] for r in pulled.transactions], [uuid_of(103)])
        self.assertEqual(pulled.balances, [])
        self.assertEqual({i for t, i in opener.opened if t != "accounts"}, {uuid_of(103)})
        self.assertEqual(pulled.cursors["transactions"], "13")  # the cursor covers what was seen, ticked or not

    def test_a_record_that_will_not_open_is_skipped_and_its_cursor_stays(self):
        server = fresh_server()
        opener = FakeOpen(server)
        opener.fail = {uuid_of(102)}
        pulled, _, _ = pull_with(server, opener=opener)
        self.assertEqual(pulled.failed, 1)
        self.assertEqual(len(pulled.transactions), 2)
        self.assertNotIn("transactions", pulled.cursors)  # tried again next time
        self.assertEqual(pulled.cursors["balances"], "5")

    def test_an_account_that_will_not_open_holds_its_childrens_cursors_until_it_does(self):
        server = fresh_server()
        opener = FakeOpen(server)
        opener.fail = {uuid_of(1)}
        start = {"balances": 1, "transactions": 1}
        pulled, _, _ = pull_with(server, dict(start), choose=lambda accounts: {uuid_of(1), uuid_of(2)}, opener=opener)
        self.assertEqual(pulled.cursors, {"balances": "1", "transactions": "1"})
        self.assertEqual(pulled.failed, 1 + 1 + 2)  # the account, its balance, its two transactions
        self.assertEqual([r["id"] for r in pulled.transactions], [uuid_of(103)])
        later, _, _ = pull_with(server, sealed.clean_cursors(pulled.cursors), choose=lambda accounts: {a["id"] for a in accounts})
        self.assertEqual(later.failed, 0)
        self.assertEqual({r["id"] for r in later.transactions}, {uuid_of(101), uuid_of(102), uuid_of(103)})
        self.assertEqual([r["balanceId"] for r in later.balances], [uuid_of(50)])
        self.assertEqual(later.cursors, {"balances": "5", "transactions": "13"})

    def test_a_tombstone_later_than_a_pulled_record_removes_it_and_writes_nothing(self):
        server = fresh_server()
        server.tombstones = [(50, uuid_of(101), 3), (51, uuid_of(2), 1)]
        pulled, opener, _ = pull_with(server)
        self.assertEqual({r["id"] for r in pulled.transactions}, {uuid_of(102), uuid_of(103)})
        self.assertEqual(pulled.removed["transactions"], {uuid_of(101)})
        self.assertEqual([r["id"] for r in pulled.accounts], [uuid_of(1)])
        self.assertEqual(pulled.removed["accounts"], {uuid_of(2)})
        self.assertNotIn(("transactions", uuid_of(101)), opener.opened)

    def test_a_record_recreated_after_its_tombstone_stays(self):
        server = fresh_server()
        server.tombstones = [(12, uuid_of(101), 3)]  # record 101 has seq 11: deleted... and 102 re-created at 13 below
        server.put("transactions", 14, uuid_of(101), {"posted_at": "2026-09-01", "description": "Back", "amount": -1}, {"account_id": uuid_of(1), "status": "posted"})
        pulled, _, _ = pull_with(server)
        self.assertIn(uuid_of(101), {r["id"] for r in pulled.transactions})
        self.assertEqual(pulled.removed["transactions"], set())

    def test_only_the_three_tables_and_tombstones_are_asked_for(self):
        _, _, client = pull_with(fresh_server())
        self.assertEqual({t for t, _ in client.asked}, {"accounts", "balances", "transactions", "tombstones"})

    def test_the_opener_is_bound_to_tenant_table_and_id(self):
        server = fresh_server()
        seen = []
        real = FakeOpen(server)

        def spy(keyring, sealed_bytes, expected):
            seen.append(expected)
            return real(keyring, sealed_bytes, expected)

        pull_with(server, opener=spy)
        self.assertTrue(all(e["tenant"] == TENANT for e in seen))
        self.assertEqual({e["table"] for e in seen}, {"accounts", "account_balances", "transactions"})

    def test_a_bad_frame_anywhere_fails_before_anything_is_written(self):
        server = fresh_server()
        client = ServerClient(server)
        real = client.sealed_page
        client.sealed_page = lambda token, table, after, limit=1000: b"\x02\x01bad" if table == "transactions" else real(token, table, after, limit)
        doc = FakeCalc()
        writer = CalcWriter(doc, None, None)
        with self.assertRaises(ApiError) as cm:
            refresh(lambda pick: sealed.pull(client, TOKEN, FakeUnlocked(), {}, pick, FakeOpen(server)), writer)
        self.assertEqual(cm.exception.failure, "bad_response")
        self.assertFalse(doc.Sheets.hasByName("Transactions"))


HERE = os.path.dirname(os.path.abspath(__file__))
VECTORS = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "packages", "unseal", "vectors")


def setUpModule():
    from pane_ext import sodium

    sodium._default = sodium.Sodium(vendor_dir=os.path.join(os.path.dirname(HERE), "vendor"))


def tearDownModule():
    from pane_ext import sodium

    sodium._default = None


class RealRecords(unittest.TestCase):
    """The shared record vector (produced by the TypeScript packages), opened by pull() with the real opener."""

    def setUp(self):
        from pane_ext import sodium, unseal

        with open(os.path.join(VECTORS, "key-model-v1.json"), encoding="utf-8") as f:
            grant = json.load(f)["grant"]
        with open(os.path.join(VECTORS, "record-v1.json"), encoding="utf-8") as f:
            self.record = next(r for r in json.load(f)["records"] if r["table"] == "transactions")
        scalar = bytearray.fromhex(grant["deviceScalarHex"])
        self.unlocked = unseal.open_grant(bytes.fromhex(grant["boxHex"]), unseal.KeyPair(0, sodium.get().scalarmult_base(scalar), scalar))

    def client(self, row_id):
        sealed_bytes = bytes.fromhex(self.record["sealedHex"])
        meta = {"account_id": "acc", "status": "posted"}

        class C:
            def sealed_page(_, token, table, after, limit=1000):
                if table == "transactions":
                    return frame([(7, row_id, sealed_bytes, meta)])
                return tombstone_frame([]) if table == "tombstones" else frame([])

        return C()

    def test_a_vector_record_opens_bound_to_its_tenant_table_and_id(self):
        pulled = sealed.pull(self.client(self.record["id"]), TOKEN, self.unlocked, {})
        self.assertEqual((len(pulled.transactions), pulled.failed), (1, 0))
        self.assertEqual(pulled.transactions[0]["amount"], self.record["fields"]["amount"])
        self.assertEqual(pulled.transactions[0]["id"], self.record["id"])
        self.assertEqual(pulled.cursors["transactions"], "7")

    def test_a_record_served_under_another_id_does_not_open(self):
        pulled = sealed.pull(self.client(uuid_of(77)), TOKEN, self.unlocked, {})
        self.assertEqual((pulled.transactions, pulled.failed), ([], 1))
        self.assertNotIn("transactions", pulled.cursors)


class Calc:
    """A Controller wired to the host mock, a FakeCalc, and an in-memory cursor store."""

    def __init__(self, server, cursors=None, selection=None, tenant=TENANT, origin=ORIGIN):
        self.server, self.doc, self.cursors, self.ui = server, FakeCalc(), cursors or MemoryCursors(), FakeUi()
        self.client = ServerClient(server)
        self.opener = FakeOpen(server)
        store = TokenStore(FakePasswords(master=True), tempdir())
        store.save(origin, TOKEN, "2027-01-01T00:00:00Z")
        writer = CalcWriter(self.doc, None, None)
        enrolment = FakeEnrolment()
        self.enrolment = enrolment
        self.controller = Controller(self.ui, store, lambda o: self.client, lambda: writer, lambda: selection, lambda o: enrolment, lambda: self.cursors, self.opener)

    def refresh(self):
        self.client.asked.clear()
        self.opener.opened.clear()
        self.controller.refresh()
        return self.ui.messages[-1]

    def ids(self, sheet, column):
        return [r[column] for r in self.doc.sheet(sheet).rows()[1:]]


class EndToEnd(unittest.TestCase):
    def test_second_refresh_is_incremental_and_deletions_leave_the_sheets(self):
        server = fresh_server()
        calc = Calc(server)
        self.assertEqual(calc.refresh()[0], "info")
        self.assertEqual(calc.ids("Transactions", 5), [uuid_of(101), uuid_of(102), uuid_of(103)])
        stored = calc.cursors.load()
        self.assertEqual(stored, {"tenantId": TENANT, "origin": ORIGIN, "cursors": {"balances": "5", "transactions": "13"}})
        # the server deletes one transaction and one balance, and adds a transaction
        server.tables["transactions"] = [r for r in server.tables["transactions"] if r[1] != uuid_of(102)]
        server.tables["balances"] = []
        server.tombstones = [(30, uuid_of(102), 3), (31, uuid_of(50), 2)]
        server.put("transactions", 20, uuid_of(104), {"posted_at": "2026-09-09", "description": "New", "amount": -9}, {"account_id": uuid_of(1), "status": "posted"})
        message = calc.refresh()
        self.assertEqual(message[0], "info")
        self.assertIn("2 rows that were deleted in Cellar were removed", message[1])
        self.assertEqual(calc.ids("Transactions", 5), [uuid_of(101), uuid_of(103), uuid_of(104)])
        self.assertEqual(calc.ids("Balance History", 5), [])
        self.assertEqual(calc.opener.opened.count(("transactions", uuid_of(101))), 0)  # not opened again
        self.assertEqual(calc.cursors.load()["cursors"], {"balances": "5", "transactions": "20", "tombstones": "31"})
        # a third refresh with nothing new changes nothing and asks after the stored seqs
        before = {n: calc.doc.sheet(n).rows() for n in ("Transactions", "Accounts", "Balance History")}
        calc.refresh()
        self.assertEqual({n: calc.doc.sheet(n).rows() for n in before}, before)
        asked = dict(calc.client.asked)
        self.assertEqual((asked["transactions"], asked["tombstones"]), ("20", "31"))

    def test_the_stored_cursor_holds_only_seqs_tenant_and_origin(self):
        calc = Calc(fresh_server())
        calc.refresh()
        text = json.dumps(calc.cursors.load())
        self.assertNotIn(TOKEN, text)
        self.assertNotIn("Cafe", text)
        self.assertEqual(set(calc.cursors.load()), {"tenantId", "origin", "cursors"})

    def test_a_different_tenant_resyncs_fully(self):
        server = fresh_server()
        calc = Calc(server)
        calc.cursors.save({"tenantId": "00000000-0000-4000-8000-0000000000ff", "origin": ORIGIN, "cursors": {"balances": "5", "transactions": "13", "tombstones": "0"}})
        calc.refresh()
        self.assertEqual(len(calc.ids("Transactions", 5)), 3)  # the cursor of another tenant was not used
        self.assertEqual(dict(calc.client.asked)["transactions"], "0")
        self.assertEqual(calc.cursors.load()["tenantId"], TENANT)

    def test_a_different_origin_resyncs_fully(self):
        calc = Calc(fresh_server())
        calc.cursors.save({"tenantId": TENANT, "origin": "https://other.example", "cursors": {"balances": "5", "transactions": "13"}})
        calc.refresh()
        self.assertEqual(dict(calc.client.asked)["transactions"], "0")
        self.assertEqual(len(calc.ids("Transactions", 5)), 3)

    def test_a_garbled_stored_cursor_is_ignored(self):
        calc = Calc(fresh_server())
        calc.cursors.save({"tenantId": TENANT, "origin": ORIGIN, "cursors": {"transactions": "-1", "balances": 5, "evil": "7", "tombstones": "9" * 30}})
        calc.refresh()
        self.assertEqual(dict(calc.client.asked)["transactions"], "0")

    def test_a_failed_refresh_keeps_the_cursor_and_the_sheets(self):
        server = fresh_server()
        calc = Calc(server)
        calc.refresh()
        saved = dict(calc.cursors.load())
        rows = calc.doc.sheet("Transactions").rows()
        real = calc.client.sealed_page
        calc.client.sealed_page = lambda *a, **k: (_ for _ in ()).throw(ApiError("rate_limited"))
        self.assertEqual(calc.refresh()[0], "error")
        self.assertEqual(calc.cursors.load(), saved)
        self.assertEqual(calc.doc.sheet("Transactions").rows(), rows)
        calc.client.sealed_page = real

    def test_changing_the_account_choice_resets_the_cursors(self):
        from pane_ext.selection import MemorySelection

        server = fresh_server()
        selection = MemorySelection()
        calc = Calc(server, selection=selection)
        calc.refresh()
        self.assertTrue(calc.cursors.load())
        calc.ui.pick_answer = {uuid_of(1)}
        calc.controller.accounts()
        self.assertIsNone(calc.cursors.load())
        calc.refresh()
        self.assertEqual(dict(calc.client.asked)["transactions"], "0")  # a full pull, as the choice changed
        self.assertEqual(calc.cursors.load()["cursors"]["transactions"], "13")
        calc.ui.pick_answer = {uuid_of(1)}  # the same choice again: nothing to reset
        calc.controller.accounts()
        self.assertIsNotNone(calc.cursors.load())

    def test_a_failure_shows_fixed_text(self):
        calc = Calc(fresh_server())
        calc.client.sealed_page = lambda *a, **k: b"\x02\x00"
        kind, text = calc.refresh()
        self.assertEqual(kind, "error")
        self.assertIn("does not understand", text)
        self.assertNotIn("\\x02", text)


class FakeProps:
    """The UserDefinedProperties slice DocumentCursors uses."""

    def __init__(self):
        self.values = {}

    @property
    def PropertySetInfo(self):
        return self

    def hasPropertyByName(self, name):
        return name in self.values

    def getPropertyValue(self, name):
        return self.values[name]

    def setPropertyValue(self, name, value):
        assert name in self.values
        self.values[name] = value

    def addProperty(self, name, attrs, value):
        assert name not in self.values
        self.values[name] = value

    def removeProperty(self, name):
        del self.values[name]


class DocStub:
    def __init__(self):
        self.props = FakeProps()
        self.DocumentProperties = type("DP", (), {"UserDefinedProperties": self.props})()


class DocumentCursorStore(unittest.TestCase):
    def test_round_trip_in_the_document_properties_and_nothing_else_is_kept(self):
        doc = DocStub()
        store = DocumentCursors(doc)
        self.assertIsNone(store.load())
        store.save({"tenantId": TENANT, "origin": ORIGIN, "cursors": {"transactions": "9"}, "token": "never stored"})
        store.save({"tenantId": TENANT, "origin": ORIGIN, "cursors": {"transactions": "10"}})  # a second save updates in place
        self.assertEqual(DocumentCursors(doc).load(), {"tenantId": TENANT, "origin": ORIGIN, "cursors": {"transactions": "10"}})
        self.assertEqual(list(doc.props.values), [PROPERTY])
        self.assertNotIn("never stored", doc.props.values[PROPERTY])
        store.clear()
        self.assertIsNone(store.load())
        store.clear()  # clearing nothing is fine

    def test_junk_in_the_property_reads_as_nothing(self):
        doc = DocStub()
        doc.props.values[PROPERTY] = "{nope"
        self.assertIsNone(DocumentCursors(doc).load())
        doc.props.values[PROPERTY] = "[1]"
        self.assertIsNone(DocumentCursors(doc).load())
        self.assertEqual(cursors_for(MemoryCursors(), TENANT, ORIGIN), {})


class Lint(unittest.TestCase):
    def test_the_plaintext_export_paths_are_refused_in_the_extension(self):
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "lint.py")
        spec = importlib.util.spec_from_file_location("pane_lint", path)
        lint = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(lint)
        for route in ("/export/v1/accounts?format=json", "/export/v1/balances", "/export/v1/transactions?limit=1"):
            self.assertTrue(any(re.search(p, route) for p, _ in lint.FORBIDDEN), route)
        for route in ("/export/v1/sealed?table=accounts", "/export/v1/pair", "/export/v1/token/revoke", "/export/v1/keys/state"):
            self.assertFalse(any(re.search(p, route) for p, why in lint.FORBIDDEN if "retired" in why), route)

    def run_lint_over(self, name, source):
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "lint.py")
        spec = importlib.util.spec_from_file_location("pane_lint_ctypes", path)
        lint = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(lint)
        d = tempdir()
        self.addCleanup(shutil.rmtree, d, True)
        with open(os.path.join(d, name), "w", encoding="utf-8") as f:
            f.write(source)
        lint.ROOT, lint.SCAN_DIRS = d, [d]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = lint.main()
        return code, out.getvalue()

    def test_ctypes_is_refused_outside_the_allowlist_and_accepted_inside_it(self):
        source = "import ctypes\n\nVALUE = 1\n"
        code, out = self.run_lint_over("stray.py", source)
        self.assertEqual(code, 1)
        self.assertIn("ctypes may only be imported by", out)
        code, out = self.run_lint_over("sodium.py", source)
        self.assertEqual((code, out.strip()), (0, "lint ok"))

    def test_no_source_file_names_a_plaintext_route(self):
        root = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src")
        for base, _, names in os.walk(root):
            for name in names:
                if name.endswith(".py"):
                    text = open(os.path.join(base, name), encoding="utf-8").read()
                    self.assertIsNone(re.search(r"/export/v1/(accounts|balances|transactions)\b", text), name)


if __name__ == "__main__":
    unittest.main()
