"""The three menu actions: Connect, Refresh, Sign out. UNO-free apart from the objects it is handed."""

from __future__ import annotations

from typing import Any, Callable, Optional, Tuple

from . import VERSION
from .api import ApiError
from .device import NO_KEY, PENDING, DeviceError, Enrolment, await_approval
from .keychain import KeychainError
from .unseal import UnsealError
from . import picker
from .model import SheetLayoutError
from .protocol import parse_origin, parse_pairing_code
from .cursor import cursors_for
from .refresh import pair, refresh, sign_out
from . import sealed
from .store import TokenStore

MESSAGES = {
    "invalid_token": "Cellar no longer accepts this connection (it expired or was revoked). Use Cellar > Connect with a new pairing code.",
    "invalid_code": "That pairing code is wrong, already used or expired. Codes last 10 minutes and work once. Make a new one in Cellar Settings.",
    "token_limit": "This account already has 10 spreadsheet connections. Revoke one in Cellar Settings, then connect again.",
    "rate_limited": "Cellar is limiting requests right now. Wait a few minutes and try again.",
    "range_too_large": "That is more data than one refresh can fetch.",
    "update_required": "This version of the Cellar extension is no longer accepted. Install the current .oxt (the extension does not update itself).",
    "unavailable": "Cellar could not complete the request. Check that the server is running and try again.",
    "network": "Could not reach Cellar. Check the address and that you are on the network that can reach it (for example, Tailscale).",
    "device_exists": "This connection already has a device whose key is not on this computer. Sign out, then Connect with a new pairing code.",
    "key_gone": "This device was removed in Cellar. Run the action again to enrol it afresh.",
    "bad_response": "Cellar sent a response this version of the extension does not understand, so nothing was changed. Install the current .oxt, or try again later.",
    "tls": "The connection to Cellar could not be verified (certificate or TLS error). The extension never connects without verifying the server.",
}

CONNECT_NOTE = (
    "Refresh writes your decrypted account and transaction data into this spreadsheet. Cellar cannot see or protect that "
    "copy, and deleting your Cellar account does not delete it.\n\n"
    "Cellar keeps the connection token in LibreOffice's password store, encrypted under your LibreOffice master password. "
    "LibreOffice needs \"Save passwords for web connections\" on and a master password set (Tools > Options > "
    "LibreOffice > Security > Passwords) before it will store it."
)


DEVICE_MESSAGES = {
    "tenant_mismatch": "The key Cellar sent belongs to a different account than this connection. Nothing was opened. Sign out and Connect again.",
    "device_exists": MESSAGES["device_exists"],
    "key_corrupt": "The device key on this computer could not be read. Run the action again to enrol this device afresh.",
    "keychain_unavailable": "This computer's keychain is not available, and Cellar will not keep the device key anywhere else. Unlock or start your keychain (macOS Keychain, Windows Credential Manager, or a Secret Service such as GNOME Keyring) and try again.",
    "keychain_failed": "The keychain refused the device key. Nothing was opened.",
    "bad_grant": "The key Cellar sent for this device could not be opened. Nothing was opened.",
    "crypto_unavailable": "The encryption library bundled with this extension could not be loaded. Reinstall the current .oxt.",
}

NO_KEYS_YET = "Set up your keys in the Cellar web app first (Settings > Encryption keys), then run this again."
SAFETY_PROMPT = "Approve this device in Cellar on a device that is already unlocked, and check the words match."


class Ui:
    """What the controller needs from the screen. The UNO dialogs and the test fake both implement it."""

    def ask_connect(self, note: str, default_origin: str) -> Optional[Tuple[str, str]]: ...
    def info(self, title: str, text: str) -> None: ...
    def error(self, title: str, text: str) -> None: ...
    def confirm(self, title: str, text: str) -> bool: ...
    def progress(self, text: str) -> Callable[[], None]: ...  # returns a function that ends it
    def show_safety_code(self, text: str, words: list, watch: Optional[Callable[[Any], str]] = None) -> bool: ...
    # True = "Check again" (or the watch saw approval and closed the dialog), False = cancelled. `watch(stop)` is run off
    # the UI thread while the dialog is open; stop is a threading.Event the Ui sets when the dialog closes.
    def pick_accounts(self, groups: list, selected: set) -> Optional[set]: ...  # None = cancelled


