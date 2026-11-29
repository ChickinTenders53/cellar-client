"""Keeps the sync cursors in the Calc document, per spreadsheet and per table (PRI-958).

Stored: the seq per table (a number as text), the tenant id and the origin. Nothing secret and no data. If the tenant
or the origin differs from the connection that is refreshing, the cursors are not used and Refresh pulls everything.
"""

from __future__ import annotations

import json
from typing import Any, Dict, Optional

from .sealed import clean_cursors

PROPERTY = "PaneSyncCursor"
_MAX = 4_096


class MemoryCursors:
    """Test double; also the shape the UNO one has."""

    def __init__(self) -> None:
        self.value: Optional[Dict[str, Any]] = None

    def load(self) -> Optional[Dict[str, Any]]:
        return self.value

    def save(self, value: Dict[str, Any]) -> None:
        self.value = value

    def clear(self) -> None:
        self.value = None


class DocumentCursors:
    """A user-defined document property holding JSON {tenantId, origin, cursors: {table: seq}}."""

    def __init__(self, doc: Any) -> None:
        self._props = doc.DocumentProperties.UserDefinedProperties

    def load(self) -> Optional[Dict[str, Any]]:
        try:
            if not self._props.PropertySetInfo.hasPropertyByName(PROPERTY):
                return None
            raw = self._props.getPropertyValue(PROPERTY)
            data = json.loads(raw) if isinstance(raw, str) and len(raw) <= _MAX else None
        except Exception:
            return None
        return data if isinstance(data, dict) else None

    def save(self, value: Dict[str, Any]) -> None:
        text = json.dumps({"tenantId": value["tenantId"], "origin": value["origin"], "cursors": value["cursors"]}, separators=(",", ":"))
        if self._props.PropertySetInfo.hasPropertyByName(PROPERTY):
            self._props.setPropertyValue(PROPERTY, text)
        else:
            self._props.addProperty(PROPERTY, 128, text)  # PropertyAttribute.REMOVABLE

    def clear(self) -> None:
        try:
            if self._props.PropertySetInfo.hasPropertyByName(PROPERTY):
                self._props.removeProperty(PROPERTY)
        except Exception:
            pass


def cursors_for(store: Any, tenant: str, origin: str) -> Dict[str, int]:
    """The stored cursors, or none when they belong to another tenant or origin (then everything is pulled again)."""
    state = store.load() if store is not None else None
    if not isinstance(state, dict) or state.get("tenantId") != tenant or state.get("origin") != origin:
        return {}
    return clean_cursors(state.get("cursors"))
