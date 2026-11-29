"""The only network code in the extension. One https origin, bearer token, no cookies, no redirects.

Errors carry a code, never a response body, a header or a value.
"""

from __future__ import annotations

import base64
import binascii
import json
import ssl
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Optional

TIMEOUT_SECONDS = 60
MAX_BODY_BYTES = 64 * 1024 * 1024
SEALED_PAGE = 1000


class ApiError(Exception):
    """`failure` is one of: invalid_token, rate_limited, range_too_large, update_required, token_limit,
    invalid_code, device_exists, key_gone, bad_response, unavailable, network, tls."""

    def __init__(self, failure: str) -> None:
        super().__init__(failure)
        self.failure = failure


class ResyncRequired(ApiError):
    """409 on the tombstone read: the cursor is below the server's compaction floor. `body` is the response body,
    to be parsed (and distrusted) by sealed.py."""

    def __init__(self, body: bytes) -> None:
        super().__init__("bad_response")
        self.body = body


def _failure_for(status: int) -> str:
    return {401: "invalid_token", 429: "rate_limited", 422: "range_too_large", 426: "update_required"}.get(status, "unavailable")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the Authorization header to wherever it points."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


class Client:
    def __init__(self, origin: str, version: str, context: ssl.SSLContext) -> None:
        if not origin.startswith("https://"):
            raise ValueError("origin must be https")
        self._origin = origin
        self._client = "libreoffice/" + version
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=context), _NoRedirect(), urllib.request.ProxyHandler({})
        )

    def _call(self, method: str, path: str, token: Optional[str], body: Optional[Dict[str, Any]]) -> tuple:
        headers = {"X-Pane-Client": self._client, "Accept": "application/json"}
        data = None
        if token is not None:
            headers["Authorization"] = "Bearer " + token
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self._origin + path, data=data, method=method, headers=headers)
        try:
            with self._opener.open(req, timeout=TIMEOUT_SECONDS) as res:
                raw = res.read(MAX_BODY_BYTES + 1)
                status = res.status
        except urllib.error.HTTPError as err:
            try:
                return err.code, err.read(MAX_BODY_BYTES + 1)[:MAX_BODY_BYTES]
            except OSError:
                return err.code, b""
            finally:
                err.close()
        except urllib.error.URLError as err:
            raise ApiError("tls" if isinstance(err.reason, ssl.SSLError) else "network") from None
        except ssl.SSLError:
            raise ApiError("tls") from None
        except (OSError, ValueError):
            raise ApiError("network") from None
        if len(raw) > MAX_BODY_BYTES:
            raise ApiError("unavailable")
        return status, raw

    def _get_json(self, path: str, token: str) -> Dict[str, Any]:
        status, raw = self._call("GET", path, token, None)
        if status != 200:
            raise ApiError(_failure_for(status))
        try:
            body = json.loads(raw.decode("utf-8"))
        except ValueError:
            raise ApiError("unavailable") from None
        if not isinstance(body, dict):
            raise ApiError("unavailable")
        return body

    def exchange(self, code: str) -> Dict[str, str]:
        status, raw = self._call("POST", "/export/v1/pair", None, {"code": code})
        if status == 409:
            raise ApiError("token_limit")
        if status == 401:
            raise ApiError("invalid_code")
        if status != 200:
            raise ApiError(_failure_for(status))
        try:
            body = json.loads(raw.decode("utf-8"))
        except ValueError:
            raise ApiError("unavailable") from None
        if not isinstance(body, dict) or not isinstance(body.get("token"), str) or not isinstance(body.get("expiresAt"), str):
            raise ApiError("unavailable")
        return {"token": body["token"], "expiresAt": body["expiresAt"]}

    def key_state(self, token: str) -> Dict[str, Any]:
        """GET /export/v1/keys/state: tenantId, tsk (or None) and this token's own device (or None)."""
        body = self._get_json("/export/v1/keys/state", token)
        device = body.get("device")
        if not isinstance(body.get("tenantId"), str):
            raise ApiError("unavailable")
        if device is not None and not (isinstance(device, dict) and isinstance(device.get("id"), str) and isinstance(device.get("status"), str)):
            raise ApiError("unavailable")
        return {"tenantId": body["tenantId"], "tsk": body.get("tsk"), "device": device}

    def enrol(self, token: str, device_pub: bytes, label: str) -> str:
        """POST /export/v1/keys/devices. 409 means this token already has a device."""
        body = {"devicePub": base64.b64encode(device_pub).decode("ascii"), "client": "libreoffice", "label": label}
        status, raw = self._call("POST", "/export/v1/keys/devices", token, body)
        if status == 409:
            raise ApiError("device_exists")
        if status != 200 and status != 201:
            raise ApiError(_failure_for(status))
        try:
            device_id = json.loads(raw.decode("utf-8")).get("deviceId")
        except (ValueError, AttributeError):
            raise ApiError("unavailable") from None
        if not isinstance(device_id, str):
            raise ApiError("unavailable")
        return device_id

    def read_grant(self, token: str, device_id: str) -> Optional[bytes]:
        """None while the device is pending approval (404). A rejected, expired or revoked device is key_gone (410)."""
        status, raw = self._call("GET", "/export/v1/keys/devices/grant?" + urllib.parse.urlencode({"deviceId": device_id}), token, None)
        if status == 404:
            return None
        if status == 410:
            raise ApiError("key_gone")
        if status != 200:
            raise ApiError(_failure_for(status))
        try:
            grant = json.loads(raw.decode("utf-8")).get("grant")
            if not isinstance(grant, str):
                raise ValueError
            return base64.b64decode(grant, validate=True)
        except (ValueError, AttributeError, binascii.Error):
            raise ApiError("unavailable") from None

    def revoke(self, token: str) -> None:
        """Best effort: a token that is already dead needs no revoking."""
        try:
            self._call("POST", "/export/v1/token/revoke", token, {})
        except ApiError:
            pass

    def sealed_page(self, token: str, table: str, after: str, limit: int = SEALED_PAGE) -> bytes:
        """GET /export/v1/sealed: one frame of ciphertext (or of tombstones) with seq above `after`. The bytes are
        returned as they came; sealed.py parses them and nothing here opens them."""
        query = urllib.parse.urlencode({"table": table, "after": after, "limit": str(limit)})
        status, raw = self._call("GET", "/export/v1/sealed?" + query, token, None)
        if status == 409 and table == "tombstones":
            raise ResyncRequired(raw)
        if status != 200:
            raise ApiError(_failure_for(status))
        return raw


ClientFactory = Callable[[str], Client]
