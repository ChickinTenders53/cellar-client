"""The device private key's home: the operating system's keychain (T-CLIENT-1).

The secret is a small JSON blob (deviceId, version, base64 public and private key). It is stored with the
platform's own credential store and nowhere else: not the document, not a file of ours, not LibreOffice's
PasswordContainer (without a master password that is only obfuscated). If no backend works we raise
KeychainError("keychain_unavailable") and the caller tells the user; there is no fallback to a file.

Backends use ctypes and the standard library only (no `keyring`, which drags in native wheels on Linux):
  Windows  advapi32 CredWriteW / CredReadW / CredDeleteW
  macOS    Security.framework SecItem* (never the `security` CLI: that puts the secret on argv)
  Linux    libsecret-1.so.0, with a Pane schema

Errors carry a code only. The value is never logged and never appears in an exception message.
There is deliberately no way to swap the backend from shipped code: tests patch `_select_backend`.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import sys
import threading
from typing import Optional

UNAVAILABLE = "keychain_unavailable"
FAILED = "keychain_failed"
BAD_ARGUMENT = "keychain_bad_argument"

SERVICE_PREFIX = "pane-libreoffice-device-key"
MAX_SECRET_BYTES = 2048  # Windows allows 2560; a device key blob is a few hundred bytes


class KeychainError(Exception):
    """`code` is one of the constants above. The message is the code, never anything about the value."""

    def __init__(self, code: str, detail: int | None = None) -> None:
        super().__init__(code if detail is None else f"{code} ({detail})")
        self.code = code
        self.detail = detail


def label_for(origin: str) -> str:
    return f"Cellar LibreOffice device key ({origin})"


def service_for(origin: str) -> str:
    return f"{SERVICE_PREFIX}|{origin}"


# Pure code mappers, one per backend: a store that exists but cannot be reached (no daemon, no session,
# locked with no UI) is "unavailable", so the caller shows the "no keychain" message, not a generic error.
MAC_UNAVAILABLE = frozenset({-25291, -25294, -25308})  # errSecNotAvailable, errSecNoSuchKeychain, errSecInteractionNotAllowed
WIN_UNAVAILABLE = frozenset({1312})  # ERROR_NO_SUCH_LOGON_SESSION


def _map_mac(status: int) -> str:
    return UNAVAILABLE if status in MAC_UNAVAILABLE else FAILED


def _map_windows(err: int) -> str:
    return UNAVAILABLE if err in WIN_UNAVAILABLE else FAILED


def _map_linux(domain: int, dbus_quark: int, io_quark: int) -> str:
    """A GError in the D-Bus or GIO domain means the Secret Service could not be reached."""
    return UNAVAILABLE if domain and domain in (dbus_quark, io_quark) else FAILED


def _check_key(origin: str, tenant_id: str) -> None:
    for part in (origin, tenant_id):
        # "|" joins the parts into one Windows TargetName, so it must not appear in either (key confusion).
        if not isinstance(part, str) or not part or "\x00" in part or "|" in part:
            raise KeychainError(BAD_ARGUMENT)


class Backend:
    def put(self, origin: str, tenant_id: str, secret: bytes) -> None: ...
    def get(self, origin: str, tenant_id: str) -> Optional[bytes]: ...
    def delete(self, origin: str, tenant_id: str) -> None: ...


# --------------------------------------------------------------------------------------------- Windows

class WindowsBackend(Backend):
    CRED_TYPE_GENERIC = 1
    CRED_PERSIST_LOCAL_MACHINE = 2
    ERROR_NOT_FOUND = 1168

    def __init__(self) -> None:
        from ctypes import wintypes

        class FILETIME(ctypes.Structure):
            _fields_ = [("dwLowDateTime", wintypes.DWORD), ("dwHighDateTime", wintypes.DWORD)]

        class CREDENTIAL(ctypes.Structure):
            _fields_ = [
                ("Flags", wintypes.DWORD),
                ("Type", wintypes.DWORD),
                ("TargetName", wintypes.LPWSTR),
                ("Comment", wintypes.LPWSTR),
                ("LastWritten", FILETIME),
                ("CredentialBlobSize", wintypes.DWORD),
                ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
                ("Persist", wintypes.DWORD),
                ("AttributeCount", wintypes.DWORD),
                ("Attributes", ctypes.c_void_p),
                ("TargetAlias", wintypes.LPWSTR),
                ("UserName", wintypes.LPWSTR),
            ]

        self._cred = CREDENTIAL
        adv = ctypes.WinDLL("advapi32", use_last_error=True)
        self._write = adv.CredWriteW
        self._write.argtypes = [ctypes.POINTER(CREDENTIAL), wintypes.DWORD]
        self._write.restype = wintypes.BOOL
        self._read = adv.CredReadW
        self._read.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.POINTER(CREDENTIAL))]
        self._read.restype = wintypes.BOOL
        self._delete = adv.CredDeleteW
        self._delete.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD]
        self._delete.restype = wintypes.BOOL
        self._free = adv.CredFree
        self._free.argtypes = [ctypes.c_void_p]
        self._free.restype = None

    @staticmethod
    def _target(origin: str, tenant_id: str) -> str:
        return f"{service_for(origin)}|{tenant_id}"

    def put(self, origin: str, tenant_id: str, secret: bytes) -> None:
        buf = (ctypes.c_ubyte * len(secret)).from_buffer_copy(secret)
        cred = self._cred()
        cred.Type = self.CRED_TYPE_GENERIC
        cred.TargetName = self._target(origin, tenant_id)
        cred.Comment = label_for(origin)
        cred.CredentialBlobSize = len(secret)
        cred.CredentialBlob = ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte))
        cred.Persist = self.CRED_PERSIST_LOCAL_MACHINE
        cred.UserName = tenant_id
        if not self._write(ctypes.byref(cred), 0):
            raise KeychainError(_map_windows(ctypes.get_last_error()), ctypes.get_last_error())

    def get(self, origin: str, tenant_id: str) -> Optional[bytes]:
        out = ctypes.POINTER(self._cred)()
        if not self._read(self._target(origin, tenant_id), self.CRED_TYPE_GENERIC, 0, ctypes.byref(out)):
            err = ctypes.get_last_error()
            if err == self.ERROR_NOT_FOUND:
                return None
            raise KeychainError(_map_windows(err), err)
        try:
            return ctypes.string_at(out.contents.CredentialBlob, out.contents.CredentialBlobSize)
        finally:
            self._free(out)

    def delete(self, origin: str, tenant_id: str) -> None:
        if not self._delete(self._target(origin, tenant_id), self.CRED_TYPE_GENERIC, 0):
            err = ctypes.get_last_error()
            if err != self.ERROR_NOT_FOUND:
                raise KeychainError(_map_windows(err), err)


# ----------------------------------------------------------------------------------------------- macOS

class MacBackend(Backend):
    ERR_SEC_DUPLICATE = -25299
    ERR_SEC_NOT_FOUND = -25300
    UTF8 = 0x08000100

    def __init__(self) -> None:
        cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        sec = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
        vp = ctypes.c_void_p
        cf.CFStringCreateWithCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_uint32]
        cf.CFStringCreateWithCString.restype = vp
        cf.CFDataCreate.argtypes = [vp, ctypes.c_char_p, ctypes.c_long]
        cf.CFDataCreate.restype = vp
        cf.CFDataGetLength.argtypes = [vp]
        cf.CFDataGetLength.restype = ctypes.c_long
        cf.CFDataGetBytePtr.argtypes = [vp]
        cf.CFDataGetBytePtr.restype = vp
        cf.CFDictionaryCreate.argtypes = [vp, ctypes.POINTER(vp), ctypes.POINTER(vp), ctypes.c_long, vp, vp]
        cf.CFDictionaryCreate.restype = vp
        cf.CFRelease.argtypes = [vp]
        cf.CFRelease.restype = None
        for name in ("SecItemAdd", "SecItemCopyMatching"):
            fn = getattr(sec, name)
            fn.argtypes = [vp, ctypes.POINTER(vp)]
            fn.restype = ctypes.c_int32
        sec.SecItemUpdate.argtypes = [vp, vp]
        sec.SecItemUpdate.restype = ctypes.c_int32
        sec.SecItemDelete.argtypes = [vp]
        sec.SecItemDelete.restype = ctypes.c_int32
        self._cf, self._sec = cf, sec
        self._key_cb = ctypes.addressof(ctypes.c_char.in_dll(cf, "kCFTypeDictionaryKeyCallBacks"))
        self._val_cb = ctypes.addressof(ctypes.c_char.in_dll(cf, "kCFTypeDictionaryValueCallBacks"))
        self._const = lambda lib, name: vp.in_dll(lib, name).value

    def _dict(self, pairs, owned):
        n = len(pairs)
        keys = (ctypes.c_void_p * n)(*[k for k, _ in pairs])
        vals = (ctypes.c_void_p * n)(*[v for _, v in pairs])
        d = self._cf.CFDictionaryCreate(None, keys, vals, n, self._key_cb, self._val_cb)
        owned.append(d)
        return d

    def _str(self, s: str, owned):
        r = self._cf.CFStringCreateWithCString(None, s.encode("utf-8"), self.UTF8)
        owned.append(r)
        return r

    def _query(self, origin: str, tenant_id: str, owned):
        sec, c = self._sec, self._const
        return [
            (c(sec, "kSecClass"), c(sec, "kSecClassGenericPassword")),
            (c(sec, "kSecAttrService"), self._str(service_for(origin), owned)),
            (c(sec, "kSecAttrAccount"), self._str(tenant_id, owned)),
        ]

    def _release(self, owned) -> None:
        for o in owned:
            if o:
                self._cf.CFRelease(o)

    def put(self, origin: str, tenant_id: str, secret: bytes) -> None:
        sec, c = self._sec, self._const
        owned: list = []
        try:
            data = self._cf.CFDataCreate(None, secret, len(secret))
            owned.append(data)
            label = self._str(label_for(origin), owned)
            item = self._dict(self._query(origin, tenant_id, owned) + [
                (c(sec, "kSecValueData"), data), (c(sec, "kSecAttrLabel"), label)], owned)
            status = sec.SecItemAdd(item, None)
            if status == self.ERR_SEC_DUPLICATE:
                query = self._dict(self._query(origin, tenant_id, owned), owned)
                changes = self._dict([(c(sec, "kSecValueData"), data), (c(sec, "kSecAttrLabel"), label)], owned)
                status = sec.SecItemUpdate(query, changes)
            if status != 0:
                raise KeychainError(_map_mac(status), status)
        finally:
            self._release(owned)

    def get(self, origin: str, tenant_id: str) -> Optional[bytes]:
        sec, c = self._sec, self._const
        owned: list = []
        try:
            true = ctypes.c_void_p.in_dll(self._cf, "kCFBooleanTrue").value
            query = self._dict(self._query(origin, tenant_id, owned) + [
                (c(sec, "kSecReturnData"), true), (c(sec, "kSecMatchLimit"), c(sec, "kSecMatchLimitOne"))], owned)
            result = ctypes.c_void_p()
            status = sec.SecItemCopyMatching(query, ctypes.byref(result))
            if status == self.ERR_SEC_NOT_FOUND:
                return None
            if status != 0:
                raise KeychainError(_map_mac(status), status)
            owned.append(result.value)
            return ctypes.string_at(self._cf.CFDataGetBytePtr(result), self._cf.CFDataGetLength(result))
        finally:
            self._release(owned)

    def delete(self, origin: str, tenant_id: str) -> None:
        owned: list = []
        try:
            status = self._sec.SecItemDelete(self._dict(self._query(origin, tenant_id, owned), owned))
            if status not in (0, self.ERR_SEC_NOT_FOUND):
                raise KeychainError(_map_mac(status), status)
        finally:
            self._release(owned)


# ------------------------------------------------------------------------------------------------ Linux

class _GError(ctypes.Structure):
    _fields_ = [("domain", ctypes.c_uint32), ("code", ctypes.c_int), ("message", ctypes.c_char_p)]


class _SchemaAttribute(ctypes.Structure):
    _fields_ = [("name", ctypes.c_char_p), ("type", ctypes.c_int)]


class _Schema(ctypes.Structure):
    # SecretSchema: name, flags, attributes[32], then reserved fields we leave zeroed.
    _fields_ = [
        ("name", ctypes.c_char_p),
        ("flags", ctypes.c_int),
        ("attributes", _SchemaAttribute * 32),
        ("reserved", ctypes.c_int),
        ("reserved1", ctypes.c_void_p), ("reserved2", ctypes.c_void_p), ("reserved3", ctypes.c_void_p),
        ("reserved4", ctypes.c_void_p), ("reserved5", ctypes.c_void_p), ("reserved6", ctypes.c_void_p),
        ("reserved7", ctypes.c_void_p),
    ]


class LinuxBackend(Backend):
    SCHEMA_NAME = b"net.pane.LibreOfficeDeviceKey"
    ATTRIBUTE_STRING = 0

    def __init__(self) -> None:
        lib = ctypes.CDLL("libsecret-1.so.0")
        vp = ctypes.c_void_p
        lib.secret_password_store_sync.argtypes = [vp, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, vp, ctypes.POINTER(vp)]
        lib.secret_password_store_sync.restype = ctypes.c_int
        lib.secret_password_lookup_sync.argtypes = [vp, vp, ctypes.POINTER(vp)]
        lib.secret_password_lookup_sync.restype = vp
        lib.secret_password_clear_sync.argtypes = [vp, vp, ctypes.POINTER(vp)]
        lib.secret_password_clear_sync.restype = ctypes.c_int
        lib.secret_password_free.argtypes = [vp]
        lib.secret_password_free.restype = None
        gio = ctypes.CDLL("libgio-2.0.so.0")  # libsecret always depends on GIO and GLib
        glib = ctypes.CDLL("libglib-2.0.so.0")
        for name in ("g_dbus_error_quark", "g_io_error_quark"):
            getattr(gio, name).restype = ctypes.c_uint32
            getattr(gio, name).argtypes = []
        glib.g_error_free.argtypes = [vp]
        glib.g_error_free.restype = None
        self._dbus_quark = gio.g_dbus_error_quark()
        self._io_quark = gio.g_io_error_quark()
        self._glib = glib
        self._lib = lib
        self._schema = _Schema()
        self._schema.name = self.SCHEMA_NAME
        self._schema.flags = 0  # SECRET_SCHEMA_NONE
        self._schema.attributes[0] = _SchemaAttribute(b"service", self.ATTRIBUTE_STRING)
        self._schema.attributes[1] = _SchemaAttribute(b"account", self.ATTRIBUTE_STRING)

    def _fail(self, err: "ctypes.c_void_p") -> KeychainError:
        if not err.value:
            return KeychainError(FAILED)
        gerr = ctypes.cast(err, ctypes.POINTER(_GError)).contents
        domain, code = gerr.domain, gerr.code
        self._glib.g_error_free(err)  # the message is never read, only the numeric domain and code
        return KeychainError(_map_linux(domain, self._dbus_quark, self._io_quark), code)

    # ctypes keeps argtypes on the shared function object, so concurrent calls (UNO async jobs) would race.
    _lock = threading.Lock()

    # The variadic tail is (b"service", value, b"account", value, None). Re-declare argtypes per call so
    # ctypes passes the strings as plain pointers.
    def _variadic(self, fn, head, tail_pairs):
        tail = []
        for k, v in tail_pairs:
            tail += [k, v]
        tail.append(None)
        with self._lock:
            fn.argtypes = list(head[0]) + [ctypes.c_char_p if t is not None else ctypes.c_void_p for t in tail]
            return fn(*head[1], *tail)

    def _attrs(self, origin: str, tenant_id: str):
        return [(b"service", service_for(origin).encode()), (b"account", tenant_id.encode())]

    def put(self, origin: str, tenant_id: str, secret: bytes) -> None:
        try:
            text = secret.decode("utf-8")
        except UnicodeDecodeError:
            raise KeychainError(BAD_ARGUMENT)
        if "\x00" in text:
            raise KeychainError(BAD_ARGUMENT)
        vp = ctypes.c_void_p
        err = vp()
        fn = self._lib.secret_password_store_sync
        ok = self._variadic(
            fn,
            ([vp, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, vp, ctypes.POINTER(vp)],
             [ctypes.byref(self._schema), b"default", label_for(origin).encode(), text.encode(), None, ctypes.byref(err)]),
            self._attrs(origin, tenant_id))
        if not ok:
            raise self._fail(err)

    def get(self, origin: str, tenant_id: str) -> Optional[bytes]:
        vp = ctypes.c_void_p
        err = vp()
        fn = self._lib.secret_password_lookup_sync
        fn.restype = vp
        ptr = self._variadic(fn, ([vp, vp, ctypes.POINTER(vp)], [ctypes.byref(self._schema), None, ctypes.byref(err)]),
                             self._attrs(origin, tenant_id))
        if err.value:
            raise self._fail(err)
        if not ptr:
            return None
        try:
            return ctypes.string_at(ptr)
        finally:
            self._lib.secret_password_free(ptr)

    def delete(self, origin: str, tenant_id: str) -> None:
        vp = ctypes.c_void_p
        err = vp()
        fn = self._lib.secret_password_clear_sync
        self._variadic(fn, ([vp, vp, ctypes.POINTER(vp)], [ctypes.byref(self._schema), None, ctypes.byref(err)]),
                       self._attrs(origin, tenant_id))
        if err.value:
            raise self._fail(err)


# --------------------------------------------------------------------------------------------- front door

_backend: Optional[Backend] = None


def _select_backend() -> Backend:
    try:
        if sys.platform == "win32":
            return WindowsBackend()
        if sys.platform == "darwin":
            return MacBackend()
        if sys.platform.startswith("linux"):
            return LinuxBackend()
    except (OSError, AttributeError, ImportError):
        pass
    raise KeychainError(UNAVAILABLE)


def _get_backend() -> Backend:
    global _backend
    if _backend is None:
        _backend = _select_backend()
    return _backend


def put(origin: str, tenant_id: str, secret: bytes) -> None:
    _check_key(origin, tenant_id)
    if not isinstance(secret, (bytes, bytearray)) or not secret or len(secret) > MAX_SECRET_BYTES:
        raise KeychainError(BAD_ARGUMENT)
    _get_backend().put(origin, tenant_id, bytes(secret))


def get(origin: str, tenant_id: str) -> Optional[bytes]:
    _check_key(origin, tenant_id)
    return _get_backend().get(origin, tenant_id)


def delete(origin: str, tenant_id: str) -> None:
    _check_key(origin, tenant_id)
    _get_backend().delete(origin, tenant_id)
