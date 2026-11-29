import json
import os
import sys
import unittest
from unittest import mock

import support  # noqa: F401  (sets sys.path)

from pane_ext import keychain
from pane_ext.keychain import KeychainError

ORIGIN = "https://pane.example.ts.net"
TENANT = "00000000-0000-4000-8000-000000000001"
BLOB = json.dumps({"deviceId": "dev-synthetic", "version": 1, "publicKey": "AAAA", "privateKey": "BBBB"}).encode()


class FakeBackend(keychain.Backend):
    """In-memory stand-in, injected by patching `_select_backend`; shipped code has no way to do this."""

    def __init__(self):
        self.items = {}

    def put(self, origin, tenant_id, secret):
        self.items[(keychain.service_for(origin), tenant_id)] = secret

    def get(self, origin, tenant_id):
        return self.items.get((keychain.service_for(origin), tenant_id))

    def delete(self, origin, tenant_id):
        self.items.pop((keychain.service_for(origin), tenant_id), None)


class WithFake(unittest.TestCase):
    def setUp(self):
        self.fake = FakeBackend()
        p = mock.patch.object(keychain, "_select_backend", return_value=self.fake)
        p.start()
        self.addCleanup(p.stop)
        keychain._backend = None
        self.addCleanup(setattr, keychain, "_backend", None)


class RoundTrip(WithFake):
    def test_put_get_overwrite_delete(self):
        self.assertIsNone(keychain.get(ORIGIN, TENANT))
        keychain.put(ORIGIN, TENANT, BLOB)
        self.assertEqual(keychain.get(ORIGIN, TENANT), BLOB)
        keychain.put(ORIGIN, TENANT, b'{"v":2}')
        self.assertEqual(keychain.get(ORIGIN, TENANT), b'{"v":2}')
        keychain.delete(ORIGIN, TENANT)
        self.assertIsNone(keychain.get(ORIGIN, TENANT))
        keychain.delete(ORIGIN, TENANT)  # deleting a missing item is fine

    def test_keyed_on_origin_and_tenant(self):
        keychain.put(ORIGIN, TENANT, BLOB)
        self.assertIsNone(keychain.get(ORIGIN, "other-tenant"))
        self.assertIsNone(keychain.get("https://other.example", TENANT))

    def test_label_and_service(self):
        self.assertEqual(keychain.label_for(ORIGIN), "Cellar LibreOffice device key (https://pane.example.ts.net)")
        self.assertIn(ORIGIN, keychain.service_for(ORIGIN))

    def test_bad_arguments(self):
        for origin, tenant, secret in [("", TENANT, BLOB), (ORIGIN, "", BLOB), (ORIGIN, "a\x00b", BLOB),
                                       (None, TENANT, BLOB), (ORIGIN, TENANT, b""), (ORIGIN, TENANT, "text"),
                                       (ORIGIN, TENANT, b"x" * (keychain.MAX_SECRET_BYTES + 1)),
                                       ("A", "B|C", BLOB), ("A|B", "C", BLOB)]:
            with self.assertRaises(KeychainError) as cm:
                keychain.put(origin, tenant, secret)
            self.assertEqual(cm.exception.code, keychain.BAD_ARGUMENT)
        self.assertEqual(self.fake.items, {})


