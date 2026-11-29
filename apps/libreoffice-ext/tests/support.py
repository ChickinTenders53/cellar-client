"""Test support: a throwaway CA, an HTTPS stub of /export/v1/* with synthetic fixtures, and fakes.
Nothing here is real data: every row is made up."""

import datetime
import json
import os
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

GOOD_CODE = "ABCDE23456"
TOKEN = "pane_sst_" + "A" * 43
TOKEN_2 = "pane_sst_" + "B" * 43

SEALED_PLAINTEXT_ROUTES = ("/export/v1/accounts", "/export/v1/balances", "/export/v1/transactions")


def uuid_of(n):
    return "00000000-0000-4000-8000-%012d" % n


def frame(rows, has_more=False, version=2):
    """A sealed-read frame from (seq, uuid string, sealed bytes, meta dict) rows."""
    out = bytearray([version, 1 if has_more else 0]) + len(rows).to_bytes(4, "big")
    for seq, row_id, sealed, meta in rows:
        m = json.dumps(meta).encode()
        out += seq.to_bytes(8, "big") + uuid.UUID(row_id).bytes + len(sealed).to_bytes(4, "big") + sealed + len(m).to_bytes(4, "big") + m
    return bytes(out)


def tombstone_frame(rows, has_more=False):
    out = bytearray([3, 1 if has_more else 0]) + len(rows).to_bytes(4, "big")
    for seq, row_id, tbl in rows:
        out += seq.to_bytes(8, "big") + uuid.UUID(row_id).bytes + bytes([tbl])
    return bytes(out)


def sealed_for(table, row_id):
    """Stands in for ciphertext: the tests open it with a fake opener, so no key is needed."""
    return ("sealed:%s:%s" % (table, row_id)).encode()


class Server:
    """What the sealed route serves: per table, a list of (seq, id, fields, meta); plus tombstones (seq, id, tbl)."""

    def __init__(self):
        self.tables = {"accounts": [], "balances": [], "transactions": []}
        self.tombstones = []
        self.page = None  # override the page size, to test paging

    def put(self, table, seq, row_id, fields, meta=None):
        self.tables[table] = [r for r in self.tables[table] if r[1] != row_id] + [(seq, row_id, fields, meta or {})]
        self.tables[table].sort(key=lambda r: r[0])

    def page_for(self, table, after, limit):
        limit = min(limit, self.page or limit)
        if table == "tombstones":
            rows = [t for t in self.tombstones if t[0] > after]
            return tombstone_frame(rows[:limit], len(rows) > limit)
        rows = [r for r in self.tables[table] if r[0] > after]
        return frame([(seq, i, sealed_for(table, i), meta) for seq, i, _, meta in rows[:limit]], len(rows) > limit)


class FakeOpen:
    """open_record stand-in: finds the fields a Server holds for a sealed blob, checking the binding it is given."""

    def __init__(self, server, tenant="00000000-0000-4000-8000-000000000001"):
        self.server, self.tenant, self.opened, self.fail = server, tenant, [], set()

    def __call__(self, keyring, sealed, expected):
        from pane_ext.unseal import UnsealError
        assert expected["tenant"] == self.tenant
        table = {"account_balances": "balances"}.get(expected["table"], expected["table"])
        assert sealed == sealed_for(table, expected["id"]), "the record was fetched under another id or table"
        if expected["id"] in self.fail:
            raise UnsealError("open_failed")
        self.opened.append((table, expected["id"]))
        return next(f for _, i, f, _m in self.server.tables[table] if i == expected["id"])


class FakeUnlocked:
    def __init__(self, tenant="00000000-0000-4000-8000-000000000001"):
        self.tenant, self.keyring, self.wiped = tenant, {}, False

    def wipe(self):
        self.wiped = True


def openssl_available():
    return shutil.which("openssl") is not None


