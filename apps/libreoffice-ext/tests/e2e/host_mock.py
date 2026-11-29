"""PRI-959: a local HTTPS stand-in for the Pane host, for the headless end-to-end run. It serves the committed
cross-language vectors (packages/unseal/vectors/sealed-v1.json): frames the test-only encoder (packages/seal/test-support/frames.ts, pinned to the API's by apps/api/src/export/sealed-fixture-parity.test.ts) built from records the
TypeScript sealer sealed, and the key-model grant for the fixed test device. It answers 410 to the retired plaintext
routes and records every hit, so the run fails if the extension ever asks for plaintext. Synthetic data only."""

import base64
import json
import ssl
import sys
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from vectors import GRANT, SEALED, TENANT  # noqa: E402

PAIR_CODE = "ABCDE23456"
PLAINTEXT_ROUTES = ("/export/v1/accounts", "/export/v1/balances", "/export/v1/transactions")
DEVICE_ID = "00000000-0000-4000-8000-0000000d0001"


class HostMock:
    """`batch` is how far the server has got: 1 is the first Refresh's data, 2 adds a row and a tombstone.
    `device` is what /keys/state reports for the token's device: None, or {"id", "status"}."""

    def __init__(self, pki):
        self.batch = 1
        self.device = None
        self.live_tokens = set()
        self.token_n = 0
        self.requests = []  # (method, path, query or body keys)
        self.sealed_asks = []  # (table, after, batch) in order
        self.plaintext_hits = []
        self.enrolled = []  # devicePub bytes posted to /keys/devices
        self.rows_served = []  # (table, after, row count) for the sealed reads
        mock = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, body=None, raw=None):
                data = raw if raw is not None else (json.dumps(body).encode() if body is not None else b"")
                self.send_response(status)
                self.send_header("Content-Type", "application/json" if raw is None else "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _token(self):
                header = self.headers.get("Authorization", "")
                token = header[7:] if header.startswith("Bearer ") else None
                return token if token in mock.live_tokens else None

            def do_GET(self):
                parts = urlsplit(self.path)
                query = {k: v[0] for k, v in parse_qs(parts.query).items()}
                mock.requests.append(("GET", parts.path, sorted(query)))
                if parts.path in PLAINTEXT_ROUTES:
                    mock.plaintext_hits.append(parts.path)
                    return self._send(410, {"error": "gone"})
                if self._token() is None:
                    return self._send(401, {"error": "invalid_token"})
                if parts.path == "/export/v1/keys/state":
                    return self._send(200, {"tenantId": TENANT, "tsk": {"version": SEALED["tskVersion"]}, "device": mock.device})
                if parts.path == "/export/v1/keys/devices/grant":
                    if mock.device is None or query.get("deviceId") != mock.device["id"]:
                        return self._send(410, {"error": "key_gone"})
                    if mock.device["status"] != "active":
                        return self._send(404, {"error": "pending"})
                    return self._send(200, {"grant": base64.b64encode(GRANT).decode("ascii")})
                if parts.path == "/export/v1/sealed":
                    table, after = query.get("table", ""), query.get("after", "0")
                    key = "%s@%s#%d" % (table, after, mock.batch)
                    mock.sealed_asks.append((table, after, mock.batch))
                    frame_hex = SEALED["frames"].get(key)
                    if frame_hex is None:
                        # The client asked for a cursor the vectors do not know: fail loudly rather than serve a guess.
                        return self._send(500, {"error": "no_vector", "key": key})
                    raw = bytes.fromhex(frame_hex)
                    mock.rows_served.append((table, after, int.from_bytes(raw[2:6], "big")))
                    return self._send(200, raw=raw)
                return self._send(404, {"error": "not_found"})

            def do_POST(self):
                parts = urlsplit(self.path)
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length) or b"{}")
                mock.requests.append(("POST", parts.path, sorted(body)))
                if parts.path == "/export/v1/pair":
                    if body.get("code") != PAIR_CODE:
                        return self._send(401, {"error": "invalid_code"})
                    mock.token_n += 1
                    token = "pane_sst_" + ("%043d" % mock.token_n)
                    mock.live_tokens.add(token)
                    return self._send(200, {"token": token, "expiresAt": "2027-01-02T00:00:00.000Z"})
                token = self._token()
                if token is None:
                    return self._send(401, {"error": "invalid_token"})
                if parts.path == "/export/v1/token/revoke":
                    mock.live_tokens.discard(token)
                    return self._send(200, {"ok": True})
                if parts.path == "/export/v1/keys/devices":
                    if mock.device is not None:
                        return self._send(409, {"error": "device_exists"})
                    mock.enrolled.append(base64.b64decode(body["devicePub"], validate=True))
                    mock.device = {"id": DEVICE_ID, "status": "pending"}
                    return self._send(201, {"deviceId": DEVICE_ID})
                return self._send(404, {"error": "not_found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(pki.cert, pki.key)
        self.server.socket = ctx.wrap_socket(self.server.socket, server_side=True)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def origin(self):
        return "https://localhost:%d" % self.server.server_address[1]

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()
