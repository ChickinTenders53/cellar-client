"""The pair and Refresh sequences. Pure logic: the network client and the sheet writer are passed in."""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional, Set, Tuple

from .api import ApiError
from .model import ACCOUNT_COLUMNS, balance_rows, to_matrix, transaction_rows
from .sealed import Pulled
from .store import TokenStore


def refresh(
    pull: Callable[[Optional[Callable[[list], Set[str]]]], Pulled],
    write: Callable[[str, list], Dict[str, int]],
    choose: Optional[Callable[[list], Set[str]]] = None,
    commit: Optional[Callable[[Pulled], None]] = None,
) -> Dict[str, int]:
    """Upsert the Accounts, Transactions and Balance History sheets, and take out the rows the server deleted.
    `pull(choose)` fetches and opens everything new (sealed.pull); `write(kind, rows)` upserts rows by their ID and
    `write.delete(kind, ids)` removes them. `choose(accounts)` returns the ticked account ids (PRI-641).
    `commit(pulled)` runs once the sheets are written: that is when the cursors move.
    Pending transactions are not written: they appear on a later refresh, once posted, under the same ID."""
    # Check the sheets first: a sheet in the old layout, or with a Pane header missing, stops the refresh before
    # anything is fetched or written (SheetLayoutError carries the one line to show).
    check = getattr(write, "check", None)
    if check is not None:
        for kind in ("accounts", "transactions", "history"):
            check(kind)
    # Fetch everything before touching a sheet: a failure part-way (rate limit, network) must leave the old data intact.
    pulled = pull(choose)
    account_rows = to_matrix(ACCOUNT_COLUMNS, pulled.accounts)
    history_rows = balance_rows(pulled.balances, pulled.accounts)
    transaction_rows_ = transaction_rows(pulled.transactions, pulled.accounts)

    write("accounts", account_rows)
    write("transactions", transaction_rows_)
    write("history", history_rows)
    delete = getattr(write, "delete", None)
    removed = 0
    if delete is not None:
        for kind in ("accounts", "transactions", "history"):
            removed += delete(kind, pulled.removed.get(kind, set()))
    if commit is not None:
        commit(pulled)
    return {"accounts": len(account_rows), "transactions": len(transaction_rows_), "balances": len(history_rows), "removed": removed, "failed": pulled.failed}


def pair(store: TokenStore, client_for: Callable[[str], Any], origin: str, code: str) -> str:
    """Exchange the code and save the new token first, then revoke the old one (SECURITY.md section 20.3, one per
    device). A failed exchange leaves the stored token working. Returns the expiry."""
    # Check first: a code exchanged and then not storable would leave a live token that nothing holds.
    if not store.passwords.persistent_allowed():
        raise PermissionError("persistent_storage_disabled")
    old: Optional[Tuple[str, str]] = store.load()
    client = client_for(origin)
    issued = client.exchange(code)
    try:
        store.save(origin, issued["token"], issued["expiresAt"])
    except (PermissionError, OSError):
        try:
            client.revoke(issued["token"])
            # Same origin: the failed save already overwrote or removed the old password entry, so the old token
            # is orphaned. Revoke it and drop the state file that points at nothing.
            if old is not None and old[0] == origin:
                client.revoke(old[1])
        except (ApiError, OSError, ValueError):
            pass
        if old is not None and old[0] == origin:
            store.clear()
        raise PermissionError("persistent_storage_disabled") from None
    if old is not None:
        old_origin, old_token = old
        # The new connection is already stored; cleanup of the old one must not report Connect as failed.
        try:
            if old_token != issued["token"]:
                client_for(old_origin).revoke(old_token)
            if old_origin != origin:
                store.passwords.remove_persistent(old_origin, "pane-spreadsheet-token")
        except (ApiError, OSError, ValueError):  # ssl.SSLError is an OSError
            pass
    return issued["expiresAt"]


def sign_out(store: TokenStore, client_for: Callable[[str], Any]) -> None:
    """Revoke on the server (best effort), then forget locally either way."""
    current = store.load()
    try:
        if current is not None:
            client_for(current[0]).revoke(current[1])
    except (ApiError, OSError, ValueError):
        pass
    finally:
        store.clear()
