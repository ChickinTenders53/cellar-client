"""PRI-957: one-time device enrolment against an in-memory host mock and keychain. Synthetic vectors only."""

import base64
import json
import os
import threading
import unittest
from unittest import mock

import support  # noqa: F401  (sets sys.path)
from support import FakePasswords, FakeUi, TOKEN, frame, tempdir, tombstone_frame

from pane_ext import keychain, sodium, unseal
from pane_ext.api import ApiError, Client
from pane_ext.controller import Controller
from pane_ext.device import await_approval, DEVICE_LABEL, NO_KEY, APPROVAL_INTERVAL, APPROVAL_MAX_CHECKS, PENDING, UNLOCKED, DeviceError, Enrolment, _decode
from pane_ext.keychain import KeychainError
from pane_ext.store import TokenStore
from pane_ext.unseal import KeyPair

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.dirname(HERE)
VECTORS = os.path.join(os.path.dirname(os.path.dirname(EXT)), "packages", "unseal", "vectors")
with open(os.path.join(VECTORS, "key-model-v1.json"), encoding="utf-8") as f:
    GRANT = json.load(f)["grant"]

ORIGIN = "https://pane.example.ts.net"
TENANT = GRANT["tenant"]
OTHER_TENANT = "00000000-0000-4000-8000-000000000999"
DEVICE_ID = "dev-1"


def setUpModule():
    sodium._default = sodium.Sodium(vendor_dir=os.path.join(EXT, "vendor"))


def tearDownModule():
    sodium._default = None


class MemoryKeys:
    """The keychain module's surface, in memory."""

    def __init__(self):
        self.items = {}
        self.fail = None

    def put(self, origin, tenant, secret):
        if self.fail:
            raise KeychainError(self.fail)
        self.items[(origin, tenant)] = bytes(secret)

    def get(self, origin, tenant):
        if self.fail:
            raise KeychainError(self.fail)
        return self.items.get((origin, tenant))

    def delete(self, origin, tenant):
        if self.fail:
            raise KeychainError(self.fail)
        self.items.pop((origin, tenant), None)


def vector_blob(device_id=DEVICE_ID):
    scalar = bytearray.fromhex(GRANT["deviceScalarHex"])
    pub = sodium.get().scalarmult_base(scalar)
    return json.dumps({"deviceId": device_id, "version": 0, "pub": base64.b64encode(pub).decode(), "priv": base64.b64encode(bytes(scalar)).decode()}).encode()


class HostMock:
    """Stands in for the three key endpoints at the Client method level; records every call."""

    def __init__(self, tenant=TENANT, tsk=1, device=None, grant="pending", enrol_error=None):
        self.state = {"tenantId": tenant, "tsk": tsk, "device": device}
        self.grant = grant  # "pending" -> 404, "gone" -> 410, or bytes
        self.enrol_error = enrol_error
        self.calls = []
        self.enrolled = None

    def key_state(self, token):
        self.calls.append("state")
        return dict(self.state)

    def enrol(self, token, pub, label):
        self.calls.append("enrol")
        if self.enrol_error:
            raise ApiError(self.enrol_error)
        self.enrolled = (bytes(pub), label)
        self.state["device"] = {"id": "dev-new", "status": "pending"}
        return "dev-new"

    def read_grant(self, token, device_id):
        self.calls.append("grant")
        if self.grant == "gone":
            raise ApiError("key_gone")
        return None if self.grant == "pending" else self.grant


def make(host, keys=None, remembered=None):
    keys = keys if keys is not None else MemoryKeys()
    return Enrolment(ORIGIN, (remembered.append if remembered is not None else lambda t: None), keys), keys