class Unavailable(unittest.TestCase):
    def setUp(self):
        keychain._backend = None
        self.addCleanup(setattr, keychain, "_backend", None)

    def test_no_backend_raises_and_writes_nothing(self):
        with mock.patch.object(keychain, "sys", mock.Mock(platform="plan9")):
            for call in (lambda: keychain.put(ORIGIN, TENANT, BLOB), lambda: keychain.get(ORIGIN, TENANT),
                         lambda: keychain.delete(ORIGIN, TENANT)):
                with self.assertRaises(KeychainError) as cm:
                    call()
                self.assertEqual(cm.exception.code, "keychain_unavailable")

    def test_library_missing_is_unavailable(self):
        with mock.patch.object(keychain, "sys", mock.Mock(platform="linux")), \
                mock.patch.object(keychain.ctypes, "CDLL", side_effect=OSError("no libsecret")):
            with self.assertRaises(KeychainError) as cm:
                keychain.get(ORIGIN, TENANT)
            self.assertEqual(cm.exception.code, "keychain_unavailable")

    def test_no_file_fallback(self):
        import ast

        with open(keychain.__file__) as f:
            tree = ast.parse(f.read())
        imported = {a.name.split(".")[0] for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
        imported |= {n.module.split(".")[0] for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module}
        self.assertFalse(imported & {"tempfile", "subprocess", "shutil", "os", "pathlib", "logging"}, imported)
        calls = {n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
        self.assertFalse(calls & {"open", "print"}, calls)


class NoLeaks(WithFake):
    def test_errors_never_carry_the_value(self):
        class Boom(FakeBackend):
            def put(self, *a):
                raise KeychainError(keychain.FAILED, -1)

        self.fake = Boom()
        with mock.patch.object(keychain, "_select_backend", return_value=self.fake):
            keychain._backend = None
            with self.assertRaises(KeychainError) as cm:
                keychain.put(ORIGIN, TENANT, BLOB)
        self.assertNotIn(b"dev-synthetic", str(cm.exception).encode())
        self.assertNotIn(b"dev-synthetic", repr(cm.exception).encode())


class Mappers(unittest.TestCase):
    """Pure mappers: a store that exists but cannot be reached is unavailable, anything else is failed."""

    def test_mac(self):
        for status in (-25291, -25294, -25308):
            self.assertEqual(keychain._map_mac(status), keychain.UNAVAILABLE)
        for status in (-25293, -50, 1):
            self.assertEqual(keychain._map_mac(status), keychain.FAILED)

    def test_windows(self):
        self.assertEqual(keychain._map_windows(1312), keychain.UNAVAILABLE)
        for err in (5, 1168, 0):
            self.assertEqual(keychain._map_windows(err), keychain.FAILED)

    def test_linux(self):
        dbus_q, io_q = 111, 222  # fake quark values
        self.assertEqual(keychain._map_linux(dbus_q, dbus_q, io_q), keychain.UNAVAILABLE)
        self.assertEqual(keychain._map_linux(io_q, dbus_q, io_q), keychain.UNAVAILABLE)
        self.assertEqual(keychain._map_linux(333, dbus_q, io_q), keychain.FAILED)
        self.assertEqual(keychain._map_linux(0, 0, 0), keychain.FAILED)


REAL = sys.platform in ("darwin", "linux") and os.environ.get("PANE_KEYCHAIN_REAL") == "1"
NO_BUS = sys.platform == "linux" and not os.environ.get("DBUS_SESSION_BUS_ADDRESS")


@unittest.skipUnless(REAL, "set PANE_KEYCHAIN_REAL=1 on a Mac with a login keychain, or in scripts/heavy/keychain-linux.sh")
class RealKeychain(unittest.TestCase):
    def setUp(self):
        keychain._backend = None
        self.addCleanup(setattr, keychain, "_backend", None)

    @unittest.skipIf(NO_BUS, "no session bus: test_no_daemon_is_unavailable covers this pass")
    def test_round_trip(self):
        origin, tenant = "https://pri956-test.invalid", "synthetic-tenant"
        keychain.delete(origin, tenant)
        self.addCleanup(keychain.delete, origin, tenant)
        self.assertIsNone(keychain.get(origin, tenant))
        keychain.put(origin, tenant, BLOB)
        self.assertEqual(keychain.get(origin, tenant), BLOB)
        keychain.put(origin, tenant, b'{"v":2}')
        self.assertEqual(keychain.get(origin, tenant), b'{"v":2}')
        keychain.delete(origin, tenant)
        self.assertIsNone(keychain.get(origin, tenant))

    @unittest.skipUnless(NO_BUS, "Linux with no session bus only (the heavy job runs this as a second pass)")
    def test_no_daemon_is_unavailable(self):
        for call in (lambda: keychain.put("https://pri956-test.invalid", "synthetic-tenant", BLOB),
                     lambda: keychain.get("https://pri956-test.invalid", "synthetic-tenant")):
            with self.assertRaises(KeychainError) as cm:
                call()
            self.assertEqual(cm.exception.code, keychain.UNAVAILABLE)


if __name__ == "__main__":
    unittest.main()
