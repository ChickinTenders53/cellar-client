"""The sheets Pane writes (PRI-643 layout spec): friendly headers, real dates, readable account names.

Mirrors apps/excel-addin/src/model.ts. A header here is also the contract with the user's workbook: columns are
found in the sheet by header text (D3), so renaming one in the sheet makes the next refresh stop.
"""

from __future__ import annotations

import datetime
import math
from typing import Any, Callable, Dict, List, Mapping, NamedTuple, Optional, Sequence

from .picker import account_label, account_type_label

Cell = Any  # str, or float for numbers and date serials
Row = Mapping[str, Any]
Accounts = Mapping[str, Row]  # by account id

TEXT, DATE, DATETIME, MONEY = "text", "date", "datetime", "money"

# Number format codes (en-US locale). Text is the standard Text format, applied by the writer.
FORMAT_CODES = {
    DATE: "YYYY-MM-DD",
    DATETIME: "YYYY-MM-DD HH:MM",
    MONEY: "[$$-409]#,##0.00;-[$$-409]#,##0.00",
}


class Column(NamedTuple):
    header: str
    kind: str
    width: int  # points, as in the Excel add-in; the writer converts
    value: Callable[[Row, Accounts], Any]
    is_key: bool = False


def _field(key: str) -> Callable[[Row, Accounts], Any]:
    return lambda row, accounts: row.get(key)


def _account_name(row: Row, accounts: Accounts) -> str:
    a = accounts.get(str(row.get("accountId")))
    return account_label(a) if a is not None else ""


def _institution(row: Row, accounts: Accounts) -> Any:
    a = accounts.get(str(row.get("accountId")))
    return a.get("institutionName") if a is not None else None


TRANSACTION_COLUMNS: Sequence[Column] = (
    Column("Date", DATE, 80, _field("postedDate")),
    Column("Description", TEXT, 280, _field("description")),
    Column("Amount", MONEY, 90, _field("amount")),
    Column("Account", TEXT, 200, _account_name),
    Column("Institution", TEXT, 140, _institution),
    Column("Transaction ID", TEXT, 110, _field("id"), True),
    Column("Account ID", TEXT, 110, _field("accountId")),
)

ACCOUNT_COLUMNS: Sequence[Column] = (
    Column("Account", TEXT, 200, lambda row, accounts: account_label(row)),
    Column("Institution", TEXT, 140, _field("institutionName")),
    Column("Type", TEXT, 100, lambda row, accounts: account_type_label(row.get("accountType"))),
    Column("Current balance", MONEY, 110, _field("current")),
    Column("Available", MONEY, 100, _field("available")),
    Column("Last synced", DATETIME, 120, _field("asOf")),
    Column("Account ID", TEXT, 110, _field("id"), True),
)

# One balance per sync per account (PRI-272). "Balance ID" is the row key a refresh upserts on.
BALANCE_HISTORY_COLUMNS: Sequence[Column] = (
    Column("Date", DATETIME, 120, _field("pulledAt")),
    Column("Account", TEXT, 200, _account_name),
    Column("Institution", TEXT, 140, _institution),
    Column("Balance", MONEY, 100, _field("current")),
    Column("Available", MONEY, 100, _field("available")),
    Column("Balance ID", TEXT, 110, _field("balanceId"), True),
    Column("Account ID", TEXT, 110, _field("accountId")),
)


class SheetSpec(NamedTuple):
    kind: str  # the key refresh() and the writer use
    name: str  # the sheet's name
    columns: Sequence[Column]


ACCOUNTS_SHEET = SheetSpec("accounts", "Accounts", ACCOUNT_COLUMNS)
TRANSACTIONS_SHEET = SheetSpec("transactions", "Transactions", TRANSACTION_COLUMNS)
BALANCE_HISTORY_SHEET = SheetSpec("history", "Balance History", BALANCE_HISTORY_COLUMNS)
SHEETS: Mapping[str, SheetSpec] = {s.kind: s for s in (ACCOUNTS_SHEET, TRANSACTIONS_SHEET, BALANCE_HISTORY_SHEET)}

# Raw export keys that headed the pre-PRI-643 sheets. Their presence in a header row means the old layout (D4).
OLD_LAYOUT_HEADERS = ("postedDate", "balanceId", "institutionName", "accountType", "accountId", "pulledAt")

_CALC_EPOCH = datetime.date(1899, 12, 30)  # Calc's day 0, the same as Excel's


def date_serial(ymd: Any) -> Any:
    """D5: a calendar date ("2026-09-01") as a Calc date value, with no time zone involved. "" if it is not one."""
    if not isinstance(ymd, str) or len(ymd) < 10 or ymd[4] != "-" or ymd[7] != "-":
        return ""
    try:
        day = datetime.date(int(ymd[0:4]), int(ymd[5:7]), int(ymd[8:10]))
    except ValueError:
        return ""
    return float((day - _CALC_EPOCH).days)