class Unlock(unittest.TestCase):
    def test_no_tsk_means_set_up_keys_first(self):
        host = HostMock(tsk=None)
        enrol, keys = make(host)
        self.assertEqual(enrol.unlock(host, TOKEN).kind, NO_KEY)
        self.assertEqual(host.calls, ["state"])
        self.assertEqual(keys.items, {})

    def test_no_key_enrols_with_fixed_label_and_stores_before_showing(self):
        host = HostMock()
        enrol, keys = make(host)
        status = enrol.unlock(host, TOKEN)
        self.assertEqual(status.kind, PENDING)
        self.assertEqual(len(status.words), 8)
        self.assertEqual(host.enrolled[1], "LibreOffice Calc")
        self.assertEqual(DEVICE_LABEL, "LibreOffice Calc")
        pair, device_id = _decode(keys.items[(ORIGIN, TENANT)])
        self.assertEqual(device_id, "dev-new")
        self.assertEqual(pair.public, host.enrolled[0])
        self.assertEqual(status.words, unseal.safety_code(TENANT, pair.public))

    def test_keychain_written_before_the_server_is_asked(self):
        host = HostMock()
        enrol, keys = make(host)
        seen = []
        real = host.enrol
        host.enrol = lambda *a: (seen.append(dict(keys.items)), real(*a))[1]
        enrol.unlock(host, TOKEN)
        self.assertEqual(len(seen[0]), 1)

    def test_pending_device_shows_same_words_without_new_enrolment(self):
        host = HostMock()
        enrol, keys = make(host)
        first = enrol.unlock(host, TOKEN)
        second = enrol.unlock(host, TOKEN)
        self.assertEqual(second.kind, PENDING)
        self.assertEqual(second.words, first.words)
        self.assertEqual(host.calls.count("enrol"), 1)
        self.assertNotIn("grant", host.calls)

    def test_active_but_grant_not_there_yet_is_pending(self):
        host = HostMock(device={"id": DEVICE_ID, "status": "active"}, grant="pending")
        enrol, keys = make(host)
        keys.put(ORIGIN, TENANT, vector_blob())
        self.assertEqual(enrol.unlock(host, TOKEN).kind, PENDING)

    def test_approved_opens_the_grant(self):
        host = HostMock(device={"id": DEVICE_ID, "status": "active"}, grant=bytes.fromhex(GRANT["boxHex"]))
        remembered = []
        enrol, keys = make(host, remembered=remembered)
        keys.put(ORIGIN, TENANT, vector_blob())
        status = enrol.unlock(host, TOKEN)
        self.assertEqual(status.kind, UNLOCKED)
        self.assertEqual(status.unlocked.tenant, TENANT)
        self.assertEqual(remembered, [TENANT])
        status.unlocked.wipe()

    def test_keys_are_not_persisted_after_unlock(self):
        host = HostMock(device={"id": DEVICE_ID, "status": "active"}, grant=bytes.fromhex(GRANT["boxHex"]))
        enrol, keys = make(host)
        keys.put(ORIGIN, TENANT, vector_blob())
        before = dict(keys.items)
        enrol.unlock(host, TOKEN).unlocked.wipe()
        self.assertEqual(keys.items, before)  # the keychain still holds only the device key

    def test_rejected_device_enrols_afresh(self):
        host = HostMock(device={"id": DEVICE_ID, "status": "rejected"})
        enrol, keys = make(host)
        keys.put(ORIGIN, TENANT, vector_blob())
        status = enrol.unlock(host, TOKEN)
        self.assertEqual(status.kind, PENDING)
        self.assertEqual(host.calls.count("enrol"), 1)
        self.assertEqual(_decode(keys.items[(ORIGIN, TENANT)])[1], "dev-new")

    def test_410_key_gone_deletes_and_reenrols(self):
        host = HostMock(device={"id": DEVICE_ID, "status": "active"}, grant="gone")
        enrol, keys = make(host)
        old = vector_blob()
        keys.put(ORIGIN, TENANT, old)
        status = enrol.unlock(host, TOKEN)
        self.assertEqual(status.kind, PENDING)
        self.assertEqual(host.calls.count("enrol"), 1)
        self.assertNotEqual(keys.items[(ORIGIN, TENANT)], old)

    def test_stored_key_for_another_device_id_is_dropped(self):
        host = HostMock(device={"id": "someone-else", "status": "active"})
        enrol, keys = make(host)
        keys.put(ORIGIN, TENANT, vector_blob())
        # the server's live device is not ours: enrolling again is refused with 409
        host.enrol_error = "device_exists"
        with self.assertRaises(DeviceError) as cm:
            enrol.unlock(host, TOKEN)
        self.assertEqual(cm.exception.code, "device_exists")
        self.assertEqual(keys.items, {})

    def test_tenant_mismatch(self):
        host = HostMock(tenant=OTHER_TENANT, device={"id": DEVICE_ID, "status": "active"}, grant=bytes.fromhex(GRANT["boxHex"]))
        enrol, keys = make(host)
        keys.put(ORIGIN, OTHER_TENANT, vector_blob())
        with self.assertRaises(DeviceError) as cm:
            enrol.unlock(host, TOKEN)
        self.assertEqual(cm.exception.code, "tenant_mismatch")

    def test_409_is_device_exists_and_leaves_no_key(self):
        host = HostMock(enrol_error="device_exists")
        enrol, keys = make(host)
        with self.assertRaises(DeviceError) as cm:
            enrol.unlock(host, TOKEN)
        self.assertEqual(cm.exception.code, "device_exists")
        self.assertEqual(keys.items, {})

    def test_enrol_failure_removes_the_key(self):
        host = HostMock(enrol_error="unavailable")
        enrol, keys = make(host)
        with self.assertRaises(ApiError):
            enrol.unlock(host, TOKEN)
        self.assertEqual(keys.items, {})

    def test_no_keychain_means_no_enrolment(self):
        host = HostMock()
        enrol, keys = make(host)
        keys.fail = keychain.UNAVAILABLE
        with self.assertRaises(KeychainError):
            enrol.unlock(host, TOKEN)
        self.assertNotIn("enrol", host.calls)

    def test_corrupt_blob_is_replaced(self):
        host = HostMock()
        enrol, keys = make(host)
        keys.put(ORIGIN, TENANT, b"garbage")
        self.assertEqual(enrol.unlock(host, TOKEN).kind, PENDING)
        self.assertEqual(host.calls.count("enrol"), 1)

    def test_live_device_without_a_usable_local_key_sends_no_enrol(self):
        for status in ("pending", "active"):
            for blob in (None, b"garbage"):
                host = HostMock(device={"id": "dev-9", "status": status})
                enrol, keys = make(host)
                if blob is not None:
                    keys.put(ORIGIN, TENANT, blob)
                with self.assertRaises(DeviceError) as cm:
                    enrol.unlock(host, TOKEN)
                self.assertEqual(cm.exception.code, "device_exists")
                self.assertNotIn("enrol", host.calls)
                self.assertEqual(keys.items, {})


