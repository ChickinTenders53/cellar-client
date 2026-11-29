"""The nested account picker's logic (PRI-641): groups, the tri-state header and per-document persistence.
Pure functions; ui.py draws it and selection.py keeps it in the document. Mirrors apps/excel-addin/src/picker.ts."""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional, Sequence, Set

ALL, NONE, MIXED = "all", "none", "mixed"

_TYPES = {
    "CHECKING": "Checking",
    "SAVINGS": "Savings",
    "CREDITCARD": "Credit card",
    "CREDIT_CARD": "Credit card",
    "LOAN": "Loan",
    "MORTGAGE": "Mortgage",
    "INVESTMENT": "Investment",
    "401K": "401k",
    "IRA": "IRA",
    "BROKERAGE": "Brokerage",
    "BROKERAGEPRODUCT": "Brokerage",
}

_BOUNDARY = " \t\r\n:-\u2013\u2014"


def _s(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ("" if value is None else str(value))


def account_type_label(kind: Any) -> str:
    """D2: a known account type reads as a word; anything else is title-cased with "_" turned into spaces."""
    t = _s(kind)
    known = _TYPES.get(t.upper())
    if known:
        return known
    return " ".join(w[:1].upper() + w[1:] for w in t.replace("_", " ").lower().split(" "))


def _cut(name: str, n: int) -> str:
    return name[n:].lstrip(_BOUNDARY)


def _without_institution(name: str, row: Dict[str, Any]) -> str:
    """Sandbox names carry the bank in front ("mikomo TRADITIONAL IRA"). Drops a leading institution name, a leading
    word that is the institution's first word, or a leading provider id, case-insensitively. A name that is only the
    institution is dropped (the label then falls back to the type)."""
    lead = [x for x in (_s(row.get(k)) for k in ("institutionName", "institutionId", "providerId", "provider")) if x]
    lower = name.lower()
    if any(c.lower() == lower for c in lead):
        return ""
    for c in (x.lower() for x in lead):
        if lower.startswith(c) and len(name) > len(c) and name[len(c)] in _BOUNDARY:
            return _cut(name, len(c))
    first = name.split(None, 1)[0] if name.split() else ""
    if first and any(c.lower().split()[0] == first.lower() or c.lower() == first.lower() for c in lead):
        return _cut(name, len(first))
    return name


def account_label(row: Dict[str, Any]) -> str:
    """D1, 'Personal Checking ••8282': the name (else the type) without the institution prefix, and the last 4
    digits of the mask. Mirrors accountLabel in apps/excel-addin/src/picker.ts."""
    name = _without_institution(_s(row.get("name")), row) or account_type_label(row.get("accountType")) or "Account"
    last4 = "".join(ch for ch in _s(row.get("mask")) if ch.isdigit())[-4:]
    return "%s \u2022\u2022%s" % (name, last4) if last4 else name


def group_accounts(rows: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """One group per connection (two logins at one bank are two groups), in first-seen order. Each group is
    {connectionId, institution, accounts: [{id, label}]}."""
    groups: Dict[str, Dict[str, Any]] = {}
    for r in rows:
        # An export without connectionId (older server) falls back to the institution name so nothing is dropped.
        key = _s(r.get("connectionId")) or "inst:" + _s(r.get("institutionName"))
        g = groups.get(key)
        if g is None:
            g = groups[key] = {"connectionId": key, "institution": _s(r.get("institutionName")) or "Bank", "accounts": []}
        g["accounts"].append({"id": _s(r.get("id")), "label": account_label(r)})
    return list(groups.values())


def selected_count(group: Dict[str, Any], selected: Set[str]) -> int:
    return sum(1 for a in group["accounts"] if a["id"] in selected)


def group_state(group: Dict[str, Any], selected: Set[str]) -> str:
    n = selected_count(group, selected)
    return NONE if n == 0 else ALL if n == len(group["accounts"]) else MIXED


def group_heading(group: Dict[str, Any], selected: Set[str]) -> str:
    return "%s (%d of %d)" % (group["institution"], selected_count(group, selected), len(group["accounts"]))


def toggle_group(group: Dict[str, Any], selected: Set[str]) -> Set[str]:
    """Checked -> none; unchecked or mixed -> all."""
    clear = group_state(group, selected) == ALL
    ids = {a["id"] for a in group["accounts"]}
    return selected - ids if clear else selected | ids


def toggle_account(account_id: str, selected: Set[str]) -> Set[str]:
    return selected - {account_id} if account_id in selected else selected | {account_id}


def reconcile(stored: Optional[Dict[str, Any]], current_ids: Sequence[str]) -> Set[str]:
    """Stored choices apply to accounts seen before; an account never seen is ticked by default."""
    if not isinstance(stored, dict):
        return set(current_ids)
    known = set(_ids(stored.get("known")))
    chosen = set(_ids(stored.get("selected")))
    return {i for i in current_ids if i not in known or i in chosen}


def to_stored(selected: Iterable[str], current_ids: Sequence[str]) -> Dict[str, List[str]]:
    """What is persisted: account ids only. `known` tells a later session 'new account' from 'unticked'."""
    chosen = set(selected)
    return {"selected": [i for i in current_ids if i in chosen], "known": list(current_ids)}


def _ids(value: Any) -> List[str]:
    return [v for v in value if isinstance(v, str)] if isinstance(value, list) else []
