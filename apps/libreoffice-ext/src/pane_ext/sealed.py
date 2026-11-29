"""The sealed pull: ciphertext frames from /export/v1/sealed, opened in memory, as rows for the sheets (PRI-958).

A Python port of apps/excel-addin/src/frame.ts (the version 2 and 3 frames, parsed strictly), the paging in sealed.ts
and the record mapping in sealed-map.ts. Nothing here touches the network (api.Client does) or a sheet (writer.py).

  version 2 (records): u8 2 | u8 has_more (0|1) | u32 count, then per record:
      u64 seq | 16-byte row uuid | u32 length | sealed bytes | u32 meta_length | meta_length bytes of UTF-8 JSON object
  version 3 (tombstones): u8 3 | u8 has_more | u32 count, then per row: u64 seq | 16-byte uuid | u8 tbl

A frame that does not parse exactly is refused whole: a page is never half-used. Failures carry a code only
(`bad_response`), never a byte of the response.
"""

from __future__ import annotations

import json
import re
import struct
import uuid
from typing import Any, Callable, Dict, List, Mapping, NamedTuple, Optional, Sequence, Set

from .api import ApiError, ResyncRequired
from .unseal import UnsealError, open_record

PAGE = 1000
# A runaway server cannot keep Refresh reading forever: 200 pages is 200,000 rows per table.
MAX_PAGES = 200
FRAME_RECORDS, FRAME_TOMBSTONES = 2, 3
TOMBSTONE_ROW = 25
MAX_SEQ = 0x7FFFFFFFFFFFFFFF

# apps/api/src/export/sealed.ts: the `tbl` byte of a tombstone.
TBL = {"accounts": 1, "balances": 2, "transactions": 3}
# The table name each record is bound to inside its ciphertext (balances are stored in account_balances).
BINDING = {"accounts": "accounts", "balances": "account_balances", "transactions": "transactions"}


class Record(NamedTuple):
    seq: int
    id: str
    sealed: bytes
    meta: Mapping[str, Any]


class Tombstone(NamedTuple):
    seq: int
    id: str
    tbl: int


def _bad() -> ApiError:
    return ApiError("bad_response")


def _meta(raw: bytes) -> Mapping[str, Any]:
    def refuse(name: str) -> Any:
        raise ValueError(name)

    try:
        value = json.loads(raw.decode("utf-8"), parse_constant=refuse)
    except ValueError:  # includes UnicodeDecodeError and JSONDecodeError
        raise _bad() from None
    if not isinstance(value, dict):
        raise _bad()
    for v in value.values():
        if v is not None and (isinstance(v, bool) or not isinstance(v, (str, int, float))):
            raise _bad()
    return value


def parse_frame(data: bytes) -> tuple:
    """(has_more, [Record]). Raises ApiError("bad_response") for anything but a well-formed version 2 frame."""
    if len(data) < 6 or data[0] != FRAME_RECORDS or data[1] not in (0, 1):
        raise _bad()
    (count,) = struct.unpack_from(">I", data, 2)
    rows: List[Record] = []
    o = 6
    for _ in range(count):
        if o + 28 > len(data):
            raise _bad()
        (seq,) = struct.unpack_from(">Q", data, o)
        row_id = str(uuid.UUID(bytes=bytes(data[o + 8 : o + 24])))
        (length,) = struct.unpack_from(">I", data, o + 24)
        m = o + 28 + length
        if m + 4 > len(data):
            raise _bad()
        (meta_len,) = struct.unpack_from(">I", data, m)
        if m + 4 + meta_len > len(data):
            raise _bad()
        rows.append(Record(seq, row_id, bytes(data[o + 28 : m]), _meta(bytes(data[m + 4 : m + 4 + meta_len]))))
        o = m + 4 + meta_len
    if o != len(data):
        raise _bad()
    return data[1] == 1, rows


def parse_tombstone_frame(data: bytes) -> tuple:
    if len(data) < 6 or data[0] != FRAME_TOMBSTONES or data[1] not in (0, 1):
        raise _bad()
    (count,) = struct.unpack_from(">I", data, 2)
    if len(data) != 6 + count * TOMBSTONE_ROW:
        raise _bad()
    rows = []
    for i in range(count):
        o = 6 + i * TOMBSTONE_ROW
        (seq,) = struct.unpack_from(">Q", data, o)
        rows.append(Tombstone(seq, str(uuid.UUID(bytes=bytes(data[o + 8 : o + 24]))), data[o + 24]))
    return data[1] == 1, rows