class ClientCalls(unittest.TestCase):
    """api.Client against canned HTTP results (status, body)."""

    def client(self, status, body):
        c = Client(ORIGIN, "0.1.0", mock.Mock())
        c._call = mock.Mock(return_value=(status, json.dumps(body).encode() if body is not None else b""))
        return c

    def test_enrol_request_shape(self):
        c = self.client(200, {"deviceId": "d1"})
        self.assertEqual(c.enrol(TOKEN, b"\x01" * 32, "LibreOffice Calc"), "d1")
        method, path, token, body = c._call.call_args[0]
        self.assertEqual((method, path, token), ("POST", "/export/v1/keys/devices", TOKEN))
        self.assertEqual(body, {"devicePub": base64.b64encode(b"\x01" * 32).decode(), "client": "libreoffice", "label": "LibreOffice Calc"})

    def test_statuses(self):
        with self.assertRaises(ApiError) as cm:
            self.client(409, None).enrol(TOKEN, bytes(32), "x")
        self.assertEqual(cm.exception.failure, "device_exists")
        self.assertIsNone(self.client(404, None).read_grant(TOKEN, "d1"))
        with self.assertRaises(ApiError) as cm:
            self.client(410, None).read_grant(TOKEN, "d1")
        self.assertEqual(cm.exception.failure, "key_gone")
        self.assertEqual(self.client(200, {"version": 1, "grant": base64.b64encode(b"abc").decode()}).read_grant(TOKEN, "d1"), b"abc")


class FakeClient:
    def __init__(self, host):
        self.host = host
        self.revoked = []

    def key_state(self, token):
        return self.host.key_state(token)

    def enrol(self, *a):
        return self.host.enrol(*a)

    def read_grant(self, *a):
        return self.host.read_grant(*a)

    def revoke(self, token):
        self.revoked.append(token)


