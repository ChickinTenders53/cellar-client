#!/usr/bin/env python3
"""Any OS with soffice: unpack the built .oxt and run sodium_check_macro inside soffice, so the bundled libsodium is
loaded by LibreOffice's own Python in LibreOffice's own process (hardened runtime and library validation included).
Prints the macro's JSON report. PRI-955.

Usage: python3 tests/lo_run_sodium.py [--quarantine] [path.oxt]

--quarantine (macOS) first sets com.apple.quarantine on every unpacked file, as a browser download would. Measured on
macOS 27 / LibreOffice 26.8.1 (PRI-955): with it, dlopen of the unsigned dylib blocks in a session with no display (no
error is raised, so this script times out and kills soffice). Without it, which is how unopkg leaves files it unpacks
from a quarantined .oxt, the dylib loads and every vector opens."""

import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
VECTORS = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), "packages", "unseal", "vectors")


def main():
    args = [a for a in sys.argv[1:] if a != "--quarantine"]
    quarantine = "--quarantine" in sys.argv[1:]
    oxt = args[0] if args else sorted(glob.glob(os.path.join(HERE, "..", "dist", "*.oxt")))[-1]
    work = tempfile.mkdtemp(prefix="pane-lo-sodium-")
    profile = os.path.join(work, "profile")
    ext = os.path.join(work, "ext")
    try:
        zipfile.ZipFile(oxt).extractall(ext)
        if quarantine and sys.platform == "darwin":
            # What a browser download leaves on a file; xattr -r so the dylib inside carries it too.
            subprocess.run(["xattr", "-r", "-w", "com.apple.quarantine", "0083;5f5e1000;Safari;", ext], check=True)
            q = subprocess.run(["xattr", "-p", "com.apple.quarantine", os.path.join(ext, "vendor", "libsodium-macos-universal.dylib")], capture_output=True, text=True)
            print("quarantine on the dylib:", q.stdout.strip() or q.stderr.strip())
        scripts = os.path.join(profile, "user", "Scripts", "python")
        os.makedirs(scripts)
        shutil.copy(os.path.join(HERE, "sodium_check_macro.py"), scripts)
        env = dict(os.environ, PANE_WORK=work, PANE_EXT=ext, PANE_VECTORS=VECTORS, PYTHONDONTWRITEBYTECODE="1")
        try:
            subprocess.run(
                [os.environ.get("SOFFICE", "soffice"), "--headless", "--invisible", "--norestore", "--nologo",
                 "-env:UserInstallation=file://" + profile, "vnd.sun.star.script:sodium_check_macro.py$run?language=Python&location=user"],
                env=env, timeout=120, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except subprocess.TimeoutExpired:
            pass  # reported below as "no report written"; subprocess.run has already killed soffice
        path = os.path.join(work, "sodium-report.json")
        report = json.load(open(path)) if os.path.exists(path) else {"ok": False, "error": "no report written"}
        print(json.dumps(report, indent=2))
        sys.exit(0 if report.get("ok") else 1)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