def _floor(body: bytes, refused: int) -> int:
    """The `floor` of a `resync_required` body: 1 to 19 digits, at most 2^63-1, strictly above the refused cursor."""
    try:
        parsed = json.loads(body.decode("utf-8"))
    except ValueError:
        raise _bad() from None
    if not isinstance(parsed, dict) or parsed.get("error") != "resync_required":
        raise _bad()
    text = parsed.get("floor")
    if not isinstance(text, str) or re.match(r"^[0-9]{1,19}\Z", text) is None:
        raise _bad()
    floor = int(text)
    if floor > MAX_SEQ or floor <= refused:
        raise _bad()
    return floor


def _read_pages(client: Any, token: str, table: str, after: int, parse: Callable[[bytes], tuple]) -> list:
    out: list = []
    cursor = after
    restarted = False
    page = 0
    while page < MAX_PAGES:
        page += 1
        try:
            raw = client.sealed_page(token, table, str(cursor), PAGE)
        except ResyncRequired as err:
            # PRI-937: the cursor is below the compaction floor. Restart once from the floor; anything else fails closed.
            if restarted:
                raise _bad() from None
            cursor = _floor(err.body, cursor)
            restarted = True
            out = []
            page = 0
            continue
        has_more, rows = parse(raw)
        out.extend(rows)
        if not has_more:
            return out
        # has_more with an empty page, or a cursor that does not advance, would loop forever.
        if not rows or rows[-1].seq <= cursor:
            raise _bad()
        cursor = rows[-1].seq
    raise ApiError("range_too_large")


def read_sealed(client: Any, token: str, table: str, after: int = 0) -> List[Record]:
    """Every record of `table` with seq above `after`, in ascending seq."""
    return _read_pages(client, token, table, after, parse_frame)


def read_tombstones(client: Any, token: str, after: int = 0) -> List[Tombstone]:
    """The deletion signal: every tombstone with seq above `after`, for all tables."""
    return _read_pages(client, token, "tombstones", after, parse_tombstone_frame)


def live_records(records: Sequence[Record], tombstones: Sequence[Tombstone], tbl: int) -> List[Record]:
    """Per (table, id) the highest seq wins: a record survives unless a tombstone for its id carries a later seq (a row
    deleted and re-created has a later record, so it stays)."""
    gone: Dict[str, int] = {}
    for t in tombstones:
        if t.tbl == tbl and t.seq > gone.get(t.id, -1):
            gone[t.id] = t.seq
    best: Dict[str, Record] = {}
    for r in records:
        prev = best.get(r.id)
        if prev is None or r.seq >= prev.seq:
            best[r.id] = r
    return [r for r in best.values() if r.id not in gone or r.seq > gone[r.id]]


def removed_ids(records: Sequence[Record], tombstones: Sequence[Tombstone], tbl: int) -> Set[str]:
    """Ids whose latest word is a tombstone: they come out of the sheet."""
    keep = {r.id for r in live_records(records, tombstones, tbl)}
    return {t.id for t in tombstones if t.tbl == tbl and t.id not in keep}


# --- opened records -> the row shapes model.py reads ---

def _str(v: Any) -> Optional[str]:
    return v if isinstance(v, str) and v != "" else None


