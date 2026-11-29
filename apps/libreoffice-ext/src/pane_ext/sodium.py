"""libsodium through ctypes, the only crypto binding in the extension (PRI-955, docs/SECURITY.md section 20.9).

LibreOffice's embedded Python has no crypto, and its version moves between LibreOffice releases, so this
module binds a libsodium shared library that ships inside the .oxt (vendor/), whatever Python loads it.
Every primitive the extension uses is one libsodium call; nothing here is a cipher of ours.

Loading rules, all enforced in Sodium.__init__:
  * The library is opened by absolute path, from this extension's own vendor/ directory. There is no PATH,
    LD_LIBRARY_PATH or DYLD_* search and no fallback to a system libsodium: an attacker who controls those
    cannot substitute a library (DLL-hijack defence).
  * The file's SHA-256 must equal the entry in vendor/manifest.json before ctypes opens it.
    The manifest is committed; scripts/vendor_sodium.py writes it and build.py refuses to package a file
    that no longer matches it.
  * On macOS a library that still carries com.apple.quarantine is refused before dlopen: dlopen on it blocks
    waiting for Gatekeeper (observed in PRI-955), so refusing is the only way to fail closed. The attribute is
    never stripped here; unopkg does not set it on the files it unpacks, so a normal install is unaffected.
  * sodium_init() must succeed, and sodium_version_string() must equal the manifest's version.
  * Any failure raises SodiumError("crypto_unavailable"). The caller must then do nothing with key
    material: there is no other implementation to fall back to.

What the hash check is and is not: it catches a corrupt, truncated or swapped library file. It does not
defend against someone who can already rewrite the extension's directory, since they can rewrite the manifest
too, and there is a short gap between hashing the file and opening it. Code signing (PRI-972) is the stronger
control and is deferred to Phase 1.

Buffers: secrets cross this module as bytearray, and memzero() wipes them in place with sodium_memzero.
Python bytes objects are immutable and may be copied by the interpreter, so a copy of a secret that was
ever a bytes object cannot be wiped. This module keeps what it can in bytearrays and says so where it cannot.
"""

import ctypes
import hashlib
import json
import os
import sys

CRYPTO_UNAVAILABLE = "crypto_unavailable"

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_VENDOR_DIR = os.path.join(os.path.dirname(HERE), "vendor")
MANIFEST_NAME = "manifest.json"

PUBLICKEYBYTES = 32
SECRETKEYBYTES = 32
SEALBYTES = 48
GENERICHASH_BYTES = 32


class SodiumError(Exception):
    """Carries a code only, never key material or plaintext."""

    def __init__(self, code=CRYPTO_UNAVAILABLE):
        Exception.__init__(self, code)
        self.code = code


def library_name(platform=None, machine=None):
    """The vendor/ file name for this OS and CPU, or None when the extension ships none for it."""
    import platform as _platform

    platform = sys.platform if platform is None else platform
    machine = (_platform.machine() if machine is None else machine).lower()
    if platform == "win32" and machine in ("amd64", "x86_64"):
        return "libsodium-win-x64.dll"
    if platform == "darwin" and machine in ("arm64", "x86_64"):
        return "libsodium-macos-universal.dylib"
    if platform.startswith("linux") and machine in ("x86_64", "amd64"):
        return "libsodium-linux-x86_64.so"
    return None


QUARANTINE_ATTR = b"com.apple.quarantine"
_ENOATTR, _ENOTSUP = 93, 45  # darwin errno: attribute absent / file system without xattrs


def is_quarantined(path):
    """True when `path` carries com.apple.quarantine, or when that cannot be determined (macOS only; False elsewhere)."""
    if sys.platform != "darwin":
        return False
    libc = ctypes.CDLL(None, use_errno=True)  # the already-loaded libc: no library search
    libc.getxattr.restype = ctypes.c_ssize_t
    libc.getxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
    ctypes.set_errno(0)
    if libc.getxattr(os.fsencode(path), QUARANTINE_ATTR, None, 0, 0, 0) >= 0:
        return True
    return ctypes.get_errno() not in (_ENOATTR, _ENOTSUP)


def _buf(data):
    """A pointer libsodium can read (and, for a bytearray, write) without copying `data`."""
    if isinstance(data, bytearray):
        return (ctypes.c_ubyte * len(data)).from_buffer(data)
    if isinstance(data, bytes):
        return ctypes.c_char_p(data)  # points into the bytes object; libsodium only reads it
    raise SodiumError("bad_input")