class TestPki:
    """A throwaway CA and a localhost server certificate signed by it.

    Both certificates are backdated by BACKDATE_HOURS so a CI runner whose clock steps backward (WSL2
    resync) does not see "certificate is not yet valid". `openssl ca -startdate` is used because it
    works on LibreSSL (macOS) and every OpenSSL, unlike `x509 -not_before` (OpenSSL >= 3.4 only)."""

    BACKDATE_HOURS = 24

    def __init__(self, directory):
        self.dir = directory
        run = lambda *a: subprocess.run(a, cwd=directory, check=True, capture_output=True)
        now = datetime.datetime.now(datetime.timezone.utc)
        start = (now - datetime.timedelta(hours=self.BACKDATE_HOURS)).strftime("%Y%m%d%H%M%SZ")
        end = (now + datetime.timedelta(days=2)).strftime("%Y%m%d%H%M%SZ")
        with open(os.path.join(directory, "ca.cnf"), "w") as f:
            f.write("[ca]\ndefault_ca=test_ca\n[test_ca]\ndatabase=index.txt\nserial=serial.txt\nnew_certs_dir=.\ndefault_md=sha256\npolicy=any\n"
                    "[any]\ncommonName=supplied\n[ca_ext]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n"
                    "[srv_ext]\nsubjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n")
        with open(os.path.join(directory, "index.txt"), "w"):
            pass
        with open(os.path.join(directory, "serial.txt"), "w") as f:
            f.write("01\n")
        sign = lambda *a: run("openssl", "ca", "-batch", "-notext", "-config", "ca.cnf", "-startdate", start, "-enddate", end, *a)
        run("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.csr", "-subj", "/CN=Pane Test CA")
        sign("-selfsign", "-keyfile", "ca.key", "-in", "ca.csr", "-out", "ca.crt", "-extensions", "ca_ext")
        run("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=localhost")
        sign("-cert", "ca.crt", "-keyfile", "ca.key", "-in", "srv.csr", "-out", "srv.crt", "-extensions", "srv_ext")
        self.ca = os.path.join(directory, "ca.crt")
        self.cert = os.path.join(directory, "srv.crt")
        self.key = os.path.join(directory, "srv.key")


class Stub:
    """HTTPS stand-in for /export/v1/*. Records what it saw (never the body of a response)."""

    def __init__(self, pki, server=None, redirect_to=None):
        self.server_data = server or Server()
        self.requests = []
        self.live_tokens = {TOKEN, TOKEN_2}
        self.redirect_to = redirect_to
        self.plaintext_hits = []  # any request to a retired plaintext route lands here; tests assert it stays empty
        self.override = None  # (table, after) -> (status, body bytes), to serve a bad frame or a 409
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, body=None, headers=None, raw=None):
                data = raw if raw is not None else (json.dumps(body).encode() if body is not None else b"")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(data)

            def _auth(self):
                header = self.headers.get("Authorization", "")
                token = header[7:] if header.startswith("Bearer ") else None
                return token if token in stub.live_tokens else None

            def do_GET(self):
                parts = urlsplit(self.path)
                query = {k: v[0] for k, v in parse_qs(parts.query).items()}
                stub.requests.append(("GET", parts.path, dict(self.headers), query))
                if parts.path in SEALED_PLAINTEXT_ROUTES:
                    stub.plaintext_hits.append(parts.path)
                    return self._send(404, {"error": "not_found"})
                if stub.redirect_to:
                    return self._send(302, None, {"Location": stub.redirect_to})
                if self._auth() is None:
                    return self._send(401, {"error": "invalid_token"})
                if parts.path == "/export/v1/sealed":
                    table, after = query.get("table", ""), int(query.get("after", "0"))
                    if stub.override is not None:
                        hit = stub.override(table, after)
                        if hit is not None:
                            return self._send(hit[0], raw=hit[1])
                    return self._send(200, raw=stub.server_data.page_for(table, after, int(query.get("limit", "1000"))))
                return self._send(404, {"error": "not_found"})

            def do_POST(self):
                parts = urlsplit(self.path)
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length) or b"{}")
                stub.requests.append(("POST", parts.path, dict(self.headers), body))
                if parts.path == "/export/v1/pair":
                    if body.get("code") == GOOD_CODE:
                        return self._send(200, {"token": TOKEN, "expiresAt": "2027-01-02T00:00:00.000Z"})
                    if body.get("code") == "LIMITLIMIT":
                        return self._send(409, {"error": "token_limit"})
                    return self._send(401, {"error": "invalid_code"})
                if parts.path == "/export/v1/token/revoke":
                    token = self._auth()
                    if token is None:
                        return self._send(401, {"error": "invalid_token"})
                    stub.live_tokens.discard(token)
                    return self._send(200, {"ok": True})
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


def context_trusting(ca_file):
    """A verifying context that trusts only `ca_file`. Used to stand in for a system store that has the CA."""
    ctx = ssl.create_default_context(cafile=ca_file)
    return ctx


class FakePasswords:
    def __init__(self, master=False, allowed=True):
        self.items = {}
        self.master = master
        self.allowed = allowed

    def add_persistent(self, url, user, password):
        self.items[(url, user)] = password

    def find(self, url, user):
        return self.items.get((url, user))

    def remove_persistent(self, url, user):
        self.items.pop((url, user), None)

    def has_master_password(self):
        return self.master

    def persistent_allowed(self):
        return self.allowed