def _num(v: Any) -> Optional[float]:
    """Amounts are numbers on transactions and decimal strings on balances."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return v if v == v and v not in (float("inf"), float("-inf")) else None
    if isinstance(v, str) and re.match(r"^-?\d+(\.\d+)?\Z", v.strip()):
        return float(v)
    return None


def account_row(row_id: str, f: Mapping[str, Any], meta: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        "id": row_id,
        "name": _str(f.get("name")),
        "mask": _str(f.get("mask")),
        "accountType": _str(meta.get("account_type")),
        "connectionId": _str(meta.get("connection_id")),
        "institutionName": _str(meta.get("institution_name")),
        "current": _num(f.get("balance_current")),
        "available": _num(f.get("balance_available")),
        "asOf": _str(meta.get("balance_as_of")),
    }


def balance_row(row_id: str, f: Mapping[str, Any], meta: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        "balanceId": row_id,
        "accountId": _str(meta.get("account_id")),
        "pulledAt": _str(meta.get("pulled_at")),
        "current": _num(f.get("balance_current")),
        "available": _num(f.get("balance_available")),
    }


def transaction_row(row_id: str, f: Mapping[str, Any], meta: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        "id": row_id,
        "accountId": _str(meta.get("account_id")),
        "status": _str(meta.get("status")),
        "postedDate": _str(f.get("posted_at")),
        "description": _str(f.get("description")) or _str(f.get("merchant")),
        "amount": _num(f.get("amount")),
    }


ROW_OF = {"accounts": account_row, "balances": balance_row, "transactions": transaction_row}


class Pulled(NamedTuple):
    """What one pull found, as the row shapes model.py reads. Nothing has been written yet."""

    accounts: List[Dict[str, Any]]
    balances: List[Dict[str, Any]]
    transactions: List[Dict[str, Any]]
    removed: Dict[str, Set[str]]  # sheet kind ("accounts", "history", "transactions") -> ids to take out
    cursors: Dict[str, str]  # what to store once the sheets are written
    failed: int  # records that did not open; their table's cursor stays put so the next Refresh tries them again


SEQ_TEXT = re.compile(r"^[0-9]{1,19}\Z")


def clean_cursors(value: Any) -> Dict[str, int]:
    if not isinstance(value, dict):
        return {}
    return {k: int(v) for k, v in value.items() if k in ("balances", "transactions", "tombstones") and isinstance(v, str) and SEQ_TEXT.match(v) and int(v) <= MAX_SEQ}


def _open(keyring_owner: Any, table: str, rec: Record, open_fn: Callable) -> Optional[Dict[str, Any]]:
    try:
        fields = open_fn(keyring_owner.keyring, rec.sealed, {"tenant": keyring_owner.tenant, "table": BINDING[table], "id": rec.id})
    except UnsealError:
        return None
    return ROW_OF[table](rec.id, fields, rec.meta)


def read_accounts(client: Any, token: str, unlocked: Any, open_fn: Callable = open_record) -> List[Dict[str, Any]]:
    """Every account, opened (for the picker). Accounts are always read in full: they are few, and the other sheets'
    Account and Institution columns need every one of them."""
    rows = []
    for rec in read_sealed(client, token, "accounts", 0):
        row = _open(unlocked, "accounts", rec, open_fn)
        if row is not None:
            rows.append(row)
    return rows


def pull(
    client: Any,
    token: str,
    unlocked: Any,
    cursors: Mapping[str, int],
    choose: Optional[Callable[[list], Set[str]]] = None,
    open_fn: Callable = open_record,
) -> Pulled:
    """Fetch and open everything new since `cursors`. Everything is fetched before the caller touches a sheet: a
    failure part-way leaves the old data intact. Records of an account that is not ticked are never opened."""
    tombstones = read_tombstones(client, token, cursors.get("tombstones", 0))
    failed = 0
    account_recs = live_records(read_sealed(client, token, "accounts", 0), tombstones, TBL["accounts"])
    accounts = []
    unopened: Set[str] = set()  # accounts that did not open: their rows are failures too, not skips
    for rec in account_recs:
        row = _open(unlocked, "accounts", rec, open_fn)
        if row is None:
            failed += 1
            unopened.add(rec.id)
        else:
            accounts.append(row)
    pick: Optional[Set[str]] = None
    if choose is not None:
        pick = choose(accounts)
        accounts = [a for a in accounts if str(a["id"]) in pick]
    removed: Dict[str, Set[str]] = {"accounts": removed_ids(account_recs, tombstones, TBL["accounts"])}
    new_cursors: Dict[str, int] = dict(cursors)
    if tombstones:
        new_cursors["tombstones"] = max(t.seq for t in tombstones)
    out: Dict[str, List[Dict[str, Any]]] = {}
    for table, kind in (("balances", "history"), ("transactions", "transactions")):
        recs = read_sealed(client, token, table, cursors.get(table, 0))
        removed[kind] = removed_ids(recs, tombstones, TBL[table])
        rows = []
        table_failed = 0
        for rec in live_records(recs, tombstones, TBL[table]):
            owner = str(rec.meta.get("account_id"))
            if pick is not None and owner in unopened:
                table_failed += 1  # the account may open on a later Refresh; its rows must still be below the cursor
                continue
            if pick is not None and owner not in pick:
                continue
            row = _open(unlocked, table, rec, open_fn)
            if row is None:
                table_failed += 1
            else:
                rows.append(row)
        failed += table_failed
        if recs and not table_failed:
            new_cursors[table] = max(r.seq for r in recs)
        out[table] = rows
    return Pulled(accounts, out["balances"], out["transactions"], removed, {k: str(v) for k, v in new_cursors.items()}, failed)