class Controller:
    def __init__(self, ui: Ui, store: TokenStore, client_for: Callable[[str], Any], writer_for_document: Callable[[], Optional[Callable]], selection_for_document: Callable[[], Any] = lambda: None, enrolment_for: Optional[Callable[[str], Enrolment]] = None, cursors_for_document: Callable[[], Any] = lambda: None, open_record: Callable = sealed.open_record, sleep: Optional[Callable[[float], None]] = None) -> None:
        self._ui = ui
        self._store = store
        self._client_for = client_for
        self._writer_for_document = writer_for_document
        self._selection_for_document = selection_for_document
        self._enrolment_for = enrolment_for
        self._cursors_for_document = cursors_for_document
        self._open_record = open_record
        self._sleep = sleep  # injected by tests so the approval wait never depends on the wall clock

    def connect(self) -> None:
        answer = self._ui.ask_connect(CONNECT_NOTE, self._store.origin() or "")
        if answer is None:
            return
        origin = parse_origin(answer[0])
        code = parse_pairing_code(answer[1])
        if origin is None:
            self._ui.error("Cellar", "The Cellar address must be an https address such as https://pane.example.ts.net (no path).")
            return
        if code is None:
            self._ui.error("Cellar", "That is not a pairing code. It is 10 letters and digits, shown in Cellar Settings > LibreOffice.")
            return
        try:
            expires = pair(self._store, self._client_for, origin, code)
        except ApiError as err:
            self._ui.error("Cellar", MESSAGES.get(err.failure, MESSAGES["unavailable"]))
            return
        except PermissionError:
            self._ui.error("Cellar", "LibreOffice cannot store the connection token. In Tools > Options > LibreOffice > Security > Passwords, tick \"Save passwords for web connections\" and set a master password, then connect again. Nothing was stored.")
            return
        self._ui.info("Cellar", "Connected. This connection expires on %s (re-connect to renew)." % expires[:10])
        unlocked = self._unlock(origin, self._store.load()[1])
        if unlocked is not None:
            unlocked.wipe()  # Connect only enrols; Refresh opens the grant again when it needs the keys

    def _unlock(self, origin: str, token: str):
        """Enrol this device if needed, show the safety code until the user stops pressing Check again, and return the
        opened keys (the caller wipes them), or None when it did not unlock. While the dialog is open a watcher polls the key
        state and closes it when the website approves, so Check again is only needed if that wait ends otherwise."""
        if self._enrolment_for is None:
            return None
        enrolment = self._enrolment_for(origin)
        client = self._client_for(origin)
        try:
            while True:
                status = enrolment.unlock(client, token)
                if status.kind == NO_KEY:
                    self._ui.info("Cellar", NO_KEYS_YET)
                    return None
                if status.kind != PENDING:
                    return status.unlocked
                device_id = status.device_id

                def watch(stop: Any, device_id: str = device_id, client: Any = client) -> str:
                    return await_approval(client, token, device_id, stop, self._sleep)

                if not self._ui.show_safety_code(SAFETY_PROMPT, status.words, watch):
                    return None
        except ApiError as err:
            self._ui.error("Cellar", MESSAGES.get(err.failure, MESSAGES["unavailable"]))
        except (DeviceError, KeychainError, UnsealError) as err:
            self._ui.error("Cellar", DEVICE_MESSAGES.get(err.code, MESSAGES["unavailable"]))
        return None

    def refresh(self) -> None:
        current = self._store.load()
        if current is None:
            self._ui.error("Cellar", "Not connected yet. Use Cellar > Connect first.")
            return
        write = self._writer_for_document()
        if write is None:
            self._ui.error("Cellar", "Open a Calc spreadsheet first.")
            return
        origin, token = current
        if self._enrolment_for is None:
            self._ui.error("Cellar", DEVICE_MESSAGES["crypto_unavailable"])
            return
        # Each Refresh re-reads the grant and opens it with the keychain key. The keys live for this Refresh only.
        unlocked = self._unlock(origin, token)
        if unlocked is None:
            return
        try:
            self._refresh(origin, token, write, unlocked)
        finally:
            unlocked.wipe()

    def _refresh(self, origin: str, token: str, write: Callable, unlocked: Any) -> None:
        selection = self._selection_for_document()
        choose = None
        if selection is not None:
            def choose(accounts: list) -> set:
                return picker.reconcile(selection.load(), [str(a.get("id")) for a in accounts])
        store = self._cursors_for_document()
        client = self._client_for(origin)
        cursors = cursors_for(store, unlocked.tenant, origin)

        def pull(pick: Any) -> sealed.Pulled:
            return sealed.pull(client, token, unlocked, cursors, pick, self._open_record)

        def commit(pulled: sealed.Pulled) -> None:
            if store is not None:
                store.save({"tenantId": unlocked.tenant, "origin": origin, "cursors": pulled.cursors})

        end = self._ui.progress("Refreshing from Cellar...")
        try:
            counts = refresh(pull, write, choose, commit)
        except ApiError as err:
            end()
            self._ui.error("Cellar", MESSAGES.get(err.failure, MESSAGES["unavailable"]))
            return
        except SheetLayoutError as err:
            end()
            self._ui.error("Cellar", err.message())
            return
        end()
        text = "Refreshed %d accounts, %d transactions and %d balances into the Accounts, Transactions and Balance History sheets." % (counts["accounts"], counts["transactions"], counts["balances"])
        if counts["removed"]:
            text += " %d rows that were deleted in Cellar were removed." % counts["removed"]
        if counts["failed"]:
            text += " %d records could not be opened and were skipped; Refresh will try them again." % counts["failed"]
        self._ui.info("Cellar", text)

    def accounts(self) -> None:
        """Pane > Accounts...: pick which accounts Refresh pulls into this spreadsheet. Saved in the document."""
        current = self._store.load()
        if current is None:
            self._ui.error("Cellar", "Not connected yet. Use Cellar > Connect first.")
            return
        selection = self._selection_for_document()
        if selection is None:
            self._ui.error("Cellar", "Open a Calc spreadsheet first.")
            return
        origin, token = current
        if self._enrolment_for is None:
            self._ui.error("Cellar", DEVICE_MESSAGES["crypto_unavailable"])
            return
        unlocked = self._unlock(origin, token)
        if unlocked is None:
            return
        try:
            rows = sealed.read_accounts(self._client_for(origin), token, unlocked, self._open_record)
        except ApiError as err:
            self._ui.error("Cellar", MESSAGES.get(err.failure, MESSAGES["unavailable"]))
            return
        finally:
            unlocked.wipe()
        groups = picker.group_accounts(rows)
        ids = [a["id"] for g in groups for a in g["accounts"]]
        before = picker.reconcile(selection.load(), ids)
        chosen = self._ui.pick_accounts(groups, before)
        if chosen is not None:
            selection.save(picker.to_stored(chosen, ids))
            if set(chosen) != before:
                # An account ticked now may hold records older than the cursors: pull everything on the next Refresh.
                store = self._cursors_for_document()
                if store is not None:
                    store.clear()

    def sign_out(self) -> None:
        if self._store.load() is None and self._store.origin() is None:
            self._ui.info("Cellar", "Not connected.")
            return
        if not self._ui.confirm("Cellar", "Revoke this connection and remove it from this computer? Data already in spreadsheets stays there."):
            return
        tenant = self._store.tenant_id()
        origin = self._store.origin()
        sign_out(self._store, self._client_for)
        wiped = True
        if self._enrolment_for is not None and tenant is not None and origin is not None:
            try:
                self._enrolment_for(origin).forget(tenant)
            except KeychainError:
                wiped = False
        if wiped:
            self._ui.info("Cellar", "Signed out. The connection is revoked and the token and device key are removed.")
        else:
            self._ui.error("Cellar", "Signed out and the connection is revoked, but the device key could not be removed from your keychain. Delete the \"Cellar LibreOffice device key\" item there by hand.")

    def about(self) -> None:
        origin = self._store.origin()
        state = "Connected to %s until %s." % (origin, (self._store.expires_at() or "?")[:10]) if origin else "Not connected."
        self._ui.info("Cellar for LibreOffice %s" % VERSION, state + "\n\nThe extension has no auto-update: install new versions by hand.")

    def run(self, action: str) -> None:
        handler = {"connect": self.connect, "accounts": self.accounts, "refresh": self.refresh, "signout": self.sign_out, "about": self.about}.get(action)
        if handler is not None:
            handler()