class Flow(unittest.TestCase):
    def setUp(self):
        self.keys = MemoryKeys()
        self.dir = tempdir()
        self.store = TokenStore(FakePasswords(master=True), self.dir)
        self.store.save(ORIGIN, TOKEN, "2027-01-02T00:00:00.000Z")
        self.host = HostMock()
        self.ui = FakeUi()

    def controller(self):
        client = FakeClient(self.host)
        return Controller(self.ui, self.store, lambda o: client, lambda: (lambda kind, rows: {}), enrolment_for=lambda o: Enrolment(o, self.store.set_tenant_id, self.keys)), client

    def test_check_again_then_approved(self):
        ctl, _ = self.controller()
        self.ui.safety_answers = (True,)
        # first check: enrolled, pending. The user approves in Pane, then presses Check again.
        real = self.ui.show_safety_code

        def approve(text, words, watch=None):
            self.host.state["device"] = {"id": "dev-new", "status": "active"}
            self.host.grant = bytes.fromhex(GRANT["boxHex"])
            self.keys.put(ORIGIN, TENANT, vector_blob("dev-new"))  # the approver sealed to the key shown; use the vector key
            return real(text, words, watch)

        self.ui.show_safety_code = approve
        unlocked = ctl._unlock(ORIGIN, TOKEN)
        self.assertIsNotNone(unlocked)
        self.assertEqual(unlocked.tenant, TENANT)
        self.assertEqual(self.host.calls.count("enrol"), 1)

    def controller_sleeping(self, sleeps):
        client = FakeClient(self.host)
        return Controller(self.ui, self.store, lambda o: client, lambda: (lambda kind, rows: {}), enrolment_for=lambda o: Enrolment(o, self.store.set_tenant_id, self.keys), sleep=sleeps.append)

    def test_approval_on_the_website_unlocks_without_a_second_check_again(self):
        sleeps = []
        ctl = self.controller_sleeping(sleeps)
        self.ui.watch_outcomes = []
        polls = {"n": 0}
        real_state = self.host.key_state

        def state(token):
            polls["n"] += 1
            if polls["n"] == 3:  # the first poll after the enrol is call 2; approve on the next
                self.host.state["device"] = {"id": "dev-new", "status": "active"}
                self.host.grant = bytes.fromhex(GRANT["boxHex"])
                self.keys.put(ORIGIN, TENANT, vector_blob("dev-new"))
            return real_state(token)

        self.host.key_state = state
        unlocked = ctl._unlock(ORIGIN, TOKEN)
        self.assertIsNotNone(unlocked)
        self.assertEqual(unlocked.tenant, TENANT)
        self.assertEqual(self.ui.watch_outcomes, ["approved"])
        self.assertEqual(self.ui.safety_shown, 1)  # one dialog, no second Check again
        self.assertEqual(self.host.calls.count("enrol"), 1)
        self.assertEqual(sleeps, [APPROVAL_INTERVAL, APPROVAL_INTERVAL])

    def test_rejected_while_waiting_does_not_re_enrol(self):
        ctl = self.controller_sleeping([])
        self.ui.watch_outcomes = []
        real_state = self.host.key_state

        def state(token):
            if "enrol" in self.host.calls:
                self.host.state["device"] = {"id": "dev-new", "status": "rejected"}
            return real_state(token)

        self.host.key_state = state
        self.assertIsNone(ctl._unlock(ORIGIN, TOKEN))  # the dialog is then Cancelled (the fake's default)
        self.assertEqual(self.ui.watch_outcomes, ["gone"])
        self.assertEqual(self.host.calls.count("enrol"), 1)

    def test_cancel_at_the_code_dialog(self):
        ctl, _ = self.controller()
        self.assertIsNone(ctl._unlock(ORIGIN, TOKEN))
        self.assertEqual(self.ui.safety_shown, 1)

    def test_the_fake_dialog_runs_no_watcher_unless_asked(self):
        ctl, _ = self.controller()
        ctl._unlock(ORIGIN, TOKEN)
        self.assertEqual(self.host.calls.count("state"), 1)

    def test_sign_out_wipes_the_keychain(self):
        ctl, client = self.controller()
        ctl._unlock(ORIGIN, TOKEN)  # enrols and remembers the tenant
        self.assertEqual(len(self.keys.items), 1)
        ctl.sign_out()
        self.assertEqual(self.keys.items, {})
        self.assertEqual(client.revoked, [TOKEN])
        self.assertIsNone(self.store.load())

    def test_sign_out_reports_a_keychain_that_would_not_delete(self):
        ctl, _ = self.controller()
        ctl._unlock(ORIGIN, TOKEN)
        self.keys.fail = keychain.FAILED
        ctl.sign_out()
        self.assertEqual(self.ui.messages[-1][0], "error")
        self.assertIsNone(self.store.load())  # the token is gone regardless

    def test_refresh_drops_the_keys(self):
        self.host.state["device"] = {"id": DEVICE_ID, "status": "active"}
        self.host.grant = bytes.fromhex(GRANT["boxHex"])
        self.keys.put(ORIGIN, TENANT, vector_blob())
        wiped = []
        real = unseal.Unlocked.wipe
        ctl, client = self.controller()
        client.sealed_page = lambda token, table, after, limit=1000: tombstone_frame([]) if table == "tombstones" else frame([])
        with mock.patch.object(unseal.Unlocked, "wipe", lambda self_: (wiped.append(1), real(self_))[1]):
            ctl.refresh()
        self.assertEqual(wiped, [1])
        self.assertEqual(self.ui.messages[-1][0], "info")

    def test_refresh_without_keys_stops(self):
        self.host.state["tsk"] = None
        ctl, _ = self.controller()
        ctl.refresh()
        self.assertIn("Set up your keys", self.ui.messages[-1][1])