class FakeUi:
    def __init__(self, connect_answer=None, confirm_answer=True):
        self.connect_answer = connect_answer
        self.confirm_answer = confirm_answer
        self.messages = []

    def ask_connect(self, note, default_origin):
        self.note = note
        return self.connect_answer

    def info(self, title, text):
        self.messages.append(("info", text))

    def error(self, title, text):
        self.messages.append(("error", text))

    def confirm(self, title, text):
        return self.confirm_answer

    def progress(self, text):
        return lambda: None

    safety_answers = ()  # one bool per "Check again" prompt; running out means Cancel
    safety_seen = None

    watch_outcomes = None  # when set, the watcher runs (inline) at each prompt and its outcome is recorded here

    def show_safety_code(self, text, words, watch=None):
        self.safety_seen = list(words)
        if watch is not None and self.watch_outcomes is not None:
            stop = threading.Event()
            outcome = watch(stop)
            self.watch_outcomes.append(outcome)
            if outcome == "approved":
                self.safety_shown = getattr(self, "safety_shown", 0) + 1
                return True  # the dialog closes itself, as Check again would
        self.safety_shown = getattr(self, "safety_shown", 0) + 1
        answers = list(self.safety_answers)
        return answers[self.safety_shown - 1] if self.safety_shown <= len(answers) else False

    pick_answer = None
    picker_seen = None

    def pick_accounts(self, groups, selected):
        self.picker_seen = (groups, set(selected))
        return self.pick_answer


def tempdir():
    return tempfile.mkdtemp(prefix="pane-lo-test-")


def seed_save_passwords(profile_dir):
    """What ticking Tools > Options > LibreOffice > Security > Passwords > Save passwords for web connections stores."""
    path = os.path.join(profile_dir, "user", "registrymodifications.xcu")
    item = ('<item oor:path="/org.openoffice.Office.Common/Passwords"><prop oor:name="UseStorage" oor:op="fuse">'
            '<value>true</value></prop></item>')
    with open(path, encoding="utf-8") as f:
        text = f.read()
    with open(path, "w", encoding="utf-8") as f:
        f.write(text.replace("</oor:items>", item + "</oor:items>"))


class _Enum:
    def __init__(self, value):
        self.value = value


class _Range:
    def __init__(self, sheet, c1, r1, c2, r2):
        self.sheet, self.box = sheet, (c1, r1, c2, r2)
        self.CharWeight = None

    def _cells(self):
        c1, r1, c2, r2 = self.box
        return [(c, r) for r in range(r1, r2 + 1) for c in range(c1, c2 + 1)]

    @property
    def NumberFormat(self):
        return self.sheet.formats.get(self.box[:2])

    @NumberFormat.setter
    def NumberFormat(self, key):
        for cell in self._cells():
            self.sheet.formats[cell] = key
            self.sheet.log.append(("format", cell, key))

    def getDataArray(self):
        c1, r1, c2, r2 = self.box
        return tuple(tuple(self.sheet.cells.get((c, r), "") for c in range(c1, c2 + 1)) for r in range(r1, r2 + 1))

    def setDataArray(self, data):
        c1, r1, c2, r2 = self.box
        assert len(data) == r2 - r1 + 1 and all(len(row) == c2 - c1 + 1 for row in data), "shape"
        for r, row in enumerate(data):
            for c, value in enumerate(row):
                assert isinstance(value, (str, float)), "only strings and floats are written: %r" % (value,)
                cell = (c1 + c, r1 + r)
                # The format must be in place before the value (T-CLIENT-2).
                assert cell in self.sheet.formats, "value written before its number format: %r" % (cell,)
                self.sheet.log.append(("value", cell, value))
                if value == "":
                    self.sheet.cells.pop(cell, None)
                else:
                    self.sheet.cells[cell] = value

    @property
    def RangeAddress(self):
        c1, r1, c2, r2 = self.box
        return type("Addr", (), {"Sheet": self.sheet.index, "StartColumn": c1, "StartRow": r1, "EndColumn": c2, "EndRow": r2})()


class _Cursor:
    def __init__(self, sheet):
        self.sheet = sheet

    def gotoEndOfUsedArea(self, expand):
        cells = self.sheet.cells
        ec = max([c for c, _ in cells] or [0])
        er = max([r for _, r in cells] or [0])
        self.RangeAddress = type("Addr", (), {"EndColumn": ec, "EndRow": er})()


class _Cell:
    def __init__(self, sheet, c, r):
        self.sheet, self.pos = sheet, (c, r)

    @property
    def Type(self):
        value = self.sheet.cells.get(self.pos)
        if value is None:
            return _Enum("EMPTY")
        if isinstance(value, float):
            return _Enum("VALUE")
        formatted_text = self.sheet.formats.get(self.pos) == FakeCalc.TEXT_KEY
        return _Enum("TEXT" if formatted_text or not value.startswith("=") else "FORMULA")  # what a Calc cell does

    @property
    def String(self):
        value = self.sheet.cells.get(self.pos, "")
        return value if isinstance(value, str) else repr(value)

    @property
    def Value(self):
        value = self.sheet.cells.get(self.pos, 0.0)
        return value if isinstance(value, float) else 0.0


