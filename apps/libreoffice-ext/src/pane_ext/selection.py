"""Keeps the account choice in the Calc document, so it is per spreadsheet and travels with the file.
Only account ids are stored (PRI-641): never a token, a name, a balance or any other export data."""

from __future__ import annotations

import json
from typing import Any, Dict, Optional

PROPERTY = "PaneAccountSelection"
_MAX = 200_000


class MemorySelection:
    """Test double and fallback; also the shape the UNO one has."""

    def __init__(self) -> None:
        self.value: Optional[Dict[str, Any]] = None

    def load(self) -> Optional[Dict[str, Any]]:
        return self.value

    def save(self, value: Dict[str, Any]) -> None:
        self.value = value


class DocumentSelection:
    """A user-defined document property holding JSON {selected: [...], known: [...]}."""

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
        text = json.dumps({"selected": value["selected"], "known": value["known"]}, separators=(",", ":"))
        if self._props.PropertySetInfo.hasPropertyByName(PROPERTY):
            self._props.setPropertyValue(PROPERTY, text)
        else:
            self._props.addProperty(PROPERTY, 128, text)  # PropertyAttribute.REMOVABLE
