"""Where the token lives (SECURITY.md section 20.4): LibreOffice's password container, keyed by the API origin.

We refuse to keep the token unless a master password exists: save() checks after the store call (LibreOffice can
create the master password during it) and removes the entry again if there is none. The connect dialog tells the
user to turn on "Save passwords for web connections" and set a master password.
The token is never written to the document, its properties, a file of ours or a log. What we keep in our own
file in the user profile is the origin and the expiry date, which are not secrets.
"""

from __future__ import annotations

import json
import os
from typing import Any, Optional, Tuple

USER_NAME = "pane-spreadsheet-token"
STATE_FILE = "pane-extension.json"


class Passwords:
    """The slice of PasswordContainer we use. The UNO adapter and the test fake both implement it."""

    def add_persistent(self, url: str, user: str, password: str) -> None: ...
    def find(self, url: str, user: str) -> Optional[str]: ...
    def remove_persistent(self, url: str, user: str) -> None: ...
    def has_master_password(self) -> bool: ...
    def persistent_allowed(self) -> bool: ...


class UnoPasswords(Passwords):
    def __init__(self, ctx: Any, handler: Any = None) -> None:
        self._container = ctx.ServiceManager.createInstanceWithContext("com.sun.star.task.PasswordContainer", ctx)
        # The container asks for (or asks the user to create) the master password through this handler.
        if handler is None:
            try:
                handler = ctx.ServiceManager.createInstanceWithContext("com.sun.star.task.InteractionHandler", ctx)
            except Exception:
                handler = None
        self._handler = handler

    def add_persistent(self, url: str, user: str, password: str) -> None:
        try:
            self._container.addPersistent(url, user, (password,), self._handler)
        except Exception:
            # NoMasterException when "Save passwords for web connections" is off, or a cancelled master password.
            raise PermissionError("persistent_storage_disabled") from None

    def find(self, url: str, user: str) -> Optional[str]:
        record = self._container.findForName(url, user, self._handler)
        if record is None or not record.UserList:
            return None
        for entry in record.UserList:
            if entry.UserName == user and entry.Passwords:
                return str(entry.Passwords[0])
        return None

    def remove_persistent(self, url: str, user: str) -> None:
        try:
            self._container.removePersistent(url, user)
        except Exception:
            pass  # nothing stored under this key

    def has_master_password(self) -> bool:
        try:
            return bool(self._container.hasMasterPassword())
        except Exception:
            return False

    def persistent_allowed(self) -> bool:
        try:
            return bool(self._container.isPersistentStoringAllowed())
        except Exception:
            return False


class TokenStore:
    def __init__(self, passwords: Passwords, state_dir: str) -> None:
        self._passwords = passwords
        self._state_path = os.path.join(state_dir, STATE_FILE)

    @property
    def passwords(self) -> Passwords:
        return self._passwords

    def _read_state(self) -> Tuple[Optional[str], Optional[str]]:
        try:
            with open(self._state_path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return None, None
        if not isinstance(data, dict):
            return None, None
        origin, expires = data.get("origin"), data.get("expiresAt")
        return (origin if isinstance(origin, str) else None, expires if isinstance(expires, str) else None)

    def origin(self) -> Optional[str]:
        return self._read_state()[0]

    def tenant_id(self) -> Optional[str]:
        """Not a secret. Remembered so Sign out can find the keychain entry it has to delete."""
        try:
            with open(self._state_path, "r", encoding="utf-8") as f:
                value = json.load(f).get("tenantId")
        except (OSError, ValueError, AttributeError):
            return None
        return value if isinstance(value, str) else None

    def set_tenant_id(self, tenant_id: str) -> None:
        origin, expires = self._read_state()
        if origin is None:
            return
        self._write_state(origin, expires, tenant_id)

    def _write_state(self, origin: str, expires_at: Optional[str], tenant_id: Optional[str]) -> None:
        os.makedirs(os.path.dirname(self._state_path), exist_ok=True)
        state = {"origin": origin, "expiresAt": expires_at}
        if tenant_id is not None:
            state["tenantId"] = tenant_id
        tmp = self._state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f)
        os.replace(tmp, self._state_path)

    def expires_at(self) -> Optional[str]:
        return self._read_state()[1]

    def load(self) -> Optional[Tuple[str, str]]:
        """(origin, token), or None when this machine is not paired."""
        origin, _ = self._read_state()
        if origin is None:
            return None
        token = self._passwords.find(origin, USER_NAME)
        return (origin, token) if token else None

    def save(self, origin: str, token: str, expires_at: str) -> None:
        if not self._passwords.persistent_allowed():
            raise PermissionError("persistent_storage_disabled")
        self._passwords.add_persistent(origin, USER_NAME, token)
        # Checked after, not before: the interaction handler may create the master password during add_persistent.
        if not self._passwords.has_master_password():
            self._passwords.remove_persistent(origin, USER_NAME)
            raise PermissionError("no_master_password")
        previous = self._read_state()[0]
        self._write_state(origin, expires_at, self.tenant_id() if previous == origin else None)

    def clear(self) -> None:
        origin, _ = self._read_state()
        if origin is not None:
            self._passwords.remove_persistent(origin, USER_NAME)
        try:
            os.remove(self._state_path)
        except OSError:
            pass