def date_time_serial(iso: Any, tz: Optional[datetime.tzinfo] = None) -> Any:
    """D5: a UTC ISO date-time as a Calc date-time value showing the user's local wall-clock time. `tz` is for tests."""
    if not isinstance(iso, str):
        return ""
    text = iso.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        moment = datetime.datetime.fromisoformat(text)
    except ValueError:
        return ""
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    local = moment.astimezone(tz)  # tz=None is the system's local zone
    midnight = datetime.datetime(local.year, local.month, local.day)
    wall = datetime.datetime(local.year, local.month, local.day, local.hour, local.minute, local.second)
    return (midnight.date() - _CALC_EPOCH).days + (wall - midnight).total_seconds() / 86400.0


def to_cell(column: Column, value: Any) -> Cell:
    """A text cell is always a str; money is a finite float or empty; dates are serial floats or empty."""
    if column.kind == MONEY:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return ""
        return float(value) if math.isfinite(value) else ""
    if column.kind == DATE:
        return date_serial(value)
    if column.kind == DATETIME:
        return date_time_serial(value)
    if isinstance(value, str):
        return value
    return "" if value is None else str(value)


def to_matrix(columns: Sequence[Column], rows: Sequence[Row], accounts: Optional[Accounts] = None) -> List[List[Cell]]:
    lookup = accounts or {}
    return [[to_cell(c, c.value(row, lookup)) for c in columns] for row in rows]


def account_lookup(accounts: Sequence[Row]) -> Dict[str, Row]:
    return {str(a.get("id")): a for a in accounts}


def is_posted(txn: Row) -> bool:
    """Pending items are not written (layout spec): a row appears on the refresh after it posts, under the same ID."""
    return str(txn.get("status") or "").lower() == "posted" and date_serial(txn.get("postedDate")) != ""


def transaction_rows(txns: Sequence[Row], accounts: Sequence[Row]) -> List[List[Cell]]:
    return to_matrix(TRANSACTION_COLUMNS, [t for t in txns if is_posted(t)], account_lookup(accounts))


def balance_rows(balances: Sequence[Row], accounts: Sequence[Row]) -> List[List[Cell]]:
    return to_matrix(BALANCE_HISTORY_COLUMNS, balances, account_lookup(accounts))


def plan_upsert(existing_ids: Sequence[str], rows: Sequence[Sequence[Cell]], key_index: int = 0) -> Dict[str, Any]:
    """Splits fresh rows against the IDs already in the sheet: rows whose ID is present are updated in place (by their
    index in the sheet), the rest are appended. A row is never added twice, in the sheet or within `rows` (last wins)."""
    at: Dict[str, int] = {}
    for i, ident in enumerate(existing_ids):
        if ident != "" and ident not in at:
            at[ident] = i
    updates: Dict[int, Sequence[Cell]] = {}
    appends: List[Sequence[Cell]] = []
    append_at: Dict[str, int] = {}
    for row in rows:
        ident = str(row[key_index])
        if ident in at:
            updates[at[ident]] = row
        elif ident in append_at:
            appends[append_at[ident]] = row
        else:
            append_at[ident] = len(appends)
            appends.append(row)
    return {"updates": sorted(updates.items()), "appends": appends}


class SheetLayoutError(Exception):
    """The sheet is not laid out the way Pane can safely write to it. Raised before anything is written to that sheet.
    `problem` is "missing" (with `header`), "old" or "occupied"."""

    def __init__(self, sheet: str, problem: str, header: str = "") -> None:
        super().__init__(problem)
        self.sheet = sheet
        self.problem = problem
        self.header = header

    def message(self) -> str:
        if self.problem == "missing":
            return 'The %s sheet is missing Cellar\'s "%s" column. Restore it, or rename the sheet to start a fresh one.' % (self.sheet, self.header)
        if self.problem == "old":
            return "This sheet uses Cellar's old layout. Rename or delete the %s sheet, then refresh to create the new one." % self.sheet
        return "The %s sheet already holds data that is not a Cellar table, so Cellar left it alone. Rename or delete the sheet, then refresh to create a new one." % self.sheet


def place_columns(sheet: str, columns: Sequence[Column], headers: Sequence[str]) -> List[int]:
    """D3/D4: the position of each Pane column in the sheet's header row, found by header text.
    Raises SheetLayoutError for the old layout, for a sheet with none of Pane's headers, and for a missing one."""
    if any(h in OLD_LAYOUT_HEADERS for h in headers):  # first: its raw keys tell it apart from a header the user deleted
        raise SheetLayoutError(sheet, "old")
    positions = [headers.index(c.header) if c.header in headers else -1 for c in columns]
    if all(p < 0 for p in positions):
        raise SheetLayoutError(sheet, "occupied")
    for c, p in zip(columns, positions):
        if p < 0:
            raise SheetLayoutError(sheet, "missing", c.header)
    return positions
