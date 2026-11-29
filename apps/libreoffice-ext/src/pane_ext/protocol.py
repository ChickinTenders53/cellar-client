"""Input rules for the two things the user types: a pairing code and the Pane address."""

from __future__ import annotations

import re
from typing import Optional
from urllib.parse import urlsplit

# Crockford base32, 10 characters (apps/api/src/export/token.ts). Anything else is not a code.
_CODE_SHAPE = re.compile(r"^[0-9A-HJKMNP-TV-Z]{10}$")

CHUNK_ROWS = 2000


def parse_pairing_code(raw: object) -> Optional[str]:
    if not isinstance(raw, str) or len(raw) > 32:
        return None
    canonical = raw.strip().upper().replace("I", "1").replace("L", "1").replace("O", "0")
    return canonical if _CODE_SHAPE.match(canonical) else None


def parse_origin(raw: object) -> Optional[str]:
    """The Pane address: an https origin and nothing else (no userinfo, path, query or fragment)."""
    if not isinstance(raw, str) or len(raw) > 255:
        return None
    text = raw.strip()
    try:
        parts = urlsplit(text)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme != "https" or not parts.hostname or parts.username is not None or parts.password is not None:
        return None
    if parts.path not in ("", "/") or parts.query or parts.fragment or "?" in text or "#" in text:
        return None
    host = parts.hostname.lower()
    if not re.match(r"^[a-z0-9.-]+$", host):
        return None
    return "https://" + host + (":%d" % port if port and port != 443 else "")