class Sodium:
    """A loaded, verified libsodium. Construct with the defaults in production; tests pass a vendor dir."""

    def __init__(self, vendor_dir=None, name=None):
        try:
            self._load(DEFAULT_VENDOR_DIR if vendor_dir is None else vendor_dir, name or library_name())
        except SodiumError:
            raise
        except Exception:
            raise SodiumError(CRYPTO_UNAVAILABLE)

    def _load(self, vendor_dir, name):
        if not name or os.sep in name or "/" in name or "\\" in name:
            raise SodiumError(CRYPTO_UNAVAILABLE)
        vendor_dir = os.path.abspath(vendor_dir)
        with open(os.path.join(vendor_dir, MANIFEST_NAME), encoding="utf-8") as f:
            manifest = json.load(f)
        expected = manifest["files"][name]["sha256"]
        path = os.path.join(vendor_dir, name)
        with open(path, "rb") as f:
            actual = hashlib.sha256(f.read()).hexdigest()
        if not isinstance(expected, str) or actual != expected:
            raise SodiumError(CRYPTO_UNAVAILABLE)
        if is_quarantined(path):
            raise SodiumError(CRYPTO_UNAVAILABLE)
        lib = ctypes.CDLL(path)  # absolute path: the loader does no search
        self._lib = lib
        self._declare(lib)
        if lib.sodium_init() < 0:  # 0 first init, 1 already initialised, -1 failed
            raise SodiumError(CRYPTO_UNAVAILABLE)
        if lib.sodium_version_string().decode("ascii") != manifest["libsodium"]:
            raise SodiumError(CRYPTO_UNAVAILABLE)
        if (
            lib.crypto_box_publickeybytes() != PUBLICKEYBYTES
            or lib.crypto_box_secretkeybytes() != SECRETKEYBYTES
            or lib.crypto_box_sealbytes() != SEALBYTES
        ):
            raise SodiumError(CRYPTO_UNAVAILABLE)

    @staticmethod
    def _declare(lib):
        c = ctypes
        sig = {
            "sodium_init": (c.c_int, []),
            "sodium_version_string": (c.c_char_p, []),
            "sodium_memzero": (None, [c.c_void_p, c.c_size_t]),
            "sodium_memcmp": (c.c_int, [c.c_void_p, c.c_void_p, c.c_size_t]),
            "sodium_unpad": (c.c_int, [c.POINTER(c.c_size_t), c.c_void_p, c.c_size_t, c.c_size_t]),
            "crypto_box_publickeybytes": (c.c_size_t, []),
            "crypto_box_secretkeybytes": (c.c_size_t, []),
            "crypto_box_sealbytes": (c.c_size_t, []),
            "crypto_box_keypair": (c.c_int, [c.c_void_p, c.c_void_p]),
            "crypto_scalarmult_base": (c.c_int, [c.c_void_p, c.c_void_p]),
            "crypto_box_seal_open": (c.c_int, [c.c_void_p, c.c_void_p, c.c_ulonglong, c.c_void_p, c.c_void_p]),
            "crypto_generichash": (c.c_int, [c.c_void_p, c.c_size_t, c.c_void_p, c.c_ulonglong, c.c_void_p, c.c_size_t]),
        }
        for fn, (res, args) in sig.items():
            f = getattr(lib, fn)
            f.restype = res
            f.argtypes = args

    # -- helpers -------------------------------------------------------------------------------------

    def memzero(self, buf):
        """Wipe a bytearray in place. bytes cannot be wiped (see the module docstring); passing them is a no-op."""
        if isinstance(buf, bytearray) and buf:
            self._lib.sodium_memzero(_buf(buf), len(buf))

    def memcmp(self, a, b):
        """Constant-time equality of two equal-length byte strings; False when the lengths differ."""
        if len(a) != len(b):
            return False
        if not a:
            return True
        return self._lib.sodium_memcmp(_buf(a), _buf(b), len(a)) == 0

    # -- primitives ----------------------------------------------------------------------------------

    def box_keypair(self):
        """(public bytes, secret bytearray) from crypto_box_keypair (X25519, libsodium's CSPRNG)."""
        pub, sec = bytearray(PUBLICKEYBYTES), bytearray(SECRETKEYBYTES)
        if self._lib.crypto_box_keypair(_buf(pub), _buf(sec)) != 0:
            self.memzero(sec)
            raise SodiumError(CRYPTO_UNAVAILABLE)
        return bytes(pub), sec

    def scalarmult_base(self, secret):
        """The public key a secret key derives, as bytes."""
        if len(secret) != SECRETKEYBYTES:
            raise SodiumError("bad_key")
        pub = bytearray(PUBLICKEYBYTES)
        if self._lib.crypto_scalarmult_base(_buf(pub), _buf(secret)) != 0:
            raise SodiumError("bad_key")
        return bytes(pub)

    def box_seal_open(self, sealed, pub, secret):
        """The plaintext of a sealed box as a bytearray the caller wipes, or None if it does not open."""
        if len(pub) != PUBLICKEYBYTES or len(secret) != SECRETKEYBYTES:
            raise SodiumError("bad_key")
        if len(sealed) < SEALBYTES:
            return None
        out = bytearray(len(sealed) - SEALBYTES)
        if self._lib.crypto_box_seal_open(_buf(out), _buf(sealed), len(sealed), _buf(pub), _buf(secret)) != 0:
            return None
        return out

    def generichash(self, data, outlen=GENERICHASH_BYTES):
        """BLAKE2b with no key, as libsodium's crypto_generichash."""
        out = bytearray(outlen)
        if self._lib.crypto_generichash(_buf(out), outlen, _buf(data), len(data), None, 0) != 0:
            raise SodiumError(CRYPTO_UNAVAILABLE)
        return bytes(out)

    def unpad(self, padded, block):
        """The length of the message inside an ISO/IEC 7816-4 padded buffer (sodium_unpad), or None if the padding is bad."""
        n = ctypes.c_size_t(0)
        if self._lib.sodium_unpad(ctypes.byref(n), _buf(padded), len(padded), block) != 0:
            return None
        return n.value


_default = None


def get():
    """The process-wide Sodium for this extension, loaded on first use. Raises SodiumError(crypto_unavailable)."""
    global _default
    if _default is None:
        _default = Sodium()
    return _default
