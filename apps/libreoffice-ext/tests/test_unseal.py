"""PRI-955: the Python port of the client key model and the libsodium loader. Synthetic vectors only.

Positive cases are the shared vectors packages/unseal/vectors/key-model-v1.json (grant, safety codes) and
record-v1.json (sealed records), both produced by the TypeScript packages. Negative cases all have to fail
closed with a code and no plaintext."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import support  # noqa: F401  (sets sys.path)

from pane_ext import bip39, sodium, unseal
from pane_ext.unseal import KeyPair, UnsealError

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.dirname(HERE)
VENDOR = os.path.join(EXT, "vendor")
VECTORS = os.path.join(os.path.dirname(os.path.dirname(EXT)), "packages", "unseal", "vectors")

with open(os.path.join(VECTORS, "key-model-v1.json"), encoding="utf-8") as f:
    KEY_MODEL = json.load(f)
with open(os.path.join(VECTORS, "record-v1.json"), encoding="utf-8") as f:
    RECORDS = json.load(f)["records"]

TENANT = KEY_MODEL["grant"]["tenant"]
UPPER_TENANT = "00000000-0000-4000-8000-00000000000A"  # uuids are lowercase only


def setUpModule():
    # The extension finds vendor/ next to pane_ext/ inside the .oxt; in the source tree it is one level up.
    sodium._default = sodium.Sodium(vendor_dir=VENDOR)


def tearDownModule():
    sodium._default = None


def device_pair():
    scalar = bytearray.fromhex(KEY_MODEL["grant"]["deviceScalarHex"])
    return KeyPair(0, sodium.get().scalarmult_base(scalar), scalar)


def grant_bytes():
    return bytes.fromhex(KEY_MODEL["grant"]["boxHex"])


def keyring():
    return unseal.open_grant(grant_bytes(), device_pair()).keyring


class Wordlist(unittest.TestCase):
    def test_pinned(self):
        self.assertEqual(len(bip39.WORDLIST), 2048)
        digest = hashlib.sha256(("\n".join(bip39.WORDLIST) + "\n").encode()).hexdigest()
        self.assertEqual(digest, "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda")


class SafetyCode(unittest.TestCase):
    def test_vectors(self):
        for v in KEY_MODEL["safetyCode"]:
            self.assertEqual(unseal.safety_code(v["tenant"], bytes.fromhex(v["devicePubHex"])), v["words"])

    def test_bad_input(self):
        pub = bytes(32)
        for tenant in ["", "not-a-uuid", UPPER_TENANT, None]:
            with self.assertRaises(UnsealError) as cm:
                unseal.safety_code(tenant, pub)
            self.assertEqual(cm.exception.code, "bad_context")
        for bad in [bytes(31), bytes(33), None, bytearray(32)]:
            with self.assertRaises(UnsealError) as cm:
                unseal.safety_code(TENANT, bad)
            self.assertEqual(cm.exception.code, "bad_grant")


class Keys(unittest.TestCase):
    def test_generate(self):
        a, b = unseal.generate_keypair(), unseal.generate_keypair()
        self.assertEqual(len(a.public), 32)
        self.assertEqual(len(a.private), 32)
        self.assertIsInstance(a.private, bytearray)
        self.assertEqual(sodium.get().scalarmult_base(a.private), a.public)
        self.assertNotEqual(a.public, b.public)
        self.assertNotEqual(bytes(a.private), bytes(b.private))

    def test_wipe(self):
        a = unseal.generate_keypair()
        self.assertTrue(any(a.private))
        a.wipe()
        self.assertEqual(bytes(a.private), bytes(32))

    def test_memcmp(self):
        s = sodium.get()
        self.assertTrue(s.memcmp(b"abc", b"abc"))
        self.assertFalse(s.memcmp(b"abc", b"abd"))
        self.assertFalse(s.memcmp(b"abc", b"ab"))


class Grant(unittest.TestCase):
    def test_vector(self):
        u = unseal.open_grant(grant_bytes(), device_pair())
        self.assertEqual(u.tenant, TENANT)
        self.assertEqual(sorted(u.keyring), sorted(t["version"] for t in KEY_MODEL["grant"]["tsk"]))
        for t in KEY_MODEL["grant"]["tsk"]:
            k = u.keyring[t["version"]]
            self.assertEqual(bytes(k.private), bytes.fromhex(t["scalarHex"]))
            self.assertEqual(k.public, bytes.fromhex(t["pubHex"]))
        u.wipe()
        self.assertTrue(all(not any(k.private) for k in u.keyring.values()))

    def test_tampered(self):
        g = bytearray(grant_bytes())
        for i in (0, 31, 32, 40, 47, len(g) // 2, len(g) - 1):
            bad = bytearray(g)
            bad[i] ^= 0x01
            with self.assertRaises(UnsealError) as cm:
                unseal.open_grant(bytes(bad), device_pair())
            self.assertEqual(cm.exception.code, "bad_grant", i)

    def test_truncated_and_junk(self):
        g = grant_bytes()
        for bad in [b"", g[:47], g[:-1], g + b"\x00", b"\x00" * len(g), "text", None]:
            with self.assertRaises(UnsealError) as cm:
                unseal.open_grant(bad, device_pair())
            self.assertEqual(cm.exception.code, "bad_grant")

    def test_wrong_device_key(self):
        other = unseal.generate_keypair()
        with self.assertRaises(UnsealError) as cm:
            unseal.open_grant(grant_bytes(), other)
        self.assertEqual(cm.exception.code, "bad_grant")

    def test_device_key_that_is_not_a_pair(self):
        d = device_pair()
        for bad in [KeyPair(0, bytes(32), d.private), KeyPair(0, d.public, bytearray(32)), KeyPair(0, d.public[:31], d.private)]:
            with self.assertRaises(UnsealError) as cm:
                unseal.open_grant(grant_bytes(), bad)
            self.assertEqual(cm.exception.code, "bad_grant")


class GrantBody(unittest.TestCase):
    """The body parser is where a planted or malformed grant would be caught, so it gets crafted bodies directly."""

    def body(self, **over):
        k = KEY_MODEL["grant"]["tsk"][0]
        import base64

        pub = base64.b64encode(bytes.fromhex(k["pubHex"])).decode()
        priv = base64.b64encode(bytes.fromhex(k["scalarHex"])).decode()
        b = {"v": 1, "tenant": TENANT, "keys": [{"version": k["version"], "pub": pub, "priv": priv}]}
        b.update(over)
        return b

    def parse(self, body):
        text = body if isinstance(body, bytes) else json.dumps(body).encode()
        return unseal._parse_grant_body(text)

    def test_accepts_a_good_body(self):
        self.assertEqual(self.parse(self.body()).tenant, TENANT)

    def test_refuses(self):
        good = self.body()["keys"][0]
        cases = {
            "wrong v": self.body(v=2),
            "bool v": self.body(v=True),
            "bad tenant": self.body(tenant="nope"),
            "upper tenant": self.body(tenant=UPPER_TENANT),
            "no keys": self.body(keys=[]),
            "keys not a list": self.body(keys={}),
            "duplicate version": self.body(keys=[good, dict(good)]),
            "version 0": self.body(keys=[dict(good, version=0)]),
            "version too big": self.body(keys=[dict(good, version=65536)]),
            "version bool": self.body(keys=[dict(good, version=True)]),
            "planted pair": self.body(keys=[dict(good, pub=self.body()["keys"][0]["pub"][:-3] + "AA=")]),
            "pub not base64": self.body(keys=[dict(good, pub="***")]),
            "priv wrong length": self.body(keys=[dict(good, priv="AAAA")]),
            "missing priv": self.body(keys=[{"version": 2, "pub": good["pub"]}]),
        }
        for name, body in cases.items():
            with self.assertRaises(UnsealError, msg=name) as cm:
                self.parse(body)
            self.assertEqual(cm.exception.code, "bad_grant", name)
        for raw in [b"", b"not json", b"\xff\xfe", b"[]", b"null", b'{"v":NaN}']:
            with self.assertRaises(UnsealError) as cm:
                self.parse(raw)
            self.assertEqual(cm.exception.code, "bad_grant", raw)


class Records(unittest.TestCase):
    def test_vectors(self):
        ring = keyring()
        self.assertGreaterEqual(len(RECORDS), 3)
        for r in RECORDS:
            fields = unseal.open_record(ring, bytes.fromhex(r["sealedHex"]), {"tenant": r["tenant"], "table": r["table"], "id": r["id"]})
            self.assertEqual(fields, r["fields"], r["name"])

    def rec(self, i=0):
        r = RECORDS[i]
        return bytes.fromhex(r["sealedHex"]), {"tenant": r["tenant"], "table": r["table"], "id": r["id"]}

    def fails(self, code, ring, sealed, expected, msg=None):
        with self.assertRaises(UnsealError, msg=msg) as cm:
            unseal.open_record(ring, sealed, expected)
        self.assertEqual(cm.exception.code, code, msg)

    def test_context_mismatch(self):
        ring, (sealed, ctx) = keyring(), self.rec()
        other = "00000000-0000-4000-8000-0000000000ff"
        self.fails("context_mismatch", ring, sealed, dict(ctx, tenant=other), "tenant")
        self.fails("context_mismatch", ring, sealed, dict(ctx, id=other), "id")
        self.fails("context_mismatch", ring, sealed, dict(ctx, table="accounts"), "table")

    def test_bad_context(self):
        ring, (sealed, ctx) = keyring(), self.rec()
        for bad in [dict(ctx, tenant="x"), dict(ctx, id="x"), dict(ctx, table="Bad Table"), dict(ctx, table=""), {}, None, "x"]:
            self.fails("bad_context", ring, sealed, bad, repr(bad))

    def test_truncated(self):
        ring, (sealed, ctx) = keyring(), self.rec()
        for n in [0, 1, 2, 3, 4, 50, 51, len(sealed) - 1]:
            self.fails("unknown_format" if n <= 3 else "open_failed", ring, sealed[:n], ctx, "len %d" % n)

    def test_unknown_format(self):
        ring, (sealed, ctx) = keyring(), self.rec()
        for first in (0x00, 0x02, 0xFF):
            self.fails("unknown_format", ring, bytes([first]) + sealed[1:], ctx, "format %d" % first)
        self.fails("unknown_format", ring, sealed[:1] + b"\x00\x00" + sealed[3:], ctx, "version 0")
        self.fails("unknown_format", ring, "text", ctx)
        self.fails("unknown_format", ring, None, ctx)

    def test_unknown_key_version(self):
        ring, (sealed, ctx) = keyring(), self.rec()
        self.fails("unknown_key_version", ring, sealed[:1] + b"\x00\x63" + sealed[3:], ctx)
        self.fails("unknown_key_version", {}, sealed, ctx)

    def test_tampered(self):
        ring, (sealed, ctx) = keyring(), self.rec()
        for i in (3, 20, 34, 35, 60, len(sealed) - 1):
            bad = bytearray(sealed)
            bad[i] ^= 0x80
            self.fails("open_failed", ring, bytes(bad), ctx, "byte %d" % i)

    def test_wrong_keys(self):
        sealed, ctx = self.rec()
        other = unseal.generate_keypair(2)
        self.fails("open_failed", {2: other}, sealed, ctx)
        # the right public key with a private key that does not match is the same failure, never a partial open
        good = keyring()[2]
        self.fails("open_failed", {2: KeyPair(2, good.public, bytearray(32))}, sealed, ctx)

    def test_huge_integer_field_is_open_failed(self):
        # 1 followed by 400 zeros is not a finite float: math.isfinite raises OverflowError, which must not escape.
        huge = int("1" + "0" * 400)
        self.assertFalse(unseal._is_valid_fields({"a": huge}))
        self.assertFalse(unseal._is_valid_fields({"a": -huge}))
        ring, (sealed, ctx) = keyring(), self.rec()
        body = {"v": 1, "tenant": ctx["tenant"], "table": ctx["table"], "id": ctx["id"], "f": {"amount": huge}}
        real = unseal._parse_json
        unseal._parse_json = lambda text: body
        try:
            self.fails("open_failed", ring, sealed, ctx)
        finally:
            unseal._parse_json = real

    def test_deeply_nested_body_fails_closed(self):
        # RecursionError is not a ValueError: it must not escape either body parser as a raw exception.
        deep = "[" * 200000
        with self.assertRaises(ValueError):
            unseal._parse_json(deep)
        with self.assertRaises(unseal.UnsealError) as c:
            unseal._parse_grant_body(deep.encode())
        self.assertEqual(c.exception.code, "bad_grant")
        ring, (sealed, ctx) = keyring(), self.rec()
        real = unseal._parse_json
        unseal._parse_json = lambda text: real(deep)
        try:
            self.fails("open_failed", ring, sealed, ctx)
        finally:
            unseal._parse_json = real

    def test_a_grant_is_not_a_record(self):
        # A server dressing one sealed object as another gets nothing: a grant under a record header fails closed.
        g = grant_bytes()
        self.fails("open_failed", keyring(), b"\x01\x00\x02" + g, self.rec()[1])


class Loader(unittest.TestCase):
    """sodium.py: absolute path from the extension only, hash first, never a fallback."""

    def staged(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        shutil.copytree(VENDOR, os.path.join(d, "vendor"))
        return os.path.join(d, "vendor")

    def test_loads_and_reports_version(self):
        s = sodium.Sodium(vendor_dir=VENDOR)
        with open(os.path.join(VENDOR, "manifest.json"), encoding="utf-8") as f:
            self.assertEqual(s._lib.sodium_version_string().decode(), json.load(f)["libsodium"])

    def refuses(self, vendor_dir, name=None):
        with self.assertRaises(sodium.SodiumError) as cm:
            sodium.Sodium(vendor_dir=vendor_dir, name=name)
        self.assertEqual(cm.exception.code, "crypto_unavailable")

    @unittest.skipUnless(sys.platform == "darwin", "com.apple.quarantine is a macOS attribute")
    def test_quarantined_library_is_refused_not_loaded(self):
        vendor = self.staged()
        path = os.path.join(vendor, sodium.library_name())
        self.assertFalse(sodium.is_quarantined(path))
        subprocess.check_call(["xattr", "-w", "com.apple.quarantine", "0081;00000000;Safari;", path])
        self.assertTrue(sodium.is_quarantined(path))
        self.refuses(vendor)
        subprocess.check_call(["xattr", "-d", "com.apple.quarantine", path])
        sodium.Sodium(vendor_dir=vendor)  # the same file loads once the attribute is gone

    def test_tampered_library(self):
        d = self.staged()
        path = os.path.join(d, sodium.library_name())
        with open(path, "ab") as f:
            f.write(b"\x00")
        self.refuses(d)

    def test_missing_library_and_manifest(self):
        d = self.staged()
        os.remove(os.path.join(d, sodium.library_name()))
        self.refuses(d)
        d2 = self.staged()
        os.remove(os.path.join(d2, "manifest.json"))
        self.refuses(d2)

    def test_manifest_without_the_file(self):
        d = self.staged()
        path = os.path.join(d, "manifest.json")
        with open(path, encoding="utf-8") as f:
            m = json.load(f)
        del m["files"][sodium.library_name()]
        with open(path, "w", encoding="utf-8") as f:
            json.dump(m, f)
        self.refuses(d)

    def test_wrong_version(self):
        d = self.staged()
        path = os.path.join(d, "manifest.json")
        with open(path, encoding="utf-8") as f:
            m = json.load(f)
        m["libsodium"] = "0.0.1"
        with open(path, "w", encoding="utf-8") as f:
            json.dump(m, f)
        self.refuses(d)

    def test_not_a_library(self):
        # Right hash in the manifest, but the bytes are not a shared library: the loader fails closed too.
        d = self.staged()
        name = sodium.library_name()
        with open(os.path.join(d, name), "wb") as f:
            f.write(b"not a library")
        path = os.path.join(d, "manifest.json")
        with open(path, encoding="utf-8") as f:
            m = json.load(f)
        m["files"][name]["sha256"] = hashlib.sha256(b"not a library").hexdigest()
        with open(path, "w", encoding="utf-8") as f:
            json.dump(m, f)
        self.refuses(d)

    def test_names_that_escape_the_vendor_dir(self):
        for name in ["../x", "a/b", "a\\b"]:
            self.refuses(VENDOR, name)

    def test_unsupported_platform_has_no_library(self):
        self.assertIsNone(sodium.library_name("linux", "aarch64"))
        self.assertIsNone(sodium.library_name("win32", "arm64"))
        self.assertIsNone(sodium.library_name("freebsd13", "x86_64"))
        self.assertEqual(sodium.library_name("darwin", "arm64"), "libsodium-macos-universal.dylib")
        self.assertEqual(sodium.library_name("darwin", "x86_64"), "libsodium-macos-universal.dylib")
        self.assertEqual(sodium.library_name("win32", "AMD64"), "libsodium-win-x64.dll")
        self.assertEqual(sodium.library_name("linux", "x86_64"), "libsodium-linux-x86_64.so")

    def test_unseal_reports_crypto_unavailable(self):
        d = self.staged()
        with open(os.path.join(d, sodium.library_name()), "ab") as f:
            f.write(b"x")
        saved = sodium._default
        try:
            sodium._default = None
            real = sodium.DEFAULT_VENDOR_DIR
            sodium.DEFAULT_VENDOR_DIR = d
            with self.assertRaises(UnsealError) as cm:
                unseal.generate_keypair()
            self.assertEqual(cm.exception.code, "crypto_unavailable")
        finally:
            sodium.DEFAULT_VENDOR_DIR = real
            sodium._default = saved

    def test_default_dir_is_inside_the_extension(self):
        # the loader's only search location is pane_ext/../vendor, derived from this file and nothing in the environment
        self.assertEqual(sodium.DEFAULT_VENDOR_DIR, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(sodium.__file__))), "vendor"))


if __name__ == "__main__":
    unittest.main()