if __name__ == "__main__":
    unittest.main()


class Stopper:
    """The slice of threading.Event the wait uses."""

    def __init__(self):
        self.flag = False

    def is_set(self):
        return self.flag

    def wait(self, seconds):
        raise AssertionError("the wall clock must not be used")


class ScriptedClient:
    def __init__(self, *steps):
        self.steps = list(steps)
        self.calls = 0

    def key_state(self, token):
        self.calls += 1
        step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
        if isinstance(step, Exception):
            raise step
        return {"tenantId": TENANT, "tsk": 1, "device": step}


def dev(status, id="d1"):
    return {"id": id, "status": status}


class AwaitApproval(unittest.TestCase):
    def run_wait(self, *steps, stop=None, max_checks=APPROVAL_MAX_CHECKS, on_sleep=None):
        client = ScriptedClient(*steps)
        stop = stop or Stopper()
        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            if on_sleep:
                on_sleep(len(sleeps), stop)

        outcome = await_approval(client, TOKEN, "d1", stop, sleep, max_checks)
        return outcome, client.calls, sleeps

    def test_approve_after_pending(self):
        self.assertEqual(self.run_wait(dev("pending"), dev("pending"), dev("active")), ("approved", 3, [3.0, 3.0, 3.0]))

    def test_the_gone_states_stop_the_wait(self):
        for status in ("rejected", "expired", "revoked", "anything-else"):
            with self.subTest(status):
                self.assertEqual(self.run_wait(dev("pending"), dev(status))[0], "gone")

    def test_a_different_device_or_none_is_gone(self):
        self.assertEqual(self.run_wait(dev("active", "other"))[0], "gone")
        self.assertEqual(self.run_wait(dev("pending"), None)[0], "gone")

    def test_transient_errors_retry_on_the_next_tick(self):
        for failure in ("network", "unavailable", "rate_limited"):
            with self.subTest(failure):
                outcome, calls, _ = self.run_wait(ApiError(failure), ApiError(failure), dev("active"))
                self.assertEqual((outcome, calls), ("approved", 3))

    def test_any_other_error_ends_the_wait(self):
        for failure in ("invalid_token", "bad_response", "tls"):
            with self.subTest(failure):
                self.assertEqual(self.run_wait(dev("pending"), ApiError(failure)), ("failed", 2, [3.0, 3.0]))

    def test_cancel_stops_without_another_request(self):
        def cancel(n, stop):
            if n == 2:
                stop.flag = True

        outcome, calls, _ = self.run_wait(dev("pending"), on_sleep=cancel)
        self.assertEqual((outcome, calls), ("stopped", 1))

    def test_cancel_during_a_request_discards_its_answer(self):
        stop = Stopper()

        class Client:
            def key_state(self, token):
                stop.flag = True
                return {"device": dev("active")}

        self.assertEqual(await_approval(Client(), TOKEN, "d1", stop, lambda s: None), "stopped")

    def test_capped_at_400_checks(self):
        outcome, calls, sleeps = self.run_wait(dev("pending"))
        self.assertEqual((outcome, calls, len(sleeps)), ("stopped", 400, 400))

    def test_default_sleep_waits_on_the_stop_event(self):
        waited = []

        class Event:
            def is_set(self):
                return False

            def wait(self, seconds):
                waited.append(seconds)

        client = ScriptedClient(dev("active"))
        self.assertEqual(await_approval(client, TOKEN, "d1", Event()), "approved")
        self.assertEqual(waited, [3.0])
