"""One-time device enrolment (user-key-design section 2.3), the LibreOffice twin of apps/web/src/lib/addin/unlock.ts.

The extension is a device of its own: it makes a key pair, asks to be enrolled through the spreadsheet token, shows a
safety code for the user to compare in Pane on an unlocked device, then opens the grant that device sealed. Nothing
here can approve, and the server never sees the private key.

The device private key lives in the OS keychain (keychain.py) and nowhere else. The opened tenant keys are returned to
the caller, which uses them for one Refresh and wipes them; they are never stored.
"""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any, Callable, List, Optional

from . import keychain
from .api import ApiError
from .keychain import KeychainError
from .unseal import KeyPair, Unlocked, generate_keypair, open_grant, safety_code

# Fixed on purpose: no hostname, no username (minimal collection).
DEVICE_LABEL = "LibreOffice Calc"

NO_KEY, PENDING, UNLOCKED = "no_key", "pending", "unlocked"


class DeviceError(Exception):
    """`code` is one of: tenant_mismatch, device_exists, key_corrupt."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class Status:
    """kind is no_key (the owner has not set up keys), pending (words to compare) or unlocked."""

    def __init__(self, kind: str, words: Optional[List[str]] = None, unlocked: Optional[Unlocked] = None, device_id: Optional[str] = None) -> None:
        self.kind = kind
        self.words = words
        self.unlocked = unlocked
        self.device_id = device_id  # the server's id for the pending request, so the wait can tell if it is replaced


def _encode(pair: KeyPair, device_id: Optional[str]) -> bytes:
    return json.dumps(
        {"deviceId": device_id, "version": pair.version, "pub": base64.b64encode(pair.public).decode("ascii"), "priv": base64.b64encode(bytes(pair.private)).decode("ascii")},
        separators=(",", ":"),
    ).encode("ascii")


def _decode(blob: bytes) -> tuple:
    """(KeyPair, deviceId or None). Anything malformed is key_corrupt: the caller drops it and enrols afresh."""
    try:
        d = json.loads(blob.decode("ascii"))
        device_id = d["deviceId"]
        if device_id is not None and not isinstance(device_id, str):
            raise ValueError
        pub = base64.b64decode(d["pub"], validate=True)
        priv = bytearray(base64.b64decode(d["priv"], validate=True))
        if not isinstance(d["version"], int) or len(pub) != 32 or len(priv) != 32:
            raise ValueError
        return KeyPair(d["version"], pub, priv), device_id
    except (ValueError, KeyError, TypeError, AttributeError, binascii.Error):
        raise DeviceError("key_corrupt") from None


class Enrolment:
    def __init__(self, origin: str, remember_tenant: Callable[[str], None] = lambda t: None, keys: Any = keychain) -> None:
        self._origin = origin
        self._remember = remember_tenant
        self._keys = keys

    def forget(self, tenant_id: str) -> None:
        self._keys.delete(self._origin, tenant_id)

    def unlock(self, client: Any, token: str) -> Status:
        """Work out where this device stands and unlock it if it can be. Enrols a fresh key when the token has none.
        Raises ApiError, KeychainError, DeviceError or UnsealError; all carry a code and nothing else."""
        state = client.key_state(token)
        tenant = state["tenantId"]
        if state["tsk"] is None:
            return Status(NO_KEY)
        self._remember(tenant)
        dev = state["device"]
        live = dev is not None and dev["status"] in ("pending", "active")

        local: Optional[tuple] = None
        blob = self._keys.get(self._origin, tenant)
        if blob is not None:
            try:
                local = _decode(blob)
            except DeviceError:
                local = None
            # A stored key belongs to the device the server lists for THIS token. Another token or a dead device means a new key.
            if local is None or not live or local[1] != dev["id"]:
                if local is not None:
                    local[0].wipe()
                self.forget(tenant)
                local = None
        if local is None:
            # The server already lists a live device for this token: an enrol POST is refused and still spends the per-user
            # hourly enrolment budget. Say so without sending one (mirrors unlock.ts).
            if live:
                raise DeviceError("device_exists")
            return self._enrol(client, token, tenant)

        pair, _ = local
        try:
            if dev["status"] == "pending":
                return Status(PENDING, safety_code(tenant, pair.public), device_id=dev["id"])
            try:
                grant = client.read_grant(token, dev["id"])
            except ApiError as err:
                if err.failure == "key_gone":
                    self.forget(tenant)
                    return self._enrol(client, token, tenant)
                raise
            if grant is None:
                return Status(PENDING, safety_code(tenant, pair.public), device_id=dev["id"])
            unlocked = open_grant(grant, pair)
            if unlocked.tenant != tenant:
                unlocked.wipe()
                raise DeviceError("tenant_mismatch")
            return Status(UNLOCKED, unlocked=unlocked)
        finally:
            pair.wipe()

    def _enrol(self, client: Any, token: str, tenant: str) -> Status:
        pair = generate_keypair()
        try:
            # Keychain first, then the server, then the code: a crash in between leaves a key the server knows nothing of.
            self._keys.put(self._origin, tenant, _encode(pair, None))
            try:
                device_id = client.enrol(token, pair.public, DEVICE_LABEL)
            except ApiError as err:
                self.forget(tenant)
                if err.failure == "device_exists":
                    raise DeviceError("device_exists") from None
                raise
            self._keys.put(self._origin, tenant, _encode(pair, device_id))
            return Status(PENDING, safety_code(tenant, pair.public), device_id=device_id)
        finally:
            pair.wipe()


# Waiting for the website to approve this device (mirrors awaitApproval in apps/web/src/lib/addin/unlock.ts).
APPROVAL_INTERVAL = 3.0
APPROVAL_MAX_CHECKS = 400
_TRANSIENT = ("network", "unavailable", "rate_limited")
APPROVED, GONE, STOPPED, FAILED = "approved", "gone", "stopped", "failed"


def await_approval(client: Any, token: str, device_id: str, stop: Any, sleep: Optional[Callable[[float], None]] = None, max_checks: int = APPROVAL_MAX_CHECKS) -> str:
    """Poll /keys/state (metadata only) until this token's device turns active. Returns approved, gone (rejected,
    expired, revoked, replaced or removed: never re-enrol from here), failed (a non-transient error) or stopped
    (cancelled, or max_checks used). `stop` is a threading.Event; `sleep(seconds)` is injectable so tests use no clock."""
    wait = sleep if sleep is not None else (lambda seconds: stop.wait(seconds))
    for _ in range(max_checks):
        wait(APPROVAL_INTERVAL)
        if stop.is_set():
            return STOPPED
        try:
            dev = client.key_state(token)["device"]
        except ApiError as err:
            if err.failure in _TRANSIENT:
                continue
            return FAILED
        except Exception:
            return FAILED
        if stop.is_set():
            return STOPPED
        if dev is None or dev["id"] != device_id:
            return GONE
        if dev["status"] == "active":
            return APPROVED
        if dev["status"] != "pending":
            return GONE
    return STOPPED
