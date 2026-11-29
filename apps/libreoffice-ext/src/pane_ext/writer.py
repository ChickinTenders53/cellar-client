"""Writes the Accounts, Transactions and Balance History sheets of a Calc document, by upsert (PRI-643).

T-CLIENT-2 / SECURITY.md section 20.9: description and account names are provider text and may start with "=".
Cells are written with setDataArray only (strings and floats, never a formula API), and every column carries its
number format (Text for text columns) BEFORE any value goes in, so a string that starts with "=" cannot be read as a
formula. (On LibreOffice 24.2 and 26.8 setDataArray keeps such a string as text even without the format; the format
stays as a second control. In real Calc, tests/e2e/e2e_macro.py checks that an "=HYPERLINK" account name lands as
text and that Description is Text-formatted; tests/test_units.py checks the formats against a fake document.)

Pane's columns are found by their header text, wherever the user has put them (D3). Rows are matched on the ID
column's value, so sorting the sheet or reordering its columns changes nothing about which row is which. A refresh
never clears anything: a known ID is updated in place and a new ID is appended. The one thing it removes is a row
the server reported deleted (a tombstone, PRI-958), found by its ID. Only the cells under Pane's headers are
written; a column the user adds, inside the table or beside it, is kept.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Sequence, Set

from .model import FORMAT_CODES, SHEETS, TEXT, Cell, Column, SheetLayoutError, SheetSpec, place_columns, plan_upsert
from .protocol import CHUNK_ROWS

_NUMBER_FORMAT_TEXT = 256  # com.sun.star.util.NumberFormat.TEXT
_NAME_PREFIX = "Cellar_"  # the database range names the extension makes
_EARLIER_PREFIX = "Pane_"  # what builds before the Cellar rename (PRI-1739) named them; accepted and renamed in place
_PREFIXES = (_NAME_PREFIX, _EARLIER_PREFIX)

_BOLD = 150.0  # com.sun.star.awt.FontWeight.BOLD
_MM100_PER_POINT = 35.28


def _text(value: Any) -> str:
    return value if isinstance(value, str) else ""


class CalcWriter:
    """Callable as `write(kind, rows)`; returns {"added": n, "updated": m}. `check(kind)` raises SheetLayoutError
    if that sheet cannot be written, without writing anything."""

    def __init__(self, doc: Any, locale: Any, format_locale: Any = None) -> None:
        self._doc = doc
        self._locale = locale
        self._format_locale = format_locale if format_locale is not None else locale
        self._keys: Dict[str, int] = {}

    # --- reading the sheet ---

    def _used_end(self, sheet: Any) -> Optional[tuple]:
        """(last column, last row) of the used area, or None for a sheet with nothing in it."""
        cursor = sheet.createCursor()
        cursor.gotoEndOfUsedArea(False)
        addr = cursor.RangeAddress
        if addr.EndColumn == 0 and addr.EndRow == 0 and sheet.getCellByPosition(0, 0).Type.value == "EMPTY":
            return None
        return addr.EndColumn, addr.EndRow

    def _existing(self, spec: SheetSpec) -> Optional[Any]:
        sheets = self._doc.Sheets
        return sheets.getByName(spec.name) if sheets.hasByName(spec.name) else None

    def _layout(self, sheet: Any, spec: SheetSpec, end: tuple) -> List[int]:
        row = sheet.getCellRangeByPosition(0, 0, end[0], 0).getDataArray()[0]
        return place_columns(spec.name, spec.columns, [_text(h) for h in row])

    def check(self, kind: str) -> None:
        spec = SHEETS[kind]
        sheet = self._existing(spec)
        end = self._used_end(sheet) if sheet is not None else None
        if end is not None:
            self._layout(sheet, spec, end)

    # --- formats ---

    def _format_key(self, kind: str) -> int:
        if kind not in self._keys:
            formats = self._doc.NumberFormats
            if kind == TEXT:
                self._keys[kind] = formats.getStandardFormat(_NUMBER_FORMAT_TEXT, self._locale)
            else:
                code = FORMAT_CODES[kind]
                key = formats.queryKey(code, self._format_locale, False)
                self._keys[kind] = key if key != -1 else formats.addNew(code, self._format_locale)
        return self._keys[kind]

    def _write_columns(self, sheet: Any, columns: Sequence[Column], positions: Sequence[int], rows: Sequence[Sequence[Cell]], top: int, as_text: bool = False) -> None:
        """Formats, then values, each Pane column on its own range, so columns the user inserted between them are
        never touched."""
        if not rows:
            return
        ranges = [sheet.getCellRangeByPosition(pos, top, pos, top + len(rows) - 1) for pos in positions]
        for column, rng in zip(columns, ranges):
            rng.NumberFormat = self._format_key(TEXT if as_text else column.kind)  # formats land before any value does
        for i, rng in enumerate(ranges):
            rng.setDataArray(tuple((r[i],) for r in rows))

    # --- the write ---

    def __call__(self, kind: str, rows: Sequence[Sequence[Cell]]) -> Dict[str, int]:
        spec = SHEETS[kind]
        sheet = self._existing(spec)
        end = self._used_end(sheet) if sheet is not None else None
        if sheet is None:
            sheets = self._doc.Sheets
            sheets.insertNewByName(spec.name, sheets.Count)
            sheet = sheets.getByName(spec.name)
        if end is None:
            return self._create(sheet, spec, rows)
        return self._upsert(sheet, spec, rows, end)

    def _create(self, sheet: Any, spec: SheetSpec, rows: Sequence[Sequence[Cell]]) -> Dict[str, int]:
        columns = spec.columns
        positions = list(range(len(columns)))
        self._write_columns(sheet, columns, positions, [[c.header for c in columns]], 0, as_text=True)  # the header row is text, whatever its column holds
        self._append(sheet, columns, positions, rows, 1)
        last = len(rows)
        head = sheet.getCellRangeByPosition(0, 0, len(columns) - 1, 0)
        head.CharWeight = _BOLD
        for i, c in enumerate(columns):
            sheet.Columns.getByIndex(i).Width = int(c.width * _MM100_PER_POINT)
        self._autofilter(sheet, spec, len(columns) - 1, last)
        self._freeze(sheet)
        return {"added": len(rows), "updated": 0}

    def _upsert(self, sheet: Any, spec: SheetSpec, rows: Sequence[Sequence[Cell]], end: tuple) -> Dict[str, int]:
        columns = spec.columns
        positions = self._layout(sheet, spec, end)  # refuses before anything below changes the document
        self._rename_earlier_ranges(sheet)
        key_field = next(i for i, c in enumerate(columns) if c.is_key)
        last_col, last_row = end
        ids: List[str] = []
        if last_row >= 1:
            raw = sheet.getCellRangeByPosition(positions[key_field], 1, positions[key_field], last_row).getDataArray()
            ids = [v if isinstance(v, str) else str(v) for (v,) in raw]
        plan = plan_upsert(ids, rows, key_field)
        for start, run in _runs(plan["updates"]):
            self._write_columns(sheet, columns, positions, run, 1 + start)
        self._append(sheet, columns, positions, plan["appends"], 1 + len(ids))
        if plan["appends"]:
            self._grow_filter(sheet, 1 + len(ids) + len(plan["appends"]) - 1)
        return {"added": len(plan["appends"]), "updated": len(plan["updates"])}

    def delete(self, kind: str, ids: Set[str]) -> int:
        """Removes the rows whose ID column holds one of `ids`; returns how many went. Whole sheet rows are removed, so
        a column the user added goes with its row, and the filter range shrinks with the table."""
        if not ids:
            return 0
        spec = SHEETS[kind]
        sheet = self._existing(spec)
        end = self._used_end(sheet) if sheet is not None else None
        if end is None or end[1] < 1:
            return 0
        positions = self._layout(sheet, spec, end)
        key = positions[next(i for i, c in enumerate(spec.columns) if c.is_key)]
        raw = sheet.getCellRangeByPosition(key, 1, key, end[1]).getDataArray()
        rows = [1 + i for i, (v,) in enumerate(raw) if (v if isinstance(v, str) else str(v)) in ids]
        for start, count in reversed(_consecutive(rows)):  # bottom up, so the indexes above stay true
            sheet.Rows.removeByIndex(start, count)
        return len(rows)

    def _append(self, sheet: Any, columns: Sequence[Column], positions: Sequence[int], rows: Sequence[Sequence[Cell]], top: int) -> None:
        for at in range(0, len(rows), CHUNK_ROWS):
            self._write_columns(sheet, columns, positions, rows[at : at + CHUNK_ROWS], top + at)

    # --- presentation ---

    def _filter_names(self, sheet: Any) -> List[str]:
        index = sheet.RangeAddress.Sheet
        ranges = self._doc.DatabaseRanges
        return [n for n in ranges.ElementNames if n.startswith(_PREFIXES) and ranges.getByName(n).DataArea.Sheet == index]

    def _rename_earlier_ranges(self, sheet: Any) -> None:
        """PRI-1739: a database range an earlier build named Pane_* is renamed to Cellar_* in place (XNamed.setName), the
        same suffix kept. If the sheet already has a Cellar_* range, or the new name is taken, or the host refuses the
        rename, the range is left alone and still found under its old name (both prefixes are accepted)."""
        ranges = self._doc.DatabaseRanges
        mine = self._filter_names(sheet)
        if any(n.startswith(_NAME_PREFIX) for n in mine):
            return
        for old in mine:
            new = _NAME_PREFIX + old[len(_EARLIER_PREFIX):]
            if ranges.hasByName(new):
                continue
            try:
                ranges.getByName(old).setName(new)
            except Exception:  # noqa: BLE001  (a host without a renamable range: adopt it under the old name)
                pass

    def _autofilter(self, sheet: Any, spec: SheetSpec, last_col: int, last_row: int) -> None:
        """A filter over the header and rows. A bold header plus filter is LibreOffice's table (layout spec)."""
        ranges = self._doc.DatabaseRanges
        base = _NAME_PREFIX + re.sub(r"\W", "", spec.name)
        name, n = base, 1
        while ranges.hasByName(name):  # a renamed sheet keeps its range, and names are document-wide
            n += 1
            name = "%s%d" % (base, n)
        ranges.addNewByName(name, sheet.getCellRangeByPosition(0, 0, last_col, max(last_row, 1)).RangeAddress)
        ranges.getByName(name).AutoFilter = True

    def _grow_filter(self, sheet: Any, last_row: int) -> None:
        """Appended rows join the filter range. A user who removed Pane's filter keeps it removed."""
        for name in self._filter_names(sheet):
            db = self._doc.DatabaseRanges.getByName(name)
            area = db.DataArea
            if last_row > area.EndRow:
                area.EndRow = last_row
                db.DataArea = area

    def _freeze(self, sheet: Any) -> None:
        """Freeze the header row. Freezing acts on the active sheet, so it is switched to and then restored."""
        controller = self._doc.CurrentController
        if controller is None:
            return
        previous = controller.ActiveSheet
        controller.setActiveSheet(sheet)
        controller.freezeAtPosition(0, 1)
        controller.setActiveSheet(previous)


def _runs(updates: Sequence[tuple]) -> List[tuple]:
    """Sorted (index, row) pairs as runs of consecutive indexes, each at most CHUNK_ROWS long: (start, rows)."""
    out: List[tuple] = []
    for i, row in updates:
        if out and out[-1][0] + len(out[-1][1]) == i and len(out[-1][1]) < CHUNK_ROWS:
            out[-1][1].append(row)
        else:
            out.append((i, [row]))
    return out


def _consecutive(rows: Sequence[int]) -> List[tuple]:
    """Sorted row indexes as (start, count) runs."""
    out: List[tuple] = []
    for r in rows:
        if out and out[-1][0] + out[-1][1] == r:
            out[-1] = (out[-1][0], out[-1][1] + 1)
        else:
            out.append((r, 1))
    return out