class _Column:
    Width = 0


class _Columns:
    def __init__(self):
        self.items = {}

    def getByIndex(self, i):
        return self.items.setdefault(i, _Column())


class _Rows:
    def __init__(self, sheet):
        self.sheet = sheet

    def removeByIndex(self, index, count):
        """Takes whole rows out; the rows below move up (cells and formats alike)."""
        def shift(d):
            return {(c, r - count if r >= index + count else r): v for (c, r), v in d.items() if not index <= r < index + count}

        self.sheet.cells = shift(self.sheet.cells)
        self.sheet.formats = shift(self.sheet.formats)
        self.sheet.log.append(("remove_rows", index, count))


class FakeSheet:
    def __init__(self, index):
        self.index, self.cells, self.formats, self.log = index, {}, {}, []
        self.Columns = _Columns()
        self.Rows = _Rows(self)

    def getCellRangeByPosition(self, c1, r1, c2, r2):
        return _Range(self, c1, r1, c2, r2)

    def getCellByPosition(self, c, r):
        return _Cell(self, c, r)

    def createCursor(self):
        return _Cursor(self)

    @property
    def RangeAddress(self):
        return type("Addr", (), {"Sheet": self.index})()

    def cell_text(self, c, r):
        return self.cells.get((c, r), "")

    def rows(self):
        """The sheet as rows of cells, trimmed to its used area."""
        if not self.cells:
            return []
        ec, er = max(c for c, _ in self.cells), max(r for _, r in self.cells)
        return [[self.cells.get((c, r), "") for c in range(ec + 1)] for r in range(er + 1)]

    # what a user does: sort the rows under the header by a column, insert a column, type a value
    def user_sort(self, column, reverse=False):
        rows = self.rows()
        body = sorted(rows[1:], key=lambda r: str(r[column]), reverse=reverse)
        self.cells = {(c, r): v for r, row in enumerate([rows[0]] + body) for c, v in enumerate(row) if v != ""}

    def user_insert_column(self, at, header=None):
        self.cells = {((c + 1 if c >= at else c), r): v for (c, r), v in self.cells.items()}
        self.formats = {((c + 1 if c >= at else c), r): v for (c, r), v in self.formats.items()}
        if header:
            self.cells[(at, 0)] = header

    def user_type(self, c, r, value):
        self.cells[(c, r)] = value


class _Sheets:
    def __init__(self):
        self.items = []  # [(name, FakeSheet)]

    @property
    def Count(self):
        return len(self.items)

    def hasByName(self, name):
        return any(n == name for n, _ in self.items)

    def getByName(self, name):
        return next(s for n, s in self.items if n == name)

    def insertNewByName(self, name, pos):
        self.items.insert(pos, (name, FakeSheet(len(self.items))))


class _Formats:
    def __init__(self):
        self.codes = {}

    def getStandardFormat(self, kind, locale):
        assert kind == 256
        return FakeCalc.TEXT_KEY

    def queryKey(self, code, locale, scan):
        return self.codes.get(code, -1)

    def addNew(self, code, locale):
        self.codes[code] = 100 + len(self.codes)
        return self.codes[code]


class _Db:
    def __init__(self, area, owner=None, name=None):
        self.DataArea, self.AutoFilter = area, False
        self._owner, self._name = owner, name

    def setName(self, new):  # XNamed: renames the range in its collection
        if self._owner is None:
            raise RuntimeError("not renamable")
        self._owner.items[new] = self._owner.items.pop(self._name)
        self._name = new


class _DbRanges:
    def __init__(self):
        self.items = {}

    @property
    def ElementNames(self):
        return list(self.items)

    def hasByName(self, name):
        return name in self.items

    def getByName(self, name):
        return self.items[name]

    def addNewByName(self, name, area):
        self.items[name] = _Db(area, self, name)


class _Controller:
    def __init__(self, doc):
        self.doc, self.frozen = doc, {}
        self.ActiveSheet = None

    def setActiveSheet(self, sheet):
        self.ActiveSheet = sheet

    def freezeAtPosition(self, col, row):
        self.frozen[self.ActiveSheet.index] = (col, row)


class FakeCalc:
    """The slice of a Calc document the writer uses, with Calc's one relevant rule: a string that starts with "=" in a
    cell that is not Text-formatted is a formula. Everything is synthetic."""

    TEXT_KEY = 49

    def __init__(self):
        self.Sheets = _Sheets()
        self.NumberFormats = _Formats()
        self.DatabaseRanges = _DbRanges()
        self.CurrentController = _Controller(self)
        self.Sheets.insertNewByName("Sheet1", 0)
        self.CurrentController.ActiveSheet = self.Sheets.getByName("Sheet1")

    def sheet(self, name):
        return self.Sheets.getByName(name)
