#!/usr/bin/env python3
"""Builds dist/pane-libreoffice-<version>.oxt and its .sha256. Deterministic: same inputs, same bytes."""

import hashlib
import json
import os
import re
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
DIST = os.path.join(ROOT, "dist")
VENDOR = os.path.join(ROOT, "vendor")
# The libraries sodium.py can load (pane_ext/sodium.py library_name); the .oxt must carry every one.
VENDOR_LIBS = ("libsodium-linux-x86_64.so", "libsodium-macos-universal.dylib", "libsodium-win-x64.dll")


def version():
    text = open(os.path.join(SRC, "pane_ext", "__init__.py"), encoding="utf-8").read()
    return re.search(r'VERSION = "([0-9]+\.[0-9]+\.[0-9]+)"', text).group(1)


def vendor_files():
    """vendor/manifest.json plus each library, after checking every file against the committed hash. Raises on a mismatch."""
    manifest = open(os.path.join(VENDOR, "manifest.json"), "rb").read()
    entries = json.loads(manifest)["files"]
    out = [("vendor/manifest.json", manifest)]
    for name in VENDOR_LIBS:
        data = open(os.path.join(VENDOR, name), "rb").read()
        if name not in entries or hashlib.sha256(data).hexdigest() != entries[name]["sha256"]:
            raise SystemExit("vendor/%s does not match vendor/manifest.json; refusing to package it" % name)
        out.append(("vendor/" + name, data))
    if set(entries) != set(VENDOR_LIBS):
        raise SystemExit("vendor/manifest.json lists files the extension does not load: %s" % sorted(set(entries) ^ set(VENDOR_LIBS)))
    return out


def files(ver):
    """(archive name, bytes) in a fixed order."""
    out = []
    for base, dirs, names in os.walk(SRC):
        dirs[:] = sorted(d for d in dirs if d != "__pycache__")
        for name in sorted(names):
            if name.endswith((".pyc", ".swp")) or name == ".DS_Store":
                continue
            path = os.path.join(base, name)
            arc = os.path.relpath(path, SRC).replace(os.sep, "/")
            data = open(path, "rb").read()
            if arc == "description.xml":
                data = data.replace(b"@VERSION@", ver.encode())
            out.append((arc, data))
    out.extend(vendor_files())
    ca = os.path.join(ROOT, "ca")
    for name in ("ca-bundle.crt", "SOURCE.txt"):
        out.append(("ca/" + name, open(os.path.join(ca, name), "rb").read()))
    out.append(("LICENSE-NOTICE.txt", b"Cellar for LibreOffice. ca/ca-bundle.crt is the Mozilla CA bundle from certifi (MPL-2.0); see ca/SOURCE.txt.\n"))
    return sorted(out)


def build():
    ver = version()
    os.makedirs(DIST, exist_ok=True)
    target = os.path.join(DIST, "pane-libreoffice-%s.oxt" % ver)
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:
        for arc, data in files(ver):
            info = zipfile.ZipInfo(arc, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
    digest = hashlib.sha256(open(target, "rb").read()).hexdigest()
    with open(target + ".sha256", "w", encoding="utf-8") as f:
        f.write("%s  %s\n" % (digest, os.path.basename(target)))
    print("built %s\nsha256 %s" % (target, digest))
    return target


if __name__ == "__main__":
    sys.exit(0 if build() else 1)
