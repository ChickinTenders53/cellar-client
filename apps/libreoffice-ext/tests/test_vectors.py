"""PRI-959: cross-language known-answer tests. Everything below was sealed and framed by the TypeScript packages
(gen-sealed-v1.mts) and must open here byte for byte, with the real libsodium and no fakes. The TypeScript twin is
packages/unseal/integration/sealed-vectors.test.ts. Synthetic data only."""

import os
import unittest

import support  # noqa: F401  (sets sys.path)
from vectors import DEVICE_SCALAR, GRANT, SEALED, TENANT

from pane_ext import sealed, sodium, unseal
from pane_ext.unseal import KeyPair, UnsealError

VENDOR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "vendor")


def setUpModule():
    sodium._default = sodium.Sodium(vendor_dir=VENDOR)


def tearDownModule():
    sodium._default = None


def unlocked():
    scalar = bytearray.fromhex(DEVICE_SCALAR)
    return unseal.open_grant(GRANT, KeyPair(0, sodium.get().scalarmult_base(scalar), scalar))


def ctx_of(row):
    return {"tenant": TENANT, "table": row["binding"], "id": row["id"]}


class RowsOpen(unittest.TestCase):
    def test_every_row_opens_to_its_fields(self):
        keys = unlocked()
        self.assertEqual(keys.tenant, TENANT)
        self.assertGreaterEqual(len(SEALED["rows"]), 7)
        for r in SEALED["rows"]:
            fields = unseal.open_record(keys.keyring, bytes.fromhex(r["sealedHex"]), ctx_of(r))
            self.assertEqual(fields, r["fields"], "%s %s" % (r["table"], r["id"]))

    def test_every_must_fail_case_fails_with_its_code(self):
        keys = unlocked()
        self.assertGreaterEqual(len(SEALED["negative"]), 4)
        for n in SEALED["negative"]:
            with self.assertRaises(UnsealError, msg=n["name"]) as cm:
                unseal.open_record(keys.keyring, bytes.fromhex(n["sealedHex"]), {"tenant": n["tenant"], "table": n["table"], "id": n["id"]})
            self.assertEqual(cm.exception.code, n["expect"], n["name"])


class FramesParse(unittest.TestCase):
    def test_every_frame_parses_to_the_rows_it_was_built_from(self):
        checked = 0
        for key, frame_hex in SEALED["frames"].items():
            table, rest = key.split("@")
            after, batch = (int(x) for x in rest.split("#"))
            data = bytes.fromhex(frame_hex)
            if table == "tombstones":
                more, rows = sealed.parse_tombstone_frame(data)
                want = [(t["seq"], t["id"], t["tbl"]) for t in SEALED["tombstones"] if t["seq"] > after and t["batch"] <= batch]
                self.assertEqual([tuple(r) for r in rows], want, key)
            else:
                more, rows = sealed.parse_frame(data)
                want = [r for r in SEALED["rows"] if r["table"] == table and r["seq"] > after and r["batch"] <= batch]
                self.assertEqual([(r.seq, r.id, r.sealed.hex(), dict(r.meta)) for r in rows], [(w["seq"], w["id"], w["sealedHex"], w["meta"]) for w in want], key)
            self.assertFalse(more, key)
            checked += 1
        self.assertGreaterEqual(checked, 9)


class VectorClient:
    """Serves the committed frames for a batch, the way the host mock does, and logs what it was asked."""

    def __init__(self, batch):
        self.batch, self.asked = batch, []

    def sealed_page(self, token, table, after, limit=1000):
        self.asked.append((table, after))
        return bytes.fromhex(SEALED["frames"]["%s@%s#%d" % (table, after, self.batch)])


class PullFromVectors(unittest.TestCase):
    def test_first_pull_then_delta_with_a_tombstone(self):
        keys = unlocked()
        first = sealed.pull(VectorClient(1), "t", keys, {}, None, unseal.open_record)
        self.assertEqual(first.failed, 0)
        self.assertEqual(sorted(r["id"] for r in first.transactions), sorted(r["id"] for r in SEALED["rows"] if r["table"] == "transactions" and r["batch"] == 1))
        self.assertEqual(len(first.accounts), 2)
        self.assertEqual(first.cursors, {"balances": "3", "transactions": "6"})
        client = VectorClient(2)
        second = sealed.pull(client, "t", keys, {k: int(v) for k, v in first.cursors.items()}, None, unseal.open_record)
        self.assertEqual([r["id"] for r in second.transactions], [r["id"] for r in SEALED["rows"] if r["table"] == "transactions" and r["batch"] == 2])
        self.assertEqual(second.removed["transactions"], {t["id"] for t in SEALED["tombstones"]})
        self.assertIn(("transactions", "6"), client.asked)
        self.assertEqual(second.cursors["tombstones"], "100")
        self.assertEqual(second.failed, 0)


if __name__ == "__main__":
    unittest.main()
