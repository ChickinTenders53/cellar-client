"""PRI-1739: no user-facing string in the extension says "Pane" (the product is Cellar).

Internal names stay Pane (`pane_ext`, `pane.py`, the X-Pane-Client header, the service id). The match is
/\\bPane\\b/, so `pane_ext` and `Pane_Transactions` are not hits. Scope: every non-docstring str constant in
src/pane_ext/*.py, src/pane.py and scripts/build.py (f-string text included), plus the Addons.xcu and description.xml values and description-en.txt.
Intentional exceptions are in apps/libreoffice-ext/tests/brand-allowlist.json (the other clients use tests/brand-allowlist.json), each with a reason; an
entry for this extension that no longer matches anything fails here.
"""

import ast
import json
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.dirname(HERE)
PANE = re.compile(r"\bPane\b")
PREFIX = "apps/libreoffice-ext/"


def docstring_nodes(tree):
    ids = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = node.body
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
                ids.add(id(body[0].value))
    return ids


def python_strings(path):
    with open(path, encoding="utf-8") as f:
        tree = ast.parse(f.read())
    docs = docstring_nodes(tree)
    return [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in docs]


def xml_values(path):
    with open(path, encoding="utf-8") as f:
        text = re.sub(r"<!--.*?-->", "", f.read(), flags=re.S)
    return re.findall(r">([^<>]+)<", text)


def collect():
    hits = []
    src = os.path.join(EXT, "src")
    pkg = os.path.join(src, "pane_ext")
    for name in sorted(os.listdir(pkg)):
        if name.endswith(".py"):
            for s in python_strings(os.path.join(pkg, name)):
                hits.append((PREFIX + "src/pane_ext/" + name, s))
    for extra in ("src/pane.py", "scripts/build.py"):  # the entry point's error title, the licence notice shipped in the .oxt
        for s in python_strings(os.path.join(EXT, extra)):
            hits.append((PREFIX + extra, s))
    for name in ("Addons.xcu", "description.xml"):
        for s in xml_values(os.path.join(src, name)):
            hits.append((PREFIX + "src/" + name, s))
    with open(os.path.join(src, "description-en.txt"), encoding="utf-8") as f:
        hits.append((PREFIX + "src/description-en.txt", f.read()))
    return [(f, s) for f, s in hits if PANE.search(s)]


with open(os.path.join(EXT, "tests", "brand-allowlist.json"), encoding="utf-8") as _f:
    ALLOW = [a for a in json.load(_f) if a["file"].startswith(PREFIX)]


class BrandGuard(unittest.TestCase):
    def test_no_user_facing_string_says_pane(self):
        bad = [(f, s) for f, s in collect() if not any(a["file"] == f and a["text"] in s for a in ALLOW)]
        report = "\n".join("%s: %r" % (f, s.strip()[:110]) for f, s in bad)
        self.assertEqual(bad, [], '%d user-facing "Pane" string(s):\n%s' % (len(bad), report))

    def test_allowlist_entries_have_reasons_and_are_not_stale(self):
        hits = collect()
        stale = [a for a in ALLOW if not any(f == a["file"] and a["text"] in s for f, s in hits)]
        self.assertEqual(stale, [], "stale allowlist entries: remove them")
        for a in ALLOW:
            self.assertGreaterEqual(len(a["reason"].strip()), 20)


if __name__ == "__main__":
    unittest.main()
