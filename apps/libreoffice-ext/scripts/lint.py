#!/usr/bin/env python3
"""Compiles every Python file and refuses the patterns SECURITY.md section 20.9 forbids in this extension."""

import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

FORBIDDEN = [
    (r"CERT_NONE", "certificate verification must never be turned off"),
    (r"_create_unverified_context|_create_stdlib_context", "unverified TLS contexts are forbidden"),
    (r"check_hostname\s*=\s*False", "hostname checking must stay on"),
    (r"verify_mode\s*=\s*ssl\.CERT_OPTIONAL", "certificate verification must be required"),
    (r"[\"']verify[\"']\s*:", "no verification toggles"),
    (r"setFormula|setFormulaArray|\.Formula\s*=|\.FormulaArray\s*=", "cells are written with setString/setDataArray only"),
    (r"\bhttp://", "the extension calls https origins only"),
    (r"urlopen\(|requests\.|httplib|http\.client", "all network access goes through api.Client"),
    (r"/export/v1/(accounts|balances|transactions)\b", "the plaintext export reads are retired (PRI-958): read /export/v1/sealed and open the records here"),
    (r"\bprint\(|logging\.|sys\.stderr", "nothing is logged or printed: a token or a row could leak"),
]
# ctypes is the way into native code, so only these modules may import it (PRI-955): sodium.py for crypto,
# keychain.py for the OS keychain (PRI-956). Everything else must go through them.
CTYPES_ALLOWED = {"sodium.py", "keychain.py"}
# Key material comes from libsodium (sodium.box_keypair); Python's random and secrets modules never make it.
FORBIDDEN_RNG = [
    (r"^\s*(?:import|from)\s+(?:random|secrets)\b", "key material comes from libsodium, never from random or secrets"),
    (r"\bos\.urandom\b", "key material comes from libsodium, never from os.urandom"),
]
# The one module that may name the forbidden-to-use-elsewhere things is this script. Tests assert them in strings.
SCAN_DIRS = [os.path.join(ROOT, "src")]


def main():
    bad = 0
    for scan in SCAN_DIRS:
        for base, _, names in os.walk(scan):
            for name in names:
                path = os.path.join(base, name)
                if name.endswith(".py"):
                    try:
                        compile(open(path, encoding="utf-8").read(), path, "exec")
                    except SyntaxError as err:
                        print("%s: %s" % (path, err))
                        bad += 1
                if name.endswith(".py"):
                    text = open(path, encoding="utf-8").read()
                    if name not in CTYPES_ALLOWED and re.search(r"^\s*(?:import\s+ctypes|from\s+ctypes)\b", text, re.M):
                        print("%s: ctypes may only be imported by %s" % (os.path.relpath(path, ROOT), ", ".join(sorted(CTYPES_ALLOWED))))
                        bad += 1
                    for pattern, why in FORBIDDEN_RNG:
                        for m in re.finditer(pattern, text, re.M):
                            line = text.count("\n", 0, m.start()) + 1
                            print("%s:%d: %s (%s)" % (os.path.relpath(path, ROOT), line, why, m.group(0).strip()))
                            bad += 1
                if name.endswith((".py", ".xcu", ".xml")):
                    text = open(path, encoding="utf-8").read()
                    for pattern, why in FORBIDDEN:
                        for m in re.finditer(pattern, text):
                            if pattern == r"\bhttp://" and "xmlns" in text[max(0, m.start() - 40) : m.start()]:
                                continue
                            if pattern == r"\bhttp://" and name.endswith((".xml", ".xcu")):
                                continue
                            line = text.count("\n", 0, m.start()) + 1
                            print("%s:%d: %s (%s)" % (os.path.relpath(path, ROOT), line, why, m.group(0)))
                            bad += 1
    if bad:
        return 1
    print("lint ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
